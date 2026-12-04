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
import { mkdtempSync, rmSync } from 'node:fs';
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
import { fenceTooLargeError } from '../src/core/page-body/read-range.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { readFenceBlocks } from '../src/core/generations/fence.ts';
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

test('fenceTooLargeError advises moving rows onto a separate page, never splitting on the same page', () => {
  const err = fenceTooLargeError('people/alice-example', 'default', 25 * 1024 * 1024);
  expect(err.code).toBe('page_body_segmented');
  expect(err.suggestion).not.toMatch(/split the facts fence into fences/i);
  expect(err.suggestion).toMatch(/separate page/i);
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
  });
}
