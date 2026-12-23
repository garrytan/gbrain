/**
 * Issue #11003 (GST-5084): prevent multi-fence silent fact expiration and unblock
 * withdrawal discovery on large (>16,384-row) single facts fences.
 *
 * 1. Protects:
 *    - Inline and segmented pages with repeated facts fence markers in one section
 *      never silently expire Fence #2 rows during extract_facts (cold or warm
 *      incremental derivations), never publish a partial generation, and report
 *      `FACTS_FENCE_REPEATED_MARKER`.
 *    - A body+timeline split where the timeline fence begin marker shares its line
 *      with text still holds under `FACTS_FENCE_BELOW_SENTINEL` instead of expiring
 *      timeline facts.
 *    - `readFenceBlocks` returns `unread` on repeated markers so `publishFenceGeneration`
 *      refuses to retire rows.
 *    - `factsFenceEditor`, `upsertFactRow`, and `strikeFactRowInPage` refuse a
 *      repeated-marker section with `FenceRewriteRefusal`.
 *    - Remote `put_page` over a legacy stored 2-fence page preserves private rows
 *      stored in Fence #2 (including when private rows across Fence #1 and Fence #2
 *      share a row number) instead of silently dropping them.
 *    - Coordinated `put_page` refuses unnormalized/unmergeable multi-fence writes
 *      without expiring any facts, and merges identical-header splits when
 *      `fences.normalize=true` so subsequent `extract_facts` reconciles cleanly.
 *    - `discoverWithdrawalTargets` chunks `claim_matches` in bounded batches of at
 *      most `WITHDRAWAL_LIMITS.matchRows` / `matchBytes`, so a >16,384-row split
 *      facts fence succeeds (including a private claim on row 17,001), while still
 *      refusing late-batch ambiguous fences (`withdrawal_provenance`) and over-ceiling
 *      fences (`fenceTooLargeError`) with safe separate-page remediation advice.
 *    - Pass 3 review: an unmanaged fence write appends to a `memory/unattributed` fence that
 *      carries an `entity` column; a quoted mention of both markers in the timeline does not
 *      hold the body fence; a remote write over a legacy 2-fence page refuses a same-claim
 *      world restatement of a private row, honors a strike without restoring the old copy,
 *      keeps a consolidation at one row per claim and refuses to renumber a row a
 *      `superseded by #N` cell points at; reconcile refuses a private claim or context
 *      copied across sections, keeps identical private rows stored under two numbers and
 *      refuses the same referenced renumbering.
 * 2. Fails when: canonical readers or segmented scanners ignore Fence #2 without
 *    flagging repetition, `extract_facts` expires Fence #2 rows, remote round-trip
 *    drops private Fence #2 rows, or `discoverWithdrawalTargets` refuses a 17,001-row
 *    split fence with `split_fence_rows`.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operationsByName } from '../src/core/operations.ts';
import { OperationError, type OperationContext } from '../src/core/ops/contract.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import {
  FACTS_FENCE_BEGIN,
  FACTS_FENCE_END,
  factsFenceEditor,
  factsFenceView,
  parseFactsFenceFor,
  renderFactsTable,
  strikeFactRowInPage,
  upsertFactRow,
} from '../src/core/facts-fence.ts';
import { FenceRewriteRefusal } from '../src/core/fence-shared.ts';
import { segmentedFactsFenceView } from '../src/core/page-body/segment-facts.ts';
import { blockTooLargeError, fenceTooLargeError } from '../src/core/page-body/read-range.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { FACT_FENCE_KIND, publishFenceGeneration, readFenceBlocks } from '../src/core/generations/fence.ts';
import { fenceRowKeys, pageFenceRowKeys } from '../src/core/generations/fence-evidence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { auditUnadoptableFacts, planFence, planUnfencedFacts } from '../src/core/facts/unfenced-facts.ts';
import { prepareReconcileResult } from '../src/core/persistence/reconcile-prepare.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import type { ReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { timelineHasGenuineFactsFenceMarker } from '../src/core/facts-fence.ts';
import {
  chunkJsonRows,
  discoverWithdrawalTargets,
  WITHDRAWAL_LIMITS,
  withdrawalMatchBatches,
} from '../src/core/facts/withdrawal-discovery.ts';
import { recordFactWithdrawal } from '../src/core/facts/withdrawal.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { withEnv } from './helpers/with-env.ts';
import { segmentedPageRow, reconstructedPage } from './helpers/segmented-page-checks.ts';

const HEADER = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
  + '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|\n';
const REORDERED_HEADER = '| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source | context |\n'
  + '|---|------|-------|------------|------------|------------|------------|-------------|--------|---------|\n';
const row = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | ${claim} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |`;
const reorderedRow = (n: number, claim: string, visibility: 'world' | 'private' = 'world') =>
  `| ${n} | fact | ${claim} | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat |  |`;
/** A row with a literal claim cell (a struck `~~claim~~`) and context cell (`forgotten: …`, `superseded by #N`). */
const cellRow = (n: number, claimCell: string, visibility: 'world' | 'private', context = '') =>
  `| ${n} | ${claimCell} | fact | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat | ${context} |`;
const reorderedCellRow = (n: number, claimCell: string, visibility: 'world' | 'private', context = '') =>
  `| ${n} | fact | ${claimCell} | 1.0 | ${visibility} | medium | 2026-01-01 |  | chat | ${context} |`;
const fence = (rows: string[]) => `${FACTS_FENCE_BEGIN}\n${HEADER}${rows.join('\n')}\n${FACTS_FENCE_END}`;
const reorderedFence = (rows: string[]) => `${FACTS_FENCE_BEGIN}\n${REORDERED_HEADER}${rows.join('\n')}\n${FACTS_FENCE_END}`;

function filler(tag: string, bytes: number): string {
  const parts: string[] = [];
  for (let i = 0, n = 0; n < bytes; i++) {
    const part = `## ${tag} ${i}\n\n${`Quarterly operating review notes for Acme Example item ${i}. `.repeat(30)}\n\n`;
    parts.push(part);
    n += part.length;
  }
  return parts.join('');
}

const coordinated = <T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>) =>
  engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => fn(tx), TEST_WRITE_ATTRIBUTION));

const opCtx = (engine: BrainEngine, overrides: Partial<OperationContext> = {}): OperationContext => ({
  engine,
  config: {} as never,
  logger: { info() {}, warn() {}, error() {} } as never,
  dryRun: false,
  remote: false,
  ...overrides,
} as OperationContext);

test('fenceTooLargeError and blockTooLargeError advise moving rows onto a separate page, never splitting on the same page', () => {
  const err = fenceTooLargeError('people/alice-example', 'default', 25 * 1024 * 1024);
  expect(err.code).toBe('page_body_segmented');
  expect(err.suggestion).not.toMatch(/split the facts fence into fences/i);
  expect(err.suggestion).toMatch(/separate page/i);
  const blockErr = blockTooLargeError('people/alice-example', 'default', 9 * 1024 * 1024);
  expect(blockErr.code).toBe('page_body_segmented');
  expect(blockErr.suggestion).toMatch(/separate page/i);
  expect(timelineHasGenuineFactsFenceMarker(`Facts: ${FACTS_FENCE_BEGIN}\n| # | claim | kind |\n`)).toBe(true);
  expect(timelineHasGenuineFactsFenceMarker(`> Docs mention ${FACTS_FENCE_BEGIN}, not a fence.\n`)).toBe(false);
});

test('readFenceBlocks returns unread when a section repeats a facts or takes marker outside code', () => {
  const twoFacts = `# Alice\n\n${fence([row(1, 'Fact A')])}\n\n${fence([row(2, 'Fact B')])}\n`;
  expect(readFenceBlocks({ compiled_truth: twoFacts, timeline: '' }, 'facts')).toEqual({ state: 'unread' });
  const oneFact = `# Alice\n\n${fence([row(1, 'Fact A')])}\n`;
  expect(readFenceBlocks({ compiled_truth: oneFact, timeline: '' }, 'facts').state).toBe('parsed');
  const quotedRepeat = `# Alice\n\n\`\`\`md\n${fence([row(9, 'Quoted')])}\n\`\`\`\n\n${fence([row(1, 'Real')])}\n`;
  expect(readFenceBlocks({ compiled_truth: quotedRepeat, timeline: '' }, 'facts').state).toBe('parsed');
});

test('factsFenceEditor, upsertFactRow, and strikeFactRowInPage refuse repeated markers in one section', () => {
  const twoFacts = `# Alice\n\n${fence([row(1, 'Fact A')])}\n\n${fence([row(2, 'Fact B')])}\n`;
  const newRow = { claim: 'Fact C', kind: 'fact' as const, confidence: 1, visibility: 'world' as const, notability: 'medium' as const, validFrom: '2026-01-01', source: 'chat' };
  expect(() => upsertFactRow(twoFacts, newRow)).toThrow(FenceRewriteRefusal);
  expect(() => strikeFactRowInPage({ compiled_truth: twoFacts, timeline: '' }, 1, 2)).toThrow(FenceRewriteRefusal);
  const editor = factsFenceEditor({ compiled_truth: twoFacts, timeline: '' }, 'compiled_truth');
  expect(() => editor.append({ ...newRow, rowNum: 3 })).toThrow(FenceRewriteRefusal);
});

test('chunkJsonRows splits by row count and exact UTF-8 JSON bytes and refuses oversized single rows', () => {
  expect(chunkJsonRows([], 10, 100)).toEqual([]);
  expect(chunkJsonRows([1, 2, 3, 4, 5], 2, 100)).toEqual([[1, 2], [3, 4], [5]]);
  // Multi-byte UTF-8: each 'é' is 2 bytes, so {"s":"éé"} is 12 UTF-8 bytes; two items + [] + comma = 27 bytes.
  const multibyte = [{ s: 'éé' }, { s: 'éé' }, { s: 'éé' }];
  expect(chunkJsonRows(multibyte, 10, 27)).toEqual([[{ s: 'éé' }, { s: 'éé' }], [{ s: 'éé' }]]);
  expect(chunkJsonRows(multibyte, 10, 26)).toEqual([[{ s: 'éé' }], [{ s: 'éé' }], [{ s: 'éé' }]]);
  expect(chunkJsonRows([{ s: 'abcdefghij' }], 10, 15)).toBeNull();
  expect(() => withdrawalMatchBatches([{ claim: 'x'.repeat(WITHDRAWAL_LIMITS.matchBytes) }])).toThrow(OperationError);
});

for (const backend of testBackends()) {
  describe(`multi-fence safety and chunked withdrawal discovery (#11003, ${backend})`, () => {
    const home = mkdtempSync(join(tmpdir(), `gbrain-11003-${backend}-`));
    const env = { GBRAIN_HOME: home };
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    const putPage = operationsByName.put_page!;

    beforeAll(async () => withEnv(env, async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
        engine = pg.engine;
        close = pg.close;
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await registerLocalWriter(engine, 'cli');
      await engine.setConfig('pages.segmented_storage', 'on');
    }), 120_000);

    afterAll(async () => withEnv(env, async () => {
      await disposePersistenceConsumer(engine);
      await close?.();
      rmSync(home, { recursive: true, force: true });
    }), 120_000);

    const activeFacts = (slug: string) => engine.executeRaw<{ row_num: number | null; fact: string; expired: boolean }>(
      `SELECT row_num, fact, expired_at IS NOT NULL AS expired FROM facts
        WHERE source_id='default' AND source_markdown_slug=$1 ORDER BY row_num NULLS LAST, fact`,
      [slug],
    );

    test('inline 2-fence page: extract_facts warns and preserves Fence #2 rows, and normalize=true recovers cleanly', async () => withEnv(env, async () => {
      const slug = 'people/inline-two-fence-example';
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, slug,
          `---\ntitle: Inline Example\ntype: person\n---\n\n# Inline Example\n\n## Facts\n\n${fence([
            row(1, 'Inline fact one'),
            row(2, 'Inline fact two'),
            row(3, 'Inline fact three'),
            row(4, 'Inline fact four'),
          ])}\n`,
          { noEmbed: true, sourceId: 'default' });
        const init = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(init.factsInserted).toBe(4);

        const splitContent = `---\ntitle: Inline Example\ntype: person\n---\n\n# Inline Example\n\n## Facts\n\n${fence([
          row(1, 'Inline fact one'),
          row(2, 'Inline fact two'),
        ])}\n\n${fence([
          row(3, 'Inline fact three'),
          row(4, 'Inline fact four'),
        ])}\n`;
        await importFromContent(engine, slug, splitContent, { noEmbed: true, sourceId: 'default' });

        const after = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(after.factsDeleted).toBe(0);
        expect(after.warnings.some(w => w.includes('FACTS_FENCE_REPEATED_MARKER'))).toBe(true);
        const rows = await activeFacts(slug);
        expect(rows).toEqual([
          { row_num: 1, fact: 'Inline fact one', expired: false },
          { row_num: 2, fact: 'Inline fact two', expired: false },
          { row_num: 3, fact: 'Inline fact three', expired: false },
          { row_num: 4, fact: 'Inline fact four', expired: false },
        ]);

        // Coordinated put_page with normalize off refuses repeated_marker and keeps all 4 rows active.
        const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        let refused: unknown;
        try {
          await putPage.handler(opCtx(engine, { remote: false }), {
            slug,
            content: `${splitContent}\nExtra note.\n`,
            expected_revision: snap!.revision,
          });
        } catch (err) { refused = err; }
        expect(refused).toMatchObject({ reason: 'repeated_marker' });
        expect((await activeFacts(slug)).every(r => !r.expired)).toBe(true);

        // With normalize re-enabled, Tier 1 merge_fences merges identical-header splits and extract_facts reconciles cleanly.
        await engine.setConfig('fences.normalize', 'true');
        await putPage.handler(opCtx(engine, { remote: false }), {
          slug,
          content: `${splitContent}\nMerged note.\n`,
          expected_revision: snap!.revision,
        });
        const recovered = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(recovered.factsDeleted).toBe(0);
        expect(recovered.warnings).toEqual([]);
        expect(await activeFacts(slug)).toEqual([
          { row_num: 1, fact: 'Inline fact one', expired: false },
          { row_num: 2, fact: 'Inline fact two', expired: false },
          { row_num: 3, fact: 'Inline fact three', expired: false },
          { row_num: 4, fact: 'Inline fact four', expired: false },
        ]);
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('segmented 2-fence page (separate runs, cold and warm derivations): extract_facts preserves Fence #2 rows', async () => withEnv(env, async () => {
      const slug = 'people/segmented-two-fence-example';
      const padA = filler('Part A', 600_000);
      const padB = filler('Part B', 600_000);
      const padC = filler('Part C', 300_000);
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, slug,
          `---\ntitle: Segmented Example\ntype: person\n---\n\n# Segmented Example\n\n${padA}## Facts\n\n${fence([
            row(1, 'Segmented fact one'),
            row(2, 'Segmented fact two'),
            row(3, 'Segmented fact three'),
            row(4, 'Segmented fact four'),
          ])}\n\n${padB}`,
          { noEmbed: true, sourceId: 'default' });
        expect((await segmentedPageRow(engine, slug)).body_storage).toBe('segmented');
        const init = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(init.factsInserted).toBe(4);

        const splitContent = `---\ntitle: Segmented Example\ntype: person\n---\n\n# Segmented Example\n\n${padA}## Facts\n\n${fence([
          row(1, 'Segmented fact one'),
          row(2, 'Segmented fact two'),
        ])}\n\n${padB}## More Facts\n\n${fence([
          row(3, 'Segmented fact three'),
          row(4, 'Segmented fact four'),
        ])}\n\n${padC}`;
        await importFromContent(engine, slug, splitContent, { noEmbed: true, sourceId: 'default' });
        const segPage = (await engine.getPage(slug, { sourceId: 'default' }))!;
        expect((segPage as { body_storage?: string }).body_storage).toBe('segmented');

        const segView = await segmentedFactsFenceView(engine, segPage);
        const inlineView = factsFenceView(await materializedPage(engine, segPage));
        expect(segView).toEqual(inlineView);
        expect(segView.repeated).toEqual({ body: true, timeline: false });

        // Cold run + warm cached-derivation run must both hold and expire 0 rows.
        for (let run = 0; run < 2; run++) {
          const ef = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
          expect(ef.factsDeleted).toBe(0);
          expect(ef.warnings.some(w => w.includes('FACTS_FENCE_REPEATED_MARKER'))).toBe(true);
          expect(await activeFacts(slug)).toEqual([
            { row_num: 1, fact: 'Segmented fact one', expired: false },
            { row_num: 2, fact: 'Segmented fact two', expired: false },
            { row_num: 3, fact: 'Segmented fact three', expired: false },
            { row_num: 4, fact: 'Segmented fact four', expired: false },
          ]);
        }
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 240_000);

    test('body + non-standalone-line timeline fence split holds under FACTS_FENCE_BELOW_SENTINEL without expiring timeline rows', async () => withEnv(env, async () => {
      const slug = 'people/timeline-inline-marker-example';
      const content = `---\ntitle: Timeline Split Example\ntype: person\n---\n\n# Timeline Split Example\n\n## Facts\n\n${fence([
        row(1, 'Body fact one'),
      ])}\n\n<!-- timeline -->\n\nFacts: ${FACTS_FENCE_BEGIN}\n${HEADER}${row(2, 'Timeline fact two')}\n${FACTS_FENCE_END}\n`;
      await putPage.handler(opCtx(engine, { remote: false }), { slug, content });
      expect(await activeFacts(slug)).toEqual([
        { row_num: 1, fact: 'Body fact one', expired: false },
        { row_num: 2, fact: 'Timeline fact two', expired: false },
      ]);
      const ef = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
      expect(ef.factsDeleted).toBe(0);
      expect(ef.warnings.some(w => w.includes('FACTS_FENCE_BELOW_SENTINEL'))).toBe(true);
      expect(await activeFacts(slug)).toEqual([
        { row_num: 1, fact: 'Body fact one', expired: false },
        { row_num: 2, fact: 'Timeline fact two', expired: false },
      ]);
    }), 120_000);

    test('remote put_page over a legacy stored 2-fence page preserves private rows in Fence #2 even on colliding row numbers', async () => withEnv(env, async () => {
      const slug = 'people/legacy-private-fence2-example';
      const legacyTwoFence = `---\ntitle: Legacy Private\ntype: person\n---\n\n# Legacy Private\n\n## Facts\n\n${fence([
        row(1, 'Public fact in fence one', 'world'),
        row(2, 'Secret fact in fence one', 'private'),
      ])}\n\n${reorderedFence([
        reorderedRow(2, 'Secret fact in fence two', 'private'),
      ])}\n`;
      await importFromContent(engine, slug, legacyTwoFence, { noEmbed: true, sourceId: 'default' });
      const snap = await engine.readPageSnapshot(slug, { sourceId: 'default' });

      // Remote caller only sees world facts (row 1) and writes back a clean 1-fence update.
      const remoteUpdate = `---\ntitle: Legacy Private\ntype: person\n---\n\n# Legacy Private\n\nUpdated note.\n\n## Facts\n\n${fence([
        row(1, 'Public fact in fence one', 'world'),
      ])}\n`;
      await putPage.handler(opCtx(engine, { remote: true }), {
        slug,
        content: remoteUpdate,
        expected_revision: snap!.revision,
      });
      const stored = await engine.getPage(slug, { sourceId: 'default' });
      expect(stored!.compiled_truth).toContain('Secret fact in fence one');
      expect(stored!.compiled_truth).toContain('Secret fact in fence two');
      const rows = await activeFacts(slug);
      expect(rows.some(r => r.fact === 'Secret fact in fence one' && !r.expired)).toBe(true);
      expect(rows.some(r => r.fact === 'Secret fact in fence two' && !r.expired)).toBe(true);
    }), 120_000);

    test('withdrawal discovery chunks >16,384-row split facts fence cleanly, finds late-batch private claim, and still refuses late-batch malformed fence', async () => withEnv(env, async () => {
      const slug = 'people/large-split-fence-example';
      const TOTAL = WITHDRAWAL_LIMITS.matchRows + 617; // 17,001 rows (> 16,384)
      const SECRET = 'Alice Example keeps the archive key in locker 42B';
      const rows = Array.from({ length: TOTAL - 1 }, (_, i) =>
        row(i + 1, `Routine planning entry number ${i + 1} for Acme Example`, 'world'));
      // Place the target private claim in the SECOND batch (past 16,384 rows); private rows never reach content_chunks.
      rows.push(row(TOTAL, SECRET, 'private'));
      const content = `---\ntitle: Large Split Fence\ntype: person\n---\n\n# Large Split Fence\n\n## Facts\n\n${fence(rows)}\n\nAfter the fence.\n`;

      expect(await importFromContent(engine, slug, content, { noEmbed: true, sourceId: 'default' })).toMatchObject({ status: 'imported' });
      const pageRow = await segmentedPageRow(engine, slug);
      expect(pageRow.body_storage).toBe('segmented');
      const [split] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n
        FROM page_body_manifest m CROSS JOIN LATERAL jsonb_array_elements(m.facts_slots) s
        WHERE m.page_id=$1 AND m.gen_to IS NULL AND m.staging_id IS NULL AND s ? 'open_start'`, [pageRow.id]);
      expect(split!.n).toBeGreaterThan(1);

      const [{ hash }] = await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [SECRET]);
      const targets = await discoverWithdrawalTargets(engine, 'default', [{ visibility: 'private', fact_hash: hash, claim: SECRET }]);
      expect(targets.map(t => t.slug)).toEqual([slug]);

      const [fact] = await coordinated(engine, tx => tx.executeRaw<{ id: number }>(`INSERT INTO facts(source_id,fact,entity_slug,visibility,source)
        VALUES ('default',$1,NULL,'private','test') RETURNING id`, [SECRET]));
      const result = await coordinated(engine, tx => recordFactWithdrawal(tx, Number(fact!.id), 'default'));
      expect(result.withdrawn).toBe(true);
      expect(result.pages.map(p => p.slug)).toEqual([slug]);
      const { body } = await reconstructedPage(engine, slug);
      expect(body.compiled_truth).toContain(`| ${TOTAL} | ~~${SECRET}~~ |`);

      // Late-batch ambiguity check: a malformed (unclosed) >16,384-row fence carrying a withdrawn claim past row 16,384
      // must still refuse with withdrawal_provenance rather than silently missing it.
      const badSlug = 'people/large-malformed-split-fence-example';
      const BAD_CLAIM = 'Bob Sample stores the backup ledger on shelf 9C';
      const badRows = Array.from({ length: TOTAL - 1 }, (_, i) =>
        row(i + 1, `Routine planning entry number ${i + 1} for Beta Example`, 'world'));
      badRows.push(row(TOTAL, BAD_CLAIM, 'private'));
      const badContent = `---\ntitle: Large Malformed Fence\ntype: person\n---\n\n# Large Malformed Fence\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n${HEADER}${badRows.join('\n')}\n`;
      await engine.setConfig('fences.normalize', 'false');
      try {
        expect(await importFromContent(engine, badSlug, badContent, { noEmbed: true, sourceId: 'default' })).toMatchObject({ status: 'imported' });
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
      const [{ hash: badHash }] = await engine.executeRaw<{ hash: string }>('SELECT gbrain_fact_fingerprint($1) AS hash', [BAD_CLAIM]);
      let badErr: unknown;
      try {
        await discoverWithdrawalTargets(engine, 'default', [{ visibility: 'private', fact_hash: badHash, claim: BAD_CLAIM }]);
      } catch (err) { badErr = err; }
      expect(badErr).toBeInstanceOf(OperationError);
      expect((badErr as OperationError).code).toBe('withdrawal_provenance');
    }), 300_000);

    test('publishFenceGeneration holds fence_absent on unread read with empty retire unless originGone', async () => withEnv(env, async () => {
      const slug = 'people/gen-unread-hold-example';
      const item = { key: 'row:1', identityHash: 'h1' };
      const held = await engine.transaction(tx => publishFenceGeneration(tx, {
        kind: FACT_FENCE_KIND, sourceId: 'default', slug, read: { state: 'unread' }, items: [item], retire: [], writer: 'extract_facts',
      }));
      expect(held).toMatchObject({ state: 'held', reason: 'fence_absent' });

      // originGone: true on a deleted/absent page bypasses the unread hold guard.
      const absentSlug = 'people/gen-origin-gone-example';
      const gone = await engine.transaction(tx => publishFenceGeneration(tx, {
        kind: FACT_FENCE_KIND, sourceId: 'default', slug: absentSlug, read: { state: 'unread' }, originGone: true, items: [], retire: [{ key: 'row:1', identityHash: 'h1' }], writer: 'extract_facts',
      }));
      expect(gone).toMatchObject({ state: 'held', reason: 'no_proof' });
    }), 60_000);

    test('unmanaged writeFactsToFence and planFence refuse legacy multi-fence pages cleanly without uncaught FenceRewriteRefusal', async () => withEnv(env, async () => {
      const slug = 'people/unmanaged-multi-fence-example';
      const repoDir = mkdtempSync(join(home, 'repo-'));
      mkdirSync(join(repoDir, 'people'), { recursive: true });
      const filePath = join(repoDir, `${slug}.md`);
      const splitDoc = `---\ntitle: Unmanaged Multi\ntype: person\n---\n\n# Unmanaged Multi\n\n${fence([row(1, 'First fence fact')])}\n\n${fence([row(2, 'Second fence fact')])}\n`;
      writeFileSync(filePath, splitDoc);
      await engine.setConfig('fences.normalize', 'false');
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [repoDir]);
      try {
        await importFromContent(engine, slug, splitDoc, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
        const writeRes = await writeFactsToFence(engine, { slug, sourceId: 'default', localPath: repoDir, resolutionSource: 'exact_page' }, [
          { fact: 'New appended fact', kind: 'fact', visibility: 'world', notability: 'medium', embedding: null, sessionId: null, source: 'chat' },
        ]);
        expect(writeRes.fenceWriteFailed).toBe(true);
        expect(writeRes.fenceRefusal).toBeInstanceOf(OperationError);
        expect(writeRes.inserted).toBe(0);

        const planned = await planFence(engine, 'default', slug, splitDoc, []);
        expect('warnings' in planned && planned.warnings.some(w => w.includes('Fence repeated_marker: in the facts fence (body)'))).toBe(true);

        // Unsupported frontmatter (---toml) alongside repeated markers falls back cleanly without aborting auditUnadoptableFacts for sibling pages.
        const tomlSlug = 'people/unmanaged-toml-multi-example';
        const goodSlug = 'people/unmanaged-audit-sibling-example';
        const tomlDoc = `---toml\ntitle = "Toml Multi"\n---\n\n# Toml Multi\n\n${fence([row(1, 'Toml fence one')])}\n\n${fence([row(2, 'Toml fence two')])}\n`;
        const goodDoc = `---\ntitle: Good Sibling\ntype: person\n---\n\n# Good Sibling\n\nBody text.\n`;
        const tomlPath = join(repoDir, `${tomlSlug}.md`);
        const goodPath = join(repoDir, `${goodSlug}.md`);
        writeFileSync(tomlPath, tomlDoc);
        writeFileSync(goodPath, goodDoc);
        await importFromContent(engine, tomlSlug, `---\ntitle: Toml Multi\ntype: person\n---\n\n# Toml Multi\n`, { noEmbed: true, sourceId: 'default', sourcePath: `${tomlSlug}.md` });
        await importFromContent(engine, goodSlug, goodDoc, { noEmbed: true, sourceId: 'default', sourcePath: `${goodSlug}.md` });
        const tomlPlanned = await planFence(engine, 'default', tomlSlug, tomlDoc, []);
        expect('warnings' in tomlPlanned && tomlPlanned.warnings.some(w => w.includes('FACTS_FENCE_REPEATED_MARKER'))).toBe(true);
        await engine.executeRaw(
          `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, notability, source) VALUES ('default', $1, 'Toml legacy row', 'fact', 'world', 'medium', 'chat'), ('default', $2, 'Legacy row with a spaced source', 'fact', 'world', 'medium', ' chat')`,
          [tomlSlug, goodSlug],
        );
        const plan = await planUnfencedFacts(engine, { sourceId: 'default' });
        const audited = await auditUnadoptableFacts(engine, plan);
        expect(audited.complete).toBe(true);
        expect(audited.records.some(r => r.slug === goodSlug && r.reason === 'fence_unrenderable')).toBe(true);
      } finally {
        await engine.executeRaw(`UPDATE sources SET local_path=NULL WHERE id='default'`);
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('remote put_page refuses malformed repeated stored Fence #2, blocks same-claim downgrade, and avoids cross-section row collisions', async () => withEnv(env, async () => {
      // 1) Malformed Fence #2 refuses fail-closed rather than dropping hidden rows.
      const malSlug = 'people/legacy-malformed-fence2-example';
      const malStored = `---\ntitle: Legacy Malformed\ntype: person\n---\n\n# Legacy Malformed\n\n${fence([row(1, 'Public one')])}\n\n${FACTS_FENCE_BEGIN}\n| broken header\n`;
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, malSlug, malStored, { noEmbed: true, sourceId: 'default' });
        const malSnap = await engine.readPageSnapshot(malSlug, { sourceId: 'default' });
        let malErr: unknown;
        try {
          await putPage.handler(opCtx(engine, { remote: true }), {
            slug: malSlug,
            content: `---\ntitle: Legacy Malformed\ntype: person\n---\n\n# Legacy Malformed\n\n${fence([row(1, 'Public one')])}\n`,
            expected_revision: malSnap!.revision,
          });
        } catch (err) { malErr = err; }
        expect(malErr).toBeInstanceOf(OperationError);
        expect((malErr as OperationError).reason).toBe('target_fence_malformed');

        // 2) Same-rowNum + same-claim world downgrade refuses: a second private copy beside a world copy protects nothing.
        const crossSlug = 'people/legacy-cross-col-renumber-example';
        const crossStored = `---\ntitle: Cross Col\ntype: person\n---\n\n# Cross Col\n\n${fence([row(1, 'Public one')])}\n\n${reorderedFence([reorderedRow(2, 'Top secret claim', 'private')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline public fact')])}\n`;
        await importFromContent(engine, crossSlug, crossStored, { noEmbed: true, sourceId: 'default' });
        const crossSnap = await engine.readPageSnapshot(crossSlug, { sourceId: 'default' });
        // Remote caller attempts to write world visibility at row 2 with the exact same claim, while keeping timeline row 3.
        let crossErr: unknown;
        try {
          await putPage.handler(opCtx(engine, { remote: true }), {
            slug: crossSlug,
            content: `---\ntitle: Cross Col\ntype: person\n---\n\n# Cross Col\n\n${fence([row(1, 'Public one'), row(2, 'Top secret claim', 'world')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline public fact')])}\n`,
            expected_revision: crossSnap!.revision,
          });
        } catch (err) { crossErr = err; }
        expect(crossErr).toBeInstanceOf(OperationError);
        expect((crossErr as OperationError).reason).toBe('target_fence_malformed');
        const afterCross = await engine.getPage(crossSlug, { sourceId: 'default' });
        expect((await engine.readPageSnapshot(crossSlug, { sourceId: 'default' }))!.revision).toBe(crossSnap!.revision);
        const secretRows = afterCross!.compiled_truth.split('\n').filter(line => line.includes('Top secret claim'));
        expect(secretRows).toHaveLength(1);
        expect(secretRows[0]).toContain('| private |');
        expect(secretRows[0]).not.toContain('| world |');
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('prepareReconcileResult preserves Fence #2 private rows and refuses visibility downgrade on legacy 2-fence pages', async () => withEnv(env, async () => {
      const slug = 'people/reconcile-fence2-private-example';
      const storedDoc = `---\ntitle: Reconcile Fence2\ntype: person\n---\n\n# Reconcile Fence2\n\n${fence([row(1, 'Public fact')])}\n\n${reorderedFence([reorderedRow(2, 'Private reconcile secret', 'private')])}\n`;
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, slug, storedDoc, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
        const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

        // 1) Reconciling a clean 1-fence world-only file must restore the private row from Fence #2.
        const worldFile = reconcileCanonical({ ...snapshot.page, compiled_truth: `# Reconcile Fence2\n\n${fence([row(1, 'Public fact')])}` }, snapshot.tags);
        const stateKeep = { path: `${slug}.md`, snapshot, file: worldFile, originSourcePath: null, pins: { source_id: 'default', slug, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        const kept = await prepareReconcileResult(engine, stateKeep, [{ path: '/compiled_truth', action: 'take_file' }]);
        expect(kept.ready).toBeDefined();
        expect(kept.ready!.parsedPage.compiled_truth).toContain('Private reconcile secret');
        expect(kept.ready!.parsedPage.compiled_truth).toContain('| private |');

        // 2) Reconciling a file that downgrades Fence #2's private row to world must refuse permission_denied.
        const downgradeFile = reconcileCanonical({ ...snapshot.page, compiled_truth: `# Reconcile Fence2\n\n${fence([row(1, 'Public fact'), row(2, 'Private reconcile secret', 'world')])}` }, snapshot.tags);
        const stateDown = { path: `${slug}.md`, snapshot, file: downgradeFile, originSourcePath: null, pins: { source_id: 'default', slug, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        let downErr: unknown;
        try { await prepareReconcileResult(engine, stateDown, [{ path: '/compiled_truth', action: 'take_file' }]); } catch (err) { downErr = err; }
        expect(downErr).toBeInstanceOf(OperationError);
        expect((downErr as OperationError).code).toBe('permission_denied');
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('unbalanced inline timeline begin marker followed by table rows still holds under FACTS_FENCE_BELOW_SENTINEL', async () => withEnv(env, async () => {
      const slug = 'people/unbalanced-inline-timeline-example';
      await importFromContent(engine, slug,
        `---\ntitle: Unbalanced Timeline\ntype: person\n---\n\n# Unbalanced Timeline\n\n${fence([row(1, 'Body fact'), row(2, 'Previously indexed timeline fact')])}\n`,
        { noEmbed: true, sourceId: 'default' });
      expect((await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] })).factsInserted).toBe(2);

      // Now move row 2 into an unbalanced inline-begin timeline fence (closing end marker lost).
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, slug,
          `---\ntitle: Unbalanced Timeline\ntype: person\n---\n\n# Unbalanced Timeline\n\n${fence([row(1, 'Body fact')])}\n\n<!-- timeline -->\n\nFacts: ${FACTS_FENCE_BEGIN}\n${HEADER}${row(2, 'Previously indexed timeline fact')}\n`,
          { noEmbed: true, sourceId: 'default' });
        const ef = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(ef.factsDeleted).toBe(0);
        expect(ef.warnings.some(w => w.includes('FACTS_FENCE_BELOW_SENTINEL'))).toBe(true);
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('fenceRowKeys reads fence rows from a materialized segmented page', async () => withEnv(env, async () => {
      const slug = 'people/mat-seg-fence-evidence-example';
      await engine.setConfig('pages.segmented_storage', 'on');
      try {
        const doc = `---\ntitle: Materialized Evidence\ntype: person\n---\n\n# Materialized Evidence\n\n${filler('PartA', 800_000)}\n${fence([row(1, 'Segmented evidence claim A'), row(2, 'Segmented evidence claim B')])}\n\n${filler('PartB', 800_000)}`;
        expect(await importFromContent(engine, slug, doc, { sourceId: 'default', noEmbed: true })).toMatchObject({ status: 'imported' });
        const unread = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.page;
        expect(unread.body_storage).toBe('segmented');
        expect(fenceRowKeys(unread, slug, 'default').size).toBe(0);
        const mat = await materializedPage(engine, unread);
        expect(mat.body_storage).toBe('segmented');
        const keys = [...fenceRowKeys(mat, slug, 'default')];
        expect(keys.length).toBe(2);
        expect(keys.some(k => k.includes('Segmented evidence claim A'))).toBe(true);
        expect(keys.some(k => k.includes('Segmented evidence claim B'))).toBe(true);
        expect([...await pageFenceRowKeys(engine, mat, slug, 'default')]).toEqual(keys);
      } finally {
        await engine.setConfig('pages.segmented_storage', 'off');
      }
    }), 120_000);

    test('prepareReconcileResult blocks private downgrade/tamper, repeated incoming fence, INT4 overflow, and consolidates cleanly', async () => withEnv(env, async () => {
      await engine.setConfig('fences.normalize', 'false');
      try {
        const slugDowngrade = 'people/reconcile-world-clobber-example';
        const storedCollision = `---\ntitle: World Clobber\ntype: person\n---\n\n# World Clobber\n\n${fence([row(1, 'Shared secret claim', 'private')])}\n\n${reorderedFence([reorderedRow(1, 'Shared secret claim', 'world')])}\n`;
        await importFromContent(engine, slugDowngrade, storedCollision, { noEmbed: true, sourceId: 'default', sourcePath: `${slugDowngrade}.md` });
        const snap1 = (await engine.readPageSnapshot(slugDowngrade, { sourceId: 'default' }))!;
        const incomingWorld = reconcileCanonical({ ...snap1.page, compiled_truth: `# World Clobber\n\n${fence([row(1, 'Shared secret claim', 'world')])}` }, snap1.tags);
        const st1 = { path: `${slugDowngrade}.md`, snapshot: snap1, file: incomingWorld, originSourcePath: null, pins: { source_id: 'default', slug: slugDowngrade, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        let err1: unknown;
        try { await prepareReconcileResult(engine, st1, [{ path: '/compiled_truth', action: 'take_file' }]); } catch (err) { err1 = err; }
        expect(err1).toBeInstanceOf(OperationError);
        expect((err1 as OperationError).code).toBe('permission_denied');

        const slugPair = 'people/reconcile-colliding-private-pair-example';
        const storedPair = `---\ntitle: Colliding Pair\ntype: person\n---\n\n# Colliding Pair\n\n${fence([row(1, 'Private alpha claim', 'private')])}\n\n${reorderedFence([reorderedRow(1, 'Private beta claim', 'private')])}\n\n<!-- timeline -->\n\n${fence([row(2, 'Timeline world claim', 'world')])}\n`;
        await importFromContent(engine, slugPair, storedPair, { noEmbed: true, sourceId: 'default', sourcePath: `${slugPair}.md` });
        const snap2 = (await engine.readPageSnapshot(slugPair, { sourceId: 'default' }))!;

        const struckBeta = '| 1 | ~~Private beta claim~~ | fact | 1.0 | private | medium | 2026-01-01 |  | chat | forgotten: tampered |';
        const tamperFile = reconcileCanonical({ ...snap2.page, compiled_truth: `# Colliding Pair\n\n${fence([struckBeta])}` }, snap2.tags);
        const stTamper = { path: `${slugPair}.md`, snapshot: snap2, file: tamperFile, originSourcePath: null, pins: { source_id: 'default', slug: slugPair, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        let errTamper: unknown;
        try { await prepareReconcileResult(engine, stTamper, [{ path: '/compiled_truth', action: 'take_file' }]); } catch (err) { errTamper = err; }
        expect(errTamper).toBeInstanceOf(OperationError);
        expect((errTamper as OperationError).code).toBe('permission_denied');

        const consolidatedFile = reconcileCanonical({ ...snap2.page, compiled_truth: `# Colliding Pair\n\n${fence([row(1, 'Private alpha claim', 'private'), row(3, 'Private beta claim', 'private')])}` }, snap2.tags);
        const stConsolidate = { path: `${slugPair}.md`, snapshot: snap2, file: consolidatedFile, originSourcePath: null, pins: { source_id: 'default', slug: slugPair, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        const consolidated = await prepareReconcileResult(engine, stConsolidate, [{ path: '/compiled_truth', action: 'take_file' }]);
        expect(consolidated.ready).toBeDefined();
        const consFacts = parseFactsFence(consolidated.ready!.parsedPage.compiled_truth).facts;
        expect(consFacts.filter(f => f.claim === 'Private beta claim')).toHaveLength(1);
        expect(consFacts.filter(f => f.claim === 'Private alpha claim')).toHaveLength(1);
        expect(consFacts.map(f => f.rowNum)).toEqual([1, 3]);

        const worldOnlyFile = reconcileCanonical({ ...snap2.page, compiled_truth: `# Colliding Pair\n\n${fence([row(1, 'New public fact', 'world')])}` }, snap2.tags);
        const stWorld = { path: `${slugPair}.md`, snapshot: snap2, file: worldOnlyFile, originSourcePath: null, pins: { source_id: 'default', slug: slugPair, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        const restored = await prepareReconcileResult(engine, stWorld, [{ path: '/compiled_truth', action: 'take_file' }]);
        expect(restored.ready).toBeDefined();
        const bodyRows = parseFactsFence(restored.ready!.parsedPage.compiled_truth).facts;
        expect(bodyRows.map(f => f.rowNum).includes(2)).toBe(false);
        expect(bodyRows.some(f => f.claim === 'Private alpha claim' && f.visibility === 'private')).toBe(true);
        expect(bodyRows.some(f => f.claim === 'Private beta claim' && f.visibility === 'private')).toBe(true);

        const dupIncoming = reconcileCanonical({ ...snap2.page, compiled_truth: `# Colliding Pair\n\n${fence([row(1, 'A')])}\n\n${fence([row(3, 'B')])}` }, snap2.tags);
        const stDupIn = { path: `${slugPair}.md`, snapshot: snap2, file: dupIncoming, originSourcePath: null, pins: { source_id: 'default', slug: slugPair, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
        let errDupIn: unknown;
        try { await prepareReconcileResult(engine, stDupIn, [{ path: '/compiled_truth', action: 'take_file' }]); } catch (err) { errDupIn = err; }
        expect(errDupIn).toBeInstanceOf(OperationError);
        expect((errDupIn as OperationError).code).toBe('invalid_params');

        const slugInt4 = 'people/int4-overflow-hidden-row-example';
        await importFromContent(engine, slugInt4, `---\ntitle: Int4 Overflow\ntype: person\n---\n\n# Int4 Overflow\n\n${fence([row(2147483647, 'Hidden max-int4 row', 'private')])}\n`, { noEmbed: true, sourceId: 'default' });
        const int4Snap = await engine.readPageSnapshot(slugInt4, { sourceId: 'default' });
        let int4Err: unknown;
        try {
          await putPage.handler(opCtx(engine, { remote: true }), {
            slug: slugInt4,
            source_id: 'default',
            expected_revision: int4Snap!.revision,
            content: `---\ntitle: Int4 Overflow\ntype: person\n---\n\n# Int4 Overflow\n\n${fence([row(2147483647, 'Colliding world row at INT4 max', 'world')])}\n`,
          });
        } catch (err) {
          int4Err = err;
        }
        expect(int4Err).toBeInstanceOf(OperationError);
        expect((int4Err as OperationError).code).toBe('invalid_params');
        expect((int4Err as OperationError).message).toContain('target_fence_malformed');
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('duplicate-facts repair classifies repeated-fence pages as repeated_fence instead of throwing or misreporting changed_since_preview', async () => withEnv(env, async () => {
      const slug = 'people/dup-facts-repeated-fence-example';
      const dupClaim = 'Alice Example attends weekly standups.';
      const singleFenceDoc = `---\ntitle: Dup Repeated Fence\ntype: person\n---\n\n# Dup Repeated Fence\n\n${fence([row(1, dupClaim), row(2, dupClaim)])}\n`;
      await putPage.handler(opCtx(engine, { remote: false }), { slug, source_id: 'default', content: singleFenceDoc });

      const runDupRepair = async (args: string[]) => {
        const lines: string[] = [];
        const orig = console.log;
        console.log = (...parts: unknown[]) => { lines.push(parts.map(String).join(' ')); };
        try { await runRepairCommand(engine, ['duplicate-facts', ...args, '--json']); } finally { console.log = orig; }
        return JSON.parse(lines.join('\n')).results[0] as Record<string, any>;
      };

      const pre = await runDupRepair([]);
      expect(pre.residuals.copies_to_retire).toBeGreaterThanOrEqual(1);
      await engine.setConfig('fences.normalize', 'false');
      try {
        await engine.executeRaw(
          `UPDATE pages SET compiled_truth = compiled_truth || E'\\n\\n' || $2 WHERE source_id = 'default' AND slug = $1`,
          [slug, reorderedFence([reorderedRow(3, 'Extra fence row')])],
        );
        const applied = await runDupRepair(['--apply', '--expect', pre.preview_hash, '--yes']);
        expect(applied.outcomes).toEqual({ repeated_fence: 1 });
        expect(applied.outcome_items[0]).toMatchObject({ outcome: 'repeated_fence', detail: { repeated_fence: 1 } });

        const postPreview = await runDupRepair([]);
        expect(postPreview.residuals.repeated_fence).toBeGreaterThanOrEqual(1);
        expect(postPreview.listing.some((l: { class: string }) => l.class === 'repeated_fence')).toBe(true);
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    test('timelineHasGenuineFactsFenceMarker rejects unrelated tables/blockquotes and detects unclosed inline fences past comments/headings', () => {
      const unrelatedTable = `Note about ${FACTS_FENCE_BEGIN} syntax:\n\n| Name | Role |\n|---|---|\n| Alice | Engineer |\n`;
      expect(timelineHasGenuineFactsFenceMarker(unrelatedTable)).toBe(false);

      const blockquoted = `> ${FACTS_FENCE_BEGIN}\n| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n`;
      expect(timelineHasGenuineFactsFenceMarker(blockquoted)).toBe(false);

      const unclosedWithComment = `Facts: ${FACTS_FENCE_BEGIN}\n<!-- auto-generated -->\n### Table\n${HEADER}${row(1, 'Unclosed timeline fact')}\n`;
      expect(timelineHasGenuineFactsFenceMarker(unclosedWithComment)).toBe(true);
    });

    test('planFence refuses malformed timeline fences and avoids rowNum collision with timeline fence rows on split pages', async () => withEnv(env, async () => {
      const slug = 'people/split-page-plan-fence-example';
      const splitGood = `---\ntitle: Split Plan Fence\ntype: person\n---\n\n# Split Plan Fence\n\n${fence([row(1, 'Body fact')])}\n\n<!-- timeline -->\n\n${fence([row(5, 'Timeline fact')])}\n`;
      await importFromContent(engine, slug, splitGood, { noEmbed: true, sourceId: 'default' });
      const planned = await planFence(engine, 'default', slug, splitGood, [{
        id: '999',
        source_id: 'default',
        entity_slug: slug,
        fact: 'Newly adopted fact',
        kind: 'fact',
        confidence: 1.0,
        visibility: 'world',
        notability: 'medium',
        valid_from: new Date('2026-01-01T00:00:00Z'),
        valid_until: null,
        source: 'chat',
        context: null,
        claim_metric: null,
        claim_value: null,
        claim_unit: null,
        claim_period: null,
        attributed_to: null,
        page_exists: true,
      }]);
      expect('assignments' in planned).toBe(true);
      if ('assignments' in planned) {
        expect(planned.assignments[0]!.row_num).toBeGreaterThan(5);
      }

      const splitMalformed = `---\ntitle: Split Malformed\ntype: person\n---\n\n# Split Malformed\n\n${fence([row(1, 'Body fact')])}\n\n<!-- timeline -->\n\n${FACTS_FENCE_BEGIN}\n${HEADER}| bad | malformed |\n${FACTS_FENCE_END}\n`;
      const badPlanned = await planFence(engine, 'default', slug, splitMalformed, [{
        id: '1000',
        source_id: 'default',
        entity_slug: slug,
        fact: 'Should refuse',
        kind: 'fact',
        confidence: 1.0,
        visibility: 'world',
        notability: 'medium',
        valid_from: new Date('2026-01-01T00:00:00Z'),
        valid_until: null,
        source: 'chat',
        context: null,
        claim_metric: null,
        claim_value: null,
        claim_unit: null,
        claim_period: null,
        attributed_to: null,
        page_exists: true,
      }]);
      expect('warnings' in badPlanned).toBe(true);
    }), 120_000);

    test('unmanaged writeFactsToFence appends to a memory/unattributed fence that carries an entity column', async () => withEnv(env, async () => {
      const slug = 'memory/unattributed';
      const repoDir = mkdtempSync(join(home, 'repo-holding-'));
      mkdirSync(join(repoDir, 'memory'), { recursive: true });
      const filePath = join(repoDir, `${slug}.md`);
      const heldFence = renderFactsTable([{ rowNum: 1, claim: 'Acme Example signs the lease in May', kind: 'fact', confidence: 1, visibility: 'world',
        notability: 'medium', validFrom: '2026-01-01', source: 'chat', active: true, entity: 'companies/acme-example' }]);
      const doc = `---\ntitle: Unattributed memory\ntype: note\n---\n\n# Unattributed memory\n\n## Facts\n\n${heldFence}\n`;
      expect(parseFactsFenceFor(doc, { slug })).toMatchObject({ warnings: [], facts: [{ entity: 'companies/acme-example' }] });
      writeFileSync(filePath, doc);
      await engine.executeRaw(`UPDATE sources SET local_path=$1 WHERE id='default'`, [repoDir]);
      try {
        await importFromContent(engine, slug, doc, { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
        const res = await writeFactsToFence(engine, { slug, sourceId: 'default', localPath: repoDir, resolutionSource: 'exact_page' }, [
          { fact: 'Held follow-up fact', kind: 'fact', visibility: 'world', notability: 'medium', embedding: null, sessionId: null, source: 'chat' },
        ]);
        expect(res.fenceWriteFailed).toBeUndefined();
        expect(res.fenceRefusal).toBeUndefined();
        expect(res.inserted).toBe(1);
        const written = parseFactsFenceFor(readFileSync(filePath, 'utf-8'), { slug });
        expect(written.warnings).toEqual([]);
        expect(written.facts.map(f => [f.rowNum, f.claim, f.entity])).toEqual([
          [1, 'Acme Example signs the lease in May', 'companies/acme-example'],
          [2, 'Held follow-up fact', undefined],
        ]);
      } finally {
        await engine.executeRaw(`UPDATE sources SET local_path=NULL WHERE id='default'`);
      }
    }), 120_000);

    test('a quoted mention of both facts markers in the timeline does not hold body fence edits under FACTS_FENCE_BELOW_SENTINEL', async () => withEnv(env, async () => {
      const slug = 'people/timeline-quoted-markers-example';
      const timeline = `> Example: ${FACTS_FENCE_BEGIN} then ${FACTS_FENCE_END}`;
      const doc = (rows: string[]) => `---\ntitle: Quoted Markers\ntype: person\n---\n\n# Quoted Markers\n\n## Facts\n\n${fence(rows)}\n\n<!-- timeline -->\n\n${timeline}\n`;
      expect(factsFenceView({ compiled_truth: fence([row(1, 'Quoted body fact one')]), timeline })).toMatchObject({
        timeline: { facts: [], warnings: [] }, sections: { body: true, timeline: true }, timelineMarker: false });
      await engine.setConfig('fences.normalize', 'false');
      try {
        await importFromContent(engine, slug, doc([row(1, 'Quoted body fact one')]), { noEmbed: true, sourceId: 'default' });
        expect((await engine.getPage(slug, { sourceId: 'default' }))!.timeline).toContain(timeline);
        const first = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(first.warnings.filter(w => w.includes('FACTS_FENCE'))).toEqual([]);
        expect(first.factsInserted).toBe(1);

        await importFromContent(engine, slug, doc([row(1, 'Quoted body fact one'), row(2, 'Quoted body fact two')]), { noEmbed: true, sourceId: 'default' });
        const second = await runExtractFacts(engine, { sourceId: 'default', slugs: [slug] });
        expect(second.warnings.filter(w => w.includes('FACTS_FENCE'))).toEqual([]);
        expect(second.factsInserted).toBe(1);
        expect(await activeFacts(slug)).toEqual([
          { row_num: 1, fact: 'Quoted body fact one', expired: false },
          { row_num: 2, fact: 'Quoted body fact two', expired: false },
        ]);
      } finally {
        await engine.setConfig('fences.normalize', 'true');
      }
    }), 120_000);

    /** A legacy page keeps its repeated fences only while fence normalization is off. */
    const legacy = (run: () => Promise<void>) => withEnv(env, async () => {
      await engine.setConfig('fences.normalize', 'false');
      try { await run(); } finally { await engine.setConfig('fences.normalize', 'true'); }
    });
    const personPage = (title: string, body: string) => `---\ntitle: ${title}\ntype: person\n---\n\n# ${title}\n\n${body}\n`;
    const storeLegacy = (slug: string, title: string, body: string) =>
      importFromContent(engine, slug, personPage(title, body), { noEmbed: true, sourceId: 'default', sourcePath: `${slug}.md` });
    const bodyFacts = async (slug: string) => parseFactsFence((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth).facts;
    const remotePut = async (slug: string, title: string, body: string) => putPage.handler(opCtx(engine, { remote: true }),
      { slug, content: personPage(title, body), expected_revision: (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision });
    const reconcile = async (slug: string, change: { compiled_truth?: string; timeline?: string }) => {
      const snapshot = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      const state = { path: `${slug}.md`, snapshot, file: reconcileCanonical({ ...snapshot.page, ...change }, snapshot.tags), originSourcePath: null,
        pins: { source_id: 'default', slug, assessment_at: new Date().toISOString() } } as unknown as ReconcileState;
      return prepareReconcileResult(engine, state, Object.keys(change).map(key => ({ path: `/${key}`, action: 'take_file' as const })));
    };
    const refusal = async (run: Promise<unknown>) => {
      try { await run; } catch (err) { if (err instanceof OperationError) return err; throw err; }
      throw new Error('the write did not refuse');
    };
    /** Two private rows under #2 in two blocks, and a struck row superseded by #2: moving either row repoints the struck row. */
    const supersededCollision = `${fence([row(1, 'Public fact'), row(2, 'Chain claim A', 'private')])}\n\n${reorderedFence([
      reorderedRow(2, 'Chain claim B', 'private'), reorderedCellRow(3, '~~Chain old claim~~', 'private', 'superseded by #2')])}`;

    test('remote put_page over a legacy 2-fence page honors a strike of a private row without restoring the old active copy', () => legacy(async () => {
      const slug = 'people/legacy-remote-strike-example';
      await storeLegacy(slug, 'Remote Strike', `${fence([row(1, 'Public one')])}\n\n${reorderedFence([reorderedRow(2, 'Legacy strike secret', 'private')])}`);
      await remotePut(slug, 'Remote Strike', fence([row(1, 'Public one'), cellRow(2, '~~Legacy strike secret~~', 'private', 'forgotten: owner asked')]));
      expect((await bodyFacts(slug)).filter(f => f.claim === 'Legacy strike secret').map(f => [f.rowNum, f.active, f.visibility]))
        .toEqual([[2, false, 'private']]);
    }), 120_000);

    test('remote put_page that consolidates two private rows stored under one number keeps one row per claim', () => legacy(async () => {
      const slug = 'people/legacy-remote-consolidation-example';
      await storeLegacy(slug, 'Remote Consolidation',
        `${fence([row(1, 'Consolidated private A', 'private')])}\n\n${reorderedFence([reorderedRow(1, 'Consolidated private B', 'private')])}`);
      await remotePut(slug, 'Remote Consolidation', fence([row(1, 'Consolidated private A', 'private'), row(2, 'Consolidated private B', 'private')]));
      expect((await bodyFacts(slug)).map(f => [f.rowNum, f.claim])).toEqual([[1, 'Consolidated private A'], [2, 'Consolidated private B']]);
    }), 120_000);

    test('remote put_page refuses to renumber a colliding private row that a superseded cell points at', () => legacy(async () => {
      const slug = 'people/legacy-remote-superseded-example';
      await storeLegacy(slug, 'Remote Superseded', supersededCollision);
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect((await refusal(remotePut(slug, 'Remote Superseded', fence([row(1, 'Public fact')])))).reason).toBe('target_fence_malformed');
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect({ revision: after.revision, body: after.page.compiled_truth }).toEqual({ revision: before.revision, body: before.page.compiled_truth });
    }), 120_000);

    test('prepareReconcileResult refuses a world row that copies a private claim or context from the other section', () => legacy(async () => {
      const slug = 'people/reconcile-cross-section-example';
      const privateContext = 'Told in the confidential board memo';
      const storedTimelineRow = cellRow(2, 'Timeline public claim', 'world', 'Shared at the public launch event');
      await storeLegacy(slug, 'Cross Section',
        `${fence([cellRow(1, 'Cross section body secret', 'private', privateContext)])}\n\n<!-- timeline -->\n\n${fence([storedTimelineRow])}`);
      for (const copied of [cellRow(3, 'New timeline note', 'world', privateContext), row(3, 'Cross section body secret', 'world')]) {
        expect((await refusal(reconcile(slug, { timeline: fence([storedTimelineRow, copied]) }))).code).toBe('permission_denied');
      }
      // The stored world row with its own context, and a new world row whose context no private row holds, pass.
      const allowed = await reconcile(slug, { timeline: fence([storedTimelineRow, cellRow(3, 'New timeline note', 'world', 'Announced in the public changelog')]) });
      expect(allowed.ready).toBeDefined();
    }), 120_000);

    test('prepareReconcileResult keeps both copies of a private claim stored under #2 and #7 when the file carries only #2', () => legacy(async () => {
      const slug = 'people/reconcile-twin-private-example';
      await storeLegacy(slug, 'Twin Private',
        `${fence([row(1, 'Public fact'), row(2, 'Twin private claim', 'private')])}\n\n${reorderedFence([reorderedRow(7, 'Twin private claim', 'private')])}`);
      const kept = await reconcile(slug, { compiled_truth: `# Twin Private\n\n${fence([row(1, 'Public fact'), row(2, 'Twin private claim', 'private')])}` });
      expect(parseFactsFence(kept.ready!.parsedPage.compiled_truth).facts.filter(f => f.claim === 'Twin private claim').map(f => [f.rowNum, f.visibility]))
        .toEqual([[2, 'private'], [7, 'private']]);
    }), 120_000);

    test('prepareReconcileResult refuses to renumber a colliding private row that a superseded cell points at, and takes a file that numbers the rows itself', () => legacy(async () => {
      const slug = 'people/reconcile-superseded-collision-example';
      await storeLegacy(slug, 'Superseded Collision', supersededCollision);
      const refused = await refusal(reconcile(slug, { compiled_truth: `# Superseded Collision\n\n${fence([row(1, 'Public fact')])}` }));
      expect({ code: refused.code, names: refused.message.includes('superseded') }).toEqual({ code: 'invalid_params', names: true });
      const resolved = await reconcile(slug, { compiled_truth: `# Superseded Collision\n\n${fence([row(1, 'Public fact'), row(2, 'Chain claim A', 'private'),
        cellRow(3, '~~Chain old claim~~', 'private', 'superseded by #2'), row(4, 'Chain claim B', 'private')])}` });
      expect(parseFactsFence(resolved.ready!.parsedPage.compiled_truth).facts.map(f => [f.rowNum, f.claim]))
        .toEqual([[1, 'Public fact'], [2, 'Chain claim A'], [3, 'Chain old claim'], [4, 'Chain claim B']]);
    }), 120_000);

    test('remote put_page matches exact moved private rows before claim-only edits on same-claim collisions', () => legacy(async () => {
      const slug = 'people/legacy-same-claim-move-strike-example';
      await storeLegacy(slug, 'Move And Strike',
        `${fence([cellRow(1, 'Same claim', 'private', 'first context')])}\n\n${reorderedFence([reorderedCellRow(1, 'Same claim', 'private', 'second context')])}`);
      await remotePut(slug, 'Move And Strike', fence([
        cellRow(1, '~~Same claim~~', 'private', 'forgotten: second context'),
        cellRow(2, 'Same claim', 'private', 'first context'),
      ]));
      expect((await bodyFacts(slug)).map(f => [f.rowNum, f.active, f.context])).toEqual([
        [1, false, 'forgotten: second context'],
        [2, true, 'first context'],
      ]);
    }), 120_000);

    test('remote put_page refuses same-claim world downgrade in the non-repeating section of a legacy 2-fence page', () => legacy(async () => {
      const slug = 'people/legacy-nonrepeating-timeline-downgrade-example';
      await storeLegacy(slug, 'Nonrepeating Downgrade',
        `${fence([row(1, 'Body one')])}\n\n${reorderedFence([reorderedRow(2, 'Body two')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline private secret', 'private')])}`);
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect((await refusal(remotePut(slug, 'Nonrepeating Downgrade',
        `${fence([row(1, 'Body one'), row(2, 'Body two')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline private secret', 'world')])}`))).reason).toBe('target_fence_malformed');
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(after.revision).toBe(before.revision);
    }), 120_000);

    test('remote put_page and reconcile refuse renumbering a colliding body row referenced by supersededBy in timeline', () => legacy(async () => {
      const slug = 'people/legacy-cross-section-superseded-example';
      await storeLegacy(slug, 'Cross Section Superseded',
        `${fence([row(1, 'Public fact'), row(2, 'Body claim A', 'private')])}\n\n${reorderedFence([reorderedRow(2, 'Body claim B', 'private')])}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`);
      expect((await refusal(remotePut(slug, 'Cross Section Superseded',
        `${fence([row(1, 'Public fact')])}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`))).reason).toBe('target_fence_malformed');
      const recRef = await refusal(reconcile(slug, { compiled_truth: `# Cross Section Superseded\n\n${fence([row(1, 'Public fact')])}` }));
      expect({ code: recRef.code, names: recRef.message.includes('superseded') }).toEqual({ code: 'invalid_params', names: true });
      // Moving BOTH colliding #2 rows to #4 and #5 (leaving #2 absent while timeline still points at superseded by #2) must also refuse.
      const movedBoth = fence([row(1, 'Public fact'), row(4, 'Body claim A', 'private'), row(5, 'Body claim B', 'private')]);
      expect((await refusal(remotePut(slug, 'Cross Section Superseded',
        `${movedBoth}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`))).reason).toBe('target_fence_malformed');
      const recMovedBoth = await refusal(reconcile(slug, { compiled_truth: `# Cross Section Superseded\n\n${movedBoth}` }));
      expect({ code: recMovedBoth.code, names: recMovedBoth.message.includes('superseded') }).toEqual({ code: 'invalid_params', names: true });
      // Putting an unrelated claim at #2 while moving both original #2 claims to #4/#5 must also refuse.
      const hijackedTarget = fence([row(1, 'Public fact'), row(2, 'Unrelated replacement claim'), row(4, 'Body claim A', 'private'), row(5, 'Body claim B', 'private')]);
      expect((await refusal(remotePut(slug, 'Cross Section Superseded',
        `${hijackedTarget}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`))).reason).toBe('target_fence_malformed');
      const recHijacked = await refusal(reconcile(slug, { compiled_truth: `# Cross Section Superseded\n\n${hijackedTarget}` }));
      expect({ code: recHijacked.code, names: recHijacked.message.includes('superseded') }).toEqual({ code: 'invalid_params', names: true });
      // Also refuse when one stored #2 was world (omitted by incoming), the private #2 moved to #5, and an unrelated claim took #2.
      const mixedSlug = 'people/legacy-mixed-world-private-superseded-example';
      await storeLegacy(mixedSlug, 'Mixed Superseded',
        `${fence([row(1, 'Public fact'), row(2, 'Original world claim', 'world')])}\n\n${reorderedFence([reorderedRow(2, 'Original private claim', 'private')])}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`);
      const mixedHijack = fence([row(1, 'Public fact'), row(2, 'Unrelated replacement claim', 'world'), row(5, 'Original private claim', 'private')]);
      expect((await refusal(remotePut(mixedSlug, 'Mixed Superseded',
        `${mixedHijack}\n\n<!-- timeline -->\n\n${fence([cellRow(3, '~~Old timeline claim~~', 'world', 'superseded by #2')])}`))).reason).toBe('target_fence_malformed');
    }), 120_000);

    test('remote put_page refuses a legacy 2-fence page whose non-repeating sibling section has parse warnings alongside private rows', () => legacy(async () => {
      const slug = 'people/legacy-malformed-sibling-section-example';
      const malformedTimeline = `${FACTS_FENCE_BEGIN}\n${HEADER}| bad | malformed |\n${row(3, 'Sibling private secret', 'private')}\n${FACTS_FENCE_END}`;
      await storeLegacy(slug, 'Malformed Sibling',
        `${fence([row(1, 'Body one')])}\n\n${reorderedFence([reorderedRow(2, 'Body two')])}\n\n<!-- timeline -->\n\n${malformedTimeline}`);
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect((await refusal(remotePut(slug, 'Malformed Sibling',
        `${fence([row(1, 'Body one'), row(2, 'Body two')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Sibling private secret', 'world')])}`))).reason).toBe('target_fence_malformed');
      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(after.revision).toBe(before.revision);
    }), 120_000);
  });
}
