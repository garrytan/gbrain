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
 * 2. Fails when: canonical readers or segmented scanners ignore Fence #2 without
 *    flagging repetition, `extract_facts` expires Fence #2 rows, remote round-trip
 *    drops private Fence #2 rows, or `discoverWithdrawalTargets` refuses a 17,001-row
 *    split fence with `split_fence_rows`.
 * 3. Runs on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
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
import { planFence } from '../src/core/facts/unfenced-facts.ts';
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
        expect('warnings' in planned && planned.warnings.some(w => w.includes('FACTS_FENCE_REPEATED_MARKER'))).toBe(true);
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

        // 2) Same-rowNum + same-claim world downgrade + existing timeline rowNum M+1: preserves private row without self-collision.
        const crossSlug = 'people/legacy-cross-col-renumber-example';
        const crossStored = `---\ntitle: Cross Col\ntype: person\n---\n\n# Cross Col\n\n${fence([row(1, 'Public one')])}\n\n${reorderedFence([reorderedRow(2, 'Top secret claim', 'private')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline public fact')])}\n`;
        await importFromContent(engine, crossSlug, crossStored, { noEmbed: true, sourceId: 'default' });
        const crossSnap = await engine.readPageSnapshot(crossSlug, { sourceId: 'default' });
        // Remote caller attempts to write world visibility at row 2 with the exact same claim, while keeping timeline row 3.
        await putPage.handler(opCtx(engine, { remote: true }), {
          slug: crossSlug,
          content: `---\ntitle: Cross Col\ntype: person\n---\n\n# Cross Col\n\n${fence([row(1, 'Public one'), row(2, 'Top secret claim', 'world')])}\n\n<!-- timeline -->\n\n${fence([row(3, 'Timeline public fact')])}\n`,
          expected_revision: crossSnap!.revision,
        });
        const afterCross = await engine.getPage(crossSlug, { sourceId: 'default' });
        expect(afterCross!.compiled_truth).toContain('| private |');
        expect(afterCross!.compiled_truth).toContain('Top secret claim');
        // Renumbered private row must not collide with timeline row 3 (assigned row 4).
        expect(afterCross!.compiled_truth).toContain('| 4 | Top secret claim | fact | 1.0 | private |');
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
  });
}
