/**
 * #13031: takes-fence and facts-fence rewriters must fail closed on lossy
 * content instead of silently deleting user text, custom columns, trailing
 * cells, unrecognized quality values, or non-canonical numeric values.
 *
 * Covers:
 *   1. parseTakesFence / renderTakesFence unit checks for all lossy cases +
 *      canonical positive controls (no false refusals, exact key shape).
 *   2. parseFactsFence / factsFenceEditor / strikeFactRowInPage / strikeFenceRow /
 *      restoreHiddenFactRows / mergeSplitFacts non-table line guards.
 *   3. Classic write-through (takes-write.ts) refusal & byte-for-byte file
 *      preservation + actionable refusal hint (not pointing at no-op repair fences).
 *   4. Managed persistence (takes_add, takes_update, takes_resolve, takes_supersede,
 *      takes_remove, remember, dream consolidate) on PGLite AND Postgres
 *      (via test/postgres-unit-arms.txt), with both remote=false and remote=true
 *      privacy non-leak verification.
 *   5. Companion repair/purge callers (lost-fence-rows, accepted-takes,
 *      take-supersession, purge-overlay surgical line removal, withdrawal check).
 *
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { FenceRewriteRefusal } from '../src/core/fence-shared.ts';
import {
  TAKES_FENCE_BEGIN as TB,
  TAKES_FENCE_END as TE,
  parseTakesFence,
  renderTakesFence,
  supersedeRow,
  upsertTakeRow,
} from '../src/core/takes-fence.ts';
import {
  TakesWriteError,
  addTakeToPage,
  resolveTakeOnPage,
  supersedeTakeOnPage,
  takesPreparation,
  updateTakeOnPage,
} from '../src/core/takes-write.ts';
import {
  FACTS_FENCE_BEGIN as FB,
  FACTS_FENCE_END as FE,
  factsFenceEditor,
  factsFenceView,
  parseFactsFence,
  renderFactsTable,
  restoreHiddenFactRows,
  strikeFactRowInPage,
  upsertFactRow,
  type ParsedFact,
} from '../src/core/facts-fence.ts';
import { strikeFenceRow } from '../src/core/facts/forget.ts';
import { dropFactFenceRowsByNumber, dropPurgedFenceRows } from '../src/core/facts/purge-overlay.ts';
import { assertPreparedFactWithdrawals, preserveWithdrawnFenceRows } from '../src/core/facts/withdrawal.ts';
import { overlayWithdrawalBody } from '../src/core/facts/withdrawal-overlay.ts';
import { ambiguousFenceClaims } from '../src/core/facts/withdrawal-discovery.ts';
import { normalizeLoweredClaim } from '../src/core/facts/withdrawal-schema.ts';
import { writeFactsToFence } from '../src/core/facts/fence-write.ts';
import { planAcceptFence } from '../src/core/facts/proposal-supersede.ts';
import { unparsedFenceRefusal } from '../src/core/fence-repair/refusal.ts';
import { mergeHiddenFactRows } from '../src/core/import-hidden-rows.ts';
import { incrementalFactsFenceView, segmentedFactsFenceView } from '../src/core/page-body/segment-facts.ts';
import { materializedPage } from '../src/core/persistence/segmented-apply.ts';
import { withdrawnFact } from '../src/core/facts/withdrawal-overlay.ts';
import { mergePhantomFenceRows, phantomHasResidue, tryRedirectPhantom } from '../src/core/cycle/phantom-redirect.ts';
import { redirectManagedPhantom } from '../src/core/cycle/phantom-redirect-managed.ts';
import { sanitizeRemoteBody } from '../src/core/remote-body.ts';
import { prepareReconcileResult } from '../src/core/persistence/reconcile-prepare.ts';
import { reconcileCanonical } from '../src/core/persistence/reconcile-merge.ts';
import type { ReconcileState } from '../src/core/persistence/reconcile-state.ts';
import { runPhaseConsolidate } from '../src/core/cycle/phases/consolidate.ts';
import { scanLostFenceRows } from '../src/core/repair/lost-fence-rows.ts';
import { scanRemovedTakes } from '../src/core/repair/accepted-takes.ts';
import { takeSupersessionRepair } from '../src/core/repair/take-supersession.ts';
import { resolveRepairScope } from '../src/core/repair/core.ts';
import { mergeSplitFacts } from '../src/core/repair/split-facts.ts';
import { duplicateFactsRepair, findDuplicateFacts } from '../src/core/repair/duplicate-facts.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { emptyFenceBlock } from '../src/core/generations/fence.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { _resetWriteThroughCacheForTest } from '../src/core/write-through.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';

const CANARY = 'SECRETLOSSYCANARY99';
const TH7 = '| # | claim | kind | who | weight | since | source |';
const TS7 = '|---|-------|------|-----|--------|-------|--------|';
const TH13 = '| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by |';
const TS13 = '|---|-------|------|-----|--------|-------|--------|----------|---------|----------|-------|------|----|';
const FH10 = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |';
const FS10 = '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';

const takesFence = (...lines: string[]) => [TB, ...lines, TE].join('\n');
const factsFence = (...lines: string[]) => [FB, ...lines, FE].join('\n');
const pageDoc = (title: string, body: string) => `---\ntype: company\ntitle: ${title}\n---\n\n# ${title}\n\n${body}\n`;

const LOSSY_TAKES_CASES: ReadonlyArray<{ name: string; fence: string; code: string }> = [
  {
    name: 'non-table prose line after header',
    fence: takesFence(TH7, TS7, '| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo |', `> Note: ${CANARY} context`),
    code: 'TAKES_FENCE_NON_TABLE_LINE',
  },
  {
    name: 'non-table prose line before header',
    fence: takesFence(`Context ${CANARY}`, TH7, TS7, '| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo |'),
    code: 'TAKES_FENCE_NON_TABLE_LINE',
  },
  {
    name: 'takes fence containing only prose',
    fence: takesFence(`Opaque ${CANARY} note without pipes`),
    code: 'TAKES_FENCE_NON_TABLE_LINE',
  },
  {
    name: 'extra custom column in header',
    fence: takesFence(
      `| # | claim | kind | who | weight | since | source | ${CANARY}_col |`,
      '|---|-------|------|-----|--------|-------|--------|--------------|',
      `| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo | ${CANARY}_val |`,
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'swapped base 7 header columns',
    fence: takesFence(
      '| # | claim | kind | source | weight | since | who |',
      TS7,
      '| 1 | Acme ships Q3 | bet | memo | 0.7 | 2026-01 | world |',
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'wrong base column name (owner instead of who)',
    fence: takesFence(
      '| # | claim | kind | owner | weight | since | source |',
      TS7,
      '| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo |',
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'unsupported 7th base column name (note instead of source)',
    fence: takesFence(
      '| # | claim | kind | who | weight | since | note |',
      TS7,
      '| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | keep |',
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'short header missing required base column (since)',
    fence: takesFence(
      '| # | claim | kind | who | weight |',
      '|---|-------|------|-----|--------|',
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'duplicate resolution column in header',
    fence: takesFence(
      `${TH7} quality | quality |`,
      '|---|-------|------|-----|--------|-------|--------|---------|---------|',
      '| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo | correct | partial |',
    ),
    code: 'TAKES_HEADER_NON_CANONICAL',
  },
  {
    name: 'extra non-empty trailing cell (unescaped pipe in source)',
    fence: takesFence(
      TH7,
      TS7,
      `| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo | ${CANARY}_extra |`,
    ),
    code: 'TAKES_TABLE_EXTRA_CELLS',
  },
  {
    name: 'unrecognized quality value',
    fence: takesFence(
      TH13,
      TS13,
      `| 1 | Acme ships Q3 | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | ${CANARY}_qual | Series A | 50 | usd | alice-example |`,
    ),
    code: 'TAKES_QUALITY_UNRECOGNIZED',
  },
  {
    name: 'comma-formatted number in value cell',
    fence: takesFence(
      TH13,
      TS13,
      '| 1 | Acme hits ARR target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 report | 1,200 | usd | alice-example |',
    ),
    code: 'TAKES_VALUE_NON_CANONICAL',
  },
  {
    name: 'non-numeric unit text in value cell',
    fence: takesFence(
      TH13,
      TS13,
      `| 1 | Acme hits ARR target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 report | 50 ${CANARY} | usd | alice-example |`,
    ),
    code: 'TAKES_VALUE_NON_CANONICAL',
  },
];

describe('parseTakesFence & renderTakesFence lossy detection', () => {
  for (const c of LOSSY_TAKES_CASES) {
    test(`flags ${c.name} in rewriteWarnings without leaking cell text`, () => {
      const parsed = parseTakesFence(c.fence);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.rewriteWarnings?.length).toBeGreaterThan(0);
      expect(parsed.rewriteWarnings!.some(w => w.includes(c.code))).toBe(true);
      expect(parsed.rewriteWarnings!.join('\n')).not.toContain(CANARY);
    });
  }

  test('parseFloatCell never truncates comma-formatted or suffixed numbers into bogus values', () => {
    const comma = parseTakesFence(takesFence(
      TH13, TS13,
      '| 1 | Revenue target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 | 1,200 | usd | alice-example |',
    ));
    expect(comma.takes).toHaveLength(1);
    expect(comma.takes[0]!.resolvedValue).toBeUndefined();
    expect(comma.rewriteWarnings?.some(w => w.includes('TAKES_VALUE_NON_CANONICAL'))).toBe(true);

    const suffixed = parseTakesFence(takesFence(
      TH13, TS13,
      '| 1 | Revenue target | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 | 50 USD | usd | alice-example |',
    ));
    expect(suffixed.takes[0]!.resolvedValue).toBeUndefined();
    expect(suffixed.rewriteWarnings?.some(w => w.includes('TAKES_VALUE_NON_CANONICAL'))).toBe(true);
  });

  test('renderTakesFence preserves resolution columns even when resolvedQuality is undefined', () => {
    const fence = takesFence(
      TH13, TS13,
      '| 1 | Pending quality grade | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 |  | Q2 memo | 50 | usd | alice-example |',
    );
    const parsed = parseTakesFence(fence);
    expect(parsed.warnings).toEqual([]);
    expect(parsed.rewriteWarnings).toBeUndefined();
    const rendered = renderTakesFence(parsed.takes);
    const roundTripped = parseTakesFence(rendered);
    expect(roundTripped.takes[0]).toMatchObject({
      resolvedAt: '2026-04-30',
      resolvedEvidence: 'Q2 memo',
      resolvedValue: 50,
      resolvedUnit: 'usd',
      resolvedBy: 'alice-example',
    });
    expect(roundTripped.takes[0]!.resolvedQuality).toBeUndefined();
  });

  test('positive controls: canonical 7-col, 13-col, partial resolution headers, blank lines, and escaped pipes have no rewriteWarnings', () => {
    const clean7 = takesFence('', TH7, TS7, '| 1 | Escaped A \\| B | bet | world | 0.7 | 2026-01 | memo \\| note |', '');
    const p7 = parseTakesFence(clean7);
    expect(p7.warnings).toEqual([]);
    expect(p7.rewriteWarnings).toBeUndefined();
    expect(Object.keys(p7).sort()).toEqual(['reservedRowNums', 'takes', 'warnings']);

    const clean13 = takesFence(
      TH13, TS13,
      '| 1 | Clean resolved | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 | 12345.678 | usd | alice-example |',
      '| 2 | Negative delta | bet | world | 0.5 | 2026-01 | memo | 2026-05-01 | partial | Q2 | -3.5 | pct | bob-example |',
      '| 3 | Unresolved | take | brain | 0.6 | 2026-02 | memo |  |  |  |  |  |  |',
    );
    const p13 = parseTakesFence(clean13);
    expect(p13.warnings).toEqual([]);
    expect(p13.rewriteWarnings).toBeUndefined();
    expect(p13.takes[0]!.resolvedValue).toBe(12345.678);
    expect(p13.takes[1]!.resolvedValue).toBe(-3.5);

    const partialResHeader = takesFence(
      `${TH7} resolved | quality |`,
      '|---|-------|------|-----|--------|-------|--------|----------|---------|',
      '| 1 | Partial resolution columns | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct |',
    );
    const pPartial = parseTakesFence(partialResHeader);
    expect(pPartial.warnings).toEqual([]);
    expect(pPartial.rewriteWarnings).toBeUndefined();

    // Optional trailing source omitted (6 base columns, with who or holder synonym) loses no data.
    const sixColWho = takesFence('| # | claim | kind | who | weight | since |', '|---|-------|------|-----|--------|-------|', '| 1 | Six cols | take | world | 0.8 | 2026-01 |');
    const sixColHolder = takesFence('| # | claim | kind | holder | weight | since |', '|---|-------|------|--------|--------|-------|', '| 1 | Six cols | take | world | 0.8 | 2026-01 |');
    expect(parseTakesFence(sixColWho).rewriteWarnings).toBeUndefined();
    expect(parseTakesFence(sixColHolder).rewriteWarnings).toBeUndefined();

    // Empty trailing cell past 7 columns has no lost text (matches factsRowProblem).
    const emptyTrailing = takesFence(TH7, TS7, '| 1 | Trailing blank cell | bet | world | 0.7 | 2026-01 | memo |  |');
    expect(parseTakesFence(emptyTrailing).rewriteWarnings).toBeUndefined();
  });

  test('takes primitives (upsertTakeRow, supersedeRow, replaceFence) refuse every lossy takes fixture', () => {
    for (const c of LOSSY_TAKES_CASES) {
      expect(() => upsertTakeRow(c.fence, {
        claim: 'New take', kind: 'take', holder: 'world', weight: 0.5, active: true,
      })).toThrow(FenceRewriteRefusal);

      const parsed = parseTakesFence(c.fence);
      if (parsed.takes.length > 0) {
        expect(() => supersedeRow(c.fence, 1, {
          claim: 'Replacement take', kind: 'bet', holder: 'world', weight: 0.6,
        }, 2)).toThrow(FenceRewriteRefusal);
      }

      let replaceErr: unknown;
      try {
        takesPreparation.replaceFence(c.fence, parsed.takes);
      } catch (e) {
        replaceErr = e;
      }
      expect(replaceErr).toBeInstanceOf(TakesWriteError);
      const tw = replaceErr as TakesWriteError;
      expect(tw.code).toBe('fence_unparsed');
      expect(tw.message).not.toContain(CANARY);
      // Refusal hint must give manual edit guidance, NOT direct users to run repair fences as the fix.
      expect(tw.hint).toBeDefined();
      expect(tw.hint!).toContain('canonical columns');
      expect(tw.hint!).not.toMatch(/Preview its repair with `gbrain repair fences`/);
    }
  });
});

describe('facts-fence non-table line lossy rewrite guards', () => {
  const cleanFactRow = '| 1 | Alice works at Acme | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |';
  const lossyFactsBody = pageDoc('Alice Example', factsFence(FH10, FS10, cleanFactRow, `> Note: ${CANARY} keep this`));
  const proseOnlyFactsBody = pageDoc('Alice Example', factsFence(`Opaque ${CANARY} notes`));
  const newFact = {
    claim: 'Alice moved to Seattle',
    kind: 'fact' as const,
    confidence: 1,
    visibility: 'world' as const,
    notability: 'medium' as const,
    validFrom: '2026-02-01',
    source: 'manual',
  };

  test('parseFactsFence flags non-table lines in rewriteWarnings (location-only) and omits key on clean fences', () => {
    const clean = parseFactsFence(pageDoc('Alice Example', factsFence('', FH10, FS10, cleanFactRow, '')));
    expect(clean.warnings).toEqual([]);
    expect(clean.rewriteWarnings).toBeUndefined();
    expect(Object.keys(clean).sort()).toEqual(['facts', 'warnings']);

    for (const body of [lossyFactsBody, proseOnlyFactsBody]) {
      const parsed = parseFactsFence(body);
      expect(parsed.warnings).toEqual([]);
      expect(parsed.rewriteWarnings?.some(w => w.includes('FACTS_FENCE_NON_TABLE_LINE'))).toBe(true);
      expect(parsed.rewriteWarnings!.join('\n')).not.toContain(CANARY);
    }
  });

  test('upsertFactRow, factsFenceEditor, strikeFactRowInPage, strikeFenceRow, restoreHiddenFactRows, mergePhantomFenceRows, and mergeSplitFacts all fail closed', () => {
    expect(() => upsertFactRow(lossyFactsBody, newFact)).toThrow(FenceRewriteRefusal);
    expect(() => upsertFactRow(proseOnlyFactsBody, newFact)).toThrow(FenceRewriteRefusal);

    const editor = factsFenceEditor({ compiled_truth: lossyFactsBody, timeline: '' }, 'compiled_truth');
    expect(() => editor.append({ ...newFact, rowNum: 2 })).toThrow(FenceRewriteRefusal);
    expect(() => editor.strike(1, 2)).toThrow(FenceRewriteRefusal);

    expect(() => strikeFactRowInPage({ compiled_truth: lossyFactsBody, timeline: '' }, 1, 2)).toThrow(FenceRewriteRefusal);
    expect(strikeFenceRow(lossyFactsBody, 1, f => withdrawnFact(f, '2026-03-01', 'forgotten'))).toBeNull();

    const phantom = parseFactsFence(factsFence(FH10, FS10, '| 1 | Phantom fact | fact | 1.0 | world | medium | 2026-01-03 |  | chat |  |')).facts;
    expect(() => mergePhantomFenceRows(lossyFactsBody, phantom, 0)).toThrow(FenceRewriteRefusal);

    // restoreHiddenFactRows refuses to merge when either side has non-table lines.
    const existingPrivate = parseFactsFence(factsFence(
      FH10, FS10,
      '| 1 | Public fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
      '| 2 | Hidden fact | fact | 1.0 | private | medium | 2026-01-01 |  | manual |  |',
      `> Keep ${CANARY}`,
    ));
    const incomingWorld = parseFactsFence(factsFence(
      FH10, FS10,
      '| 1 | Public fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
    ));
    expect(restoreHiddenFactRows(incomingWorld, existingPrivate)).toBeNull();

    // mergeSplitFacts returns residual 'unparsed' when either split section has non-table lines.
    const splitRes = mergeSplitFacts({
      id: 1,
      source_id: 'default',
      slug: 'people/alice-example',
      type: 'person',
      title: 'Alice Example',
      compiled_truth: lossyFactsBody,
      timeline: factsFence(FH10, FS10, '| 2 | Timeline fact | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |'),
      frontmatter: {},
    } as never, []);
    expect(splitRes).toEqual({ residual: 'unparsed' });
  });
});

describe('classic write-through takes-write refuses lossy fences and keeps file bytes exact', () => {
  let engine: PGLiteEngine;
  let dir: string;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);

  afterAll(async () => {
    await engine.disconnect();
  });

  test('addTakeToPage, updateTakeOnPage, resolveTakeOnPage, and supersedeTakeOnPage refuse and leave file unchanged', async () => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-lossy-takes-'));
    try {
      _resetWriteThroughCacheForTest();
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [dir]);
      const slug = 'companies/acme-example';
      const filePath = join(dir, `${slug}.md`);
      mkdirSync(dirname(filePath), { recursive: true });

      const lossyFile = pageDoc(
        'Acme Example',
        takesFence(
          `> Hand note ${CANARY}`,
          `| # | claim | kind | who | weight | since | source | note |`,
          '|---|-------|------|-----|--------|-------|--------|------|',
          '| 1 | Acme hits $10M ARR | bet | world | 0.7 | 2026-01 | memo | watch Q3 |',
        ),
      );
      writeFileSync(filePath, lossyFile, 'utf8');
      await engine.putPage(slug, { type: 'company', title: 'Acme Example', compiled_truth: lossyFile, timeline: '', frontmatter: {} });

      const target = { engine, brainDir: dir, slug, sourceId: 'default' };
      await expect(addTakeToPage(target, { claim: 'Second take', kind: 'take', holder: 'world', weight: 0.5 })).rejects.toMatchObject({ code: 'fence_unparsed' });
      expect(readFileSync(filePath, 'utf8')).toBe(lossyFile);

      await expect(updateTakeOnPage(target, 1, { weight: 0.8 })).rejects.toMatchObject({ code: 'fence_unparsed' });
      expect(readFileSync(filePath, 'utf8')).toBe(lossyFile);

      await expect(resolveTakeOnPage(target, 1, { quality: 'correct', evidence: 'confirmed', resolvedBy: 'alice-example' })).rejects.toMatchObject({ code: 'fence_unparsed' });
      expect(readFileSync(filePath, 'utf8')).toBe(lossyFile);

      await expect(supersedeTakeOnPage(target, 1, { claim: 'Revised take' })).rejects.toMatchObject({ code: 'fence_unparsed' });
      expect(readFileSync(filePath, 'utf8')).toBe(lossyFile);

      // Unmanaged writeFactsToFence returns typed fenceRefusal instead of throwing uncaught FenceRewriteRefusal.
      const lossyFactsDoc = pageDoc(
        'Unmanaged Lossy Facts',
        factsFence(
          `> Unmanaged note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Existing unmanaged fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
        ),
      );
      const factsFilePath = join(dir, 'companies/unmanaged-lossy.md');
      writeFileSync(factsFilePath, lossyFactsDoc, 'utf8');
      const writeRes = await writeFactsToFence(
        engine,
        { slug: 'companies/unmanaged-lossy', sourceId: 'default', localPath: dir, resolutionSource: 'exact_page' },
        [{
          fact: 'New extracted fact',
          kind: 'fact',
          confidence: 0.9,
          visibility: 'world',
          notability: 'medium',
          source: 'test',
          embedding: null,
          sessionId: null,
        }],
      );
      expect(writeRes.fenceWriteFailed).toBe(true);
      expect(writeRes.fenceRefusal?.canonicalCode).toBe('invalid_fence');
      expect(writeRes.fenceRefusal?.suggestion).not.toContain(CANARY);
      expect(readFileSync(factsFilePath, 'utf8')).toBe(lossyFactsDoc);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;

  describe(`managed writers, consolidation, purge-overlay, and repairs fail closed (${backend})`, () => {
    const slug = 'companies/acme-example';

    test('managed takes_* ops refuse on lossy fences for both remote=false and remote=true without leaking text or mutating page', () => managedBrain(async ({ engine, ctx }) => {
      const lossyContent = pageDoc(
        'Acme Example',
        takesFence(
          `> Private note ${CANARY}`,
          `| # | claim | kind | who | weight | since | source | ${CANARY}_col |`,
          '|---|-------|------|-----|--------|-------|--------|--------------|',
          `| 1 | Acme hits $10M ARR | bet | world | 0.7 | 2026-01 | memo | ${CANARY}_val |`,
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug, content: lossyContent, request_id: randomUUID() });
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

      const remoteCtx: OperationContext = { ...ctx, remote: true, takesHoldersAllowList: ['world'] };
      for (const callerCtx of [ctx, remoteCtx]) {
        const calls: Array<[string, Record<string, unknown>]> = [
          ['takes_add', { slug, claim: 'New take', kind: 'take', holder: 'world', weight: 0.5, request_id: randomUUID() }],
          ['takes_update', { slug, row_num: 1, weight: 0.8, request_id: randomUUID() }],
          ['takes_resolve', { slug, row_num: 1, quality: 'correct', evidence: 'verified', request_id: randomUUID() }],
          ['takes_supersede', { slug, row_num: 1, claim: 'Revised target', request_id: randomUUID() }],
          ['takes_remove', { slug, row_num: 1, request_id: randomUUID() }],
        ];
        for (const [opName, params] of calls) {
          let err: unknown;
          try {
            await operationsByName[opName]!.handler(callerCtx, params);
          } catch (e) {
            err = e;
          }
          expect(err).toBeDefined();
          const serialized = err instanceof Error ? `${err.message} ${JSON.stringify(err)}` : String(err);
          expect(serialized).not.toContain(CANARY);
        }
      }

      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(after.revision).toBe(before.revision);
      expect(after.page.compiled_truth).toBe(before.page.compiled_truth);
      expect(after.page.compiled_truth).toContain(`> Private note ${CANARY}`);
      expect(after.page.compiled_truth).toContain(`${CANARY}_val`);
    }, { databaseUrl }), 180_000);

    test('managed remember refuses on a facts fence with a non-table line (remote=false & remote=true) without leaking text or mutating page', () => managedBrain(async ({ engine, ctx }) => {
      const lossyFacts = pageDoc(
        'Acme Example',
        `## Facts\n\n${factsFence(
          FH10,
          FS10,
          '| 1 | Acme builds widgets | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          `> Private fact note ${CANARY}`,
        )}`,
      );
      await operationsByName.put_page!.handler(ctx, { slug, content: lossyFacts, request_id: randomUUID() });
      const before = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;

      for (const callerCtx of [ctx, { ...ctx, remote: true } as OperationContext]) {
        let err: unknown;
        try {
          await operationsByName.remember!.handler(callerCtx, {
            fact: 'Acme opened a second office',
            entity: slug,
            provenance: 'synthetic test',
            request_id: randomUUID(),
          });
        } catch (e) {
          err = e;
        }
        expect(err).toBeDefined();
        const opErr = err as { code?: string; message?: string; toJSON?: () => Record<string, unknown> };
        const json = opErr.toJSON ? opErr.toJSON() : {};
        expect(opErr.code).toBe('invalid_params');
        expect(opErr.message).toContain('target_fence_malformed');
        expect(JSON.stringify({ message: opErr.message, json })).not.toContain(CANARY);
      }

      const after = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!;
      expect(after.revision).toBe(before.revision);
      expect(after.page.compiled_truth).toBe(before.page.compiled_truth);
      expect(after.page.compiled_truth).toContain(`> Private fact note ${CANARY}`);
    }, { databaseUrl }), 180_000);

    test('dream consolidate refuses to overwrite a lossy takes fence and still succeeds on a clean canonical takes fence', () => managedBrain(async ({ engine, ctx }) => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: {} });
      try {
        const vec = '[' + [1, ...Array(1535).fill(0)].join(',') + ']';
        const oldAt = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();

        // 1. Lossy page: custom column + note inside takes fence.
        const lossySlug = 'companies/lossy-consolidate-example';
        const lossyDoc = pageDoc(
          'Lossy Consolidate Example',
          takesFence(
            `> Keep note ${CANARY}`,
            '| # | claim | kind | who | weight | since | source | note |',
            '|---|-------|------|-----|--------|-------|--------|------|',
            '| 1 | Existing bet | bet | world | 0.7 | 2026-01 | memo | keep me |',
          ),
        );
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: lossySlug, content: lossyDoc, request_id: randomUUID() } });
        const beforeLossy = (await engine.readPageSnapshot(lossySlug, { sourceId: 'default' }))!;

        // 2. Clean canonical page (positive control).
        const cleanSlug = 'companies/clean-consolidate-example';
        const cleanDoc = pageDoc(
          'Clean Consolidate Example',
          takesFence(TH7, TS7, '| 1 | Existing clean bet | bet | world | 0.7 | 2026-01 | memo |'),
        );
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug: cleanSlug, content: cleanDoc, request_id: randomUUID() } });

        // Seed 3 clustered world facts on each page for consolidation.
        await engine.setConfig('facts.dedup_veto', 'off'); // these claims differ in words, which by default keeps them apart (#13216)
        await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
        try {
          for (const targetSlug of [lossySlug, cleanSlug]) {
            for (const word of ['alpha', 'beta', 'gamma']) {
              await engine.executeRaw(
                `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, valid_from, confidence, embedding, embedded_at, embedding_model, embedded_text_hash)
                 VALUES ('default', $1, $2, 'fact', 'world', 'synthetic', $3::timestamptz, 0.9, $4::vector, $3::timestamptz, 'openai:text-embedding-3-large', md5($2))`,
                [targetSlug, `Widget shipment milestone ${word}`, oldAt, vec],
              );
            }
          }
        } finally {
          await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        }

        await runPhaseConsolidate(engine, {});

        // Lossy page MUST remain byte-for-byte untouched!
        const afterLossy = (await engine.readPageSnapshot(lossySlug, { sourceId: 'default' }))!;
        expect(afterLossy.revision).toBe(beforeLossy.revision);
        expect(afterLossy.page.compiled_truth).toBe(beforeLossy.page.compiled_truth);
        expect(afterLossy.page.compiled_truth).toContain('keep me');
        expect(afterLossy.page.compiled_truth).toContain(`> Keep note ${CANARY}`);

        // Clean page MUST have received its consolidated take (positive control)!
        const afterClean = (await engine.readPageSnapshot(cleanSlug, { sourceId: 'default' }))!;
        const cleanTakes = parseTakesFence(afterClean.page.compiled_truth).takes;
        expect(cleanTakes.length).toBeGreaterThanOrEqual(2);
      } finally {
        resetGateway();
      }
    }, { databaseUrl }), 180_000);

    test('purge-overlay surgically strips purged rows without deleting extra columns, notes, or comma values on surviving rows', () => managedBrain(async ({ engine }) => {
      const lossyTakes = pageDoc(
        'Acme Example',
        takesFence(
          `> Keep note ${CANARY}`,
          `| # | claim | kind | who | weight | since | source | resolved | quality | evidence | value | unit | by | extra |`,
          '|---|-------|------|-----|--------|-------|--------|----------|---------|----------|-------|------|----|-------|',
          '| 1 | Keep this take | bet | world | 0.7 | 2026-01 | memo | 2026-04-30 | correct | Q2 | 1,200 | usd | alice-example | keep-extra |',
          '| 2 | Purge this take | take | world | 0.5 | 2026-01 | memo |  |  |  |  |  |  | purge-extra |',
        ),
      );
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ('default', '*', gbrain_fact_fingerprint($1))`,
          ['Purge this take'],
        );
      }, TEST_WRITE_ATTRIBUTION));

      const scrubbedTakes = await dropPurgedFenceRows(engine, 'default', lossyTakes, slug);
      expect(scrubbedTakes).not.toContain('Purge this take');
      expect(scrubbedTakes).not.toContain('purge-extra');
      expect(scrubbedTakes).toContain(`> Keep note ${CANARY}`);
      expect(scrubbedTakes).toContain('keep-extra');
      expect(scrubbedTakes).toContain('1,200');
      const reparsedTakes = parseTakesFence(scrubbedTakes);
      expect(reparsedTakes.takes.map(t => t.rowNum)).toEqual([1]);
      expect(reparsedTakes.reservedRowNums).toEqual([2]);

      // Facts fence with non-table line: purged fact row removed surgically, note and kept row intact.
      const lossyFacts = pageDoc(
        'Acme Example',
        factsFence(
          `> Fact note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Keep this fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Purge this fact | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |',
        ),
      );
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO fact_purges (source_id, visibility, subject, fact_hash, actor, reason) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1), 'owner', 'test')`,
          ['Purge this fact'],
        );
      }, TEST_WRITE_ATTRIBUTION));

      const scrubbedFacts = await dropPurgedFenceRows(engine, 'default', lossyFacts, slug);
      expect(scrubbedFacts).not.toContain('Purge this fact');
      expect(scrubbedFacts).toContain(`> Fact note ${CANARY}`);
      expect(scrubbedFacts).toContain('Keep this fact');

      const byNum = dropFactFenceRowsByNumber(lossyFacts, row => row.rowNum !== 2);
      expect(byNum).not.toContain('Purge this fact');
      expect(byNum).toContain(`> Fact note ${CANARY}`);
      expect(byNum).toContain('Keep this fact');

        // Withdrawn claim inside a facts fence with a non-table line is surgically struck
      // in place (keeping the note intact) and still rejected by assertPreparedFactWithdrawals.
      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ('default', 'world', '*', gbrain_fact_fingerprint($1))`,
          ['Keep this fact'],
        );
      }, TEST_WRITE_ATTRIBUTION));
      const struck = await preserveWithdrawnFenceRows(engine, 'default', scrubbedFacts, slug);
      expect(struck).toContain(`> Fact note ${CANARY}`);
      expect(struck).toContain('~~Keep this fact~~');
      expect(struck).toContain('forgotten: memory withdrawn');
      const reparsedStruck = parseFactsFence(struck);
      expect(reparsedStruck.warnings).toEqual([]);
      expect(reparsedStruck.facts[0]?.active).toBe(false);
      await expect(assertPreparedFactWithdrawals(engine, 'default', scrubbedFacts, '', slug)).rejects.toMatchObject({
        code: 'revision_conflict',
      });

      // overlayWithdrawalBody surgically drops purged and strikes withdrawn rows on lossy
      // reordered-header facts fences while keeping non-table notes byte-for-byte intact.
      const reorderedLossy = factsFence(
        `> Reordered note ${CANARY}`,
        '| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source | context |',
        '|---|------|-------|------------|------------|------------|------------|-------------|--------|---------|',
        '| 1 | fact | Active keep | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
        '| 2 | fact | Withdraw me | 1.0 | world | medium | 2026-01-02 |  | manual |  |',
        '| 3 | fact | Purge me | 1.0 | world | medium | 2026-01-03 |  | manual |  |',
      );
      const hashOf = (claim: string) => createHash('sha256').update(normalizeLoweredClaim(claim)).digest('hex');
      const overlaid = overlayWithdrawalBody(reorderedLossy, reorderedLossy, [
        { visibility: 'world', fact_hash: hashOf('Withdraw me'), withdrawn_at: '2026-06-01T00:00:00Z', purged: false },
        { visibility: 'world', fact_hash: hashOf('Purge me'), withdrawn_at: '2026-06-01T00:00:00Z', purged: true },
      ]);
      expect(overlaid).toContain(`> Reordered note ${CANARY}`);
      expect(overlaid).toContain('Active keep');
      expect(overlaid).toContain('~~Withdraw me~~');
      expect(overlaid).not.toContain('Purge me');
      const overlaidParsed = parseFactsFence(overlaid);
      expect(overlaidParsed.warnings).toEqual([]);
      expect(overlaidParsed.facts.map(f => ({ n: f.rowNum, active: f.active, claim: f.claim }))).toEqual([
        { n: 1, active: true, claim: 'Active keep' },
        { n: 2, active: false, claim: 'Withdraw me' },
      ]);

      // ambiguousFenceClaims is header-aware on malformed reordered segments too.
      const malformedReordered = [
        FB,
        '| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source |',
        '|---|------|-------|------------|------------|------------|------------|-------------|--------|',
        '| 1 | fact | Hidden claim | 1.0 | private | medium | 2026-01-01 |  | manual |',
        '| bad | broken |',
        FE,
      ].join('\n');
      expect(ambiguousFenceClaims(malformedReordered)).toContainEqual({ claim: 'Hidden claim', visibility: 'private' });

      // Decoy data row after header containing literal "kind" and "claim" must not hijack column indices.
      const malformedWithDecoy = factsFence(
        '| # | visibility | claim | kind | confidence | notability | valid_from | valid_until | source | bogus_col |',
        '|---|------------|-------|------|------------|------------|------------|-------------|--------|-----------|',
        '| 1 | world | kind | claim | 1.0 | medium | 2026-01-01 |  | manual | x |',
        '| 2 | world | Post-decoy withdrawn claim | fact | 1.0 | medium | 2026-01-02 |  | manual | y |',
      );
      expect(ambiguousFenceClaims(malformedWithDecoy)).toContainEqual({
        claim: 'Post-decoy withdrawn claim',
        visibility: 'world',
      });

      // Reordered lossy fence WITHOUT context column: overlayWithdrawalBody appends context so forgotten=true and sanitizeRemoteBody hides it.
      const noCtxClaim = 'Confidential board offer';
      const noCtxHash = createHash('sha256').update(normalizeLoweredClaim(noCtxClaim)).digest('hex');
      const lossyNoContext = factsFence(
        `> Note without context ${CANARY}`,
        '| # | kind | claim | confidence | visibility | notability | valid_from | valid_until | source |',
        '|---|------|-------|------------|------------|------------|------------|-------------|--------|',
        `| 1 | fact | ${noCtxClaim} | 1.0 | world | medium | 2026-01-01 |  | manual |`,
        '| 2 | fact | Public remaining fact | 1.0 | world | medium | 2026-01-02 |  | manual |',
      );
      const overlaidNoCtx = overlayWithdrawalBody(lossyNoContext, lossyNoContext, [
        { visibility: 'world', fact_hash: noCtxHash, withdrawn_at: '2026-04-01T00:00:00Z', purged: false },
      ]);
      expect(overlaidNoCtx).toContain(`> Note without context ${CANARY}`);
      const parsedNoCtx = parseFactsFence(overlaidNoCtx);
      expect(parsedNoCtx.warnings).toEqual([]);
      expect(parsedNoCtx.facts.find((f) => f.rowNum === 1)?.forgotten).toBe(true);
      expect(sanitizeRemoteBody(overlaidNoCtx)).not.toContain(noCtxClaim);
      expect(sanitizeRemoteBody(overlaidNoCtx)).toContain('Public remaining fact');

      // Reordered lossy fence with optional column (claim_metric) BEFORE context where row omits trailing cells.
      const sparseClaim = 'Confidential sparse offer';
      const sparseHash = createHash('sha256').update(normalizeLoweredClaim(sparseClaim)).digest('hex');
      const lossySparseBeforeCtx = factsFence(
        `> Sparse note ${CANARY}`,
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | claim_metric | context |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|--------------|---------|',
        `| 1 | ${sparseClaim} | fact | 1.0 | world | medium | 2026-01-01 |  | manual |`,
        '| 2 | Public sparse remaining | fact | 1.0 | world | medium | 2026-01-02 |  | manual |',
      );
      const overlaidSparse = overlayWithdrawalBody(lossySparseBeforeCtx, lossySparseBeforeCtx, [
        { visibility: 'world', fact_hash: sparseHash, withdrawn_at: '2026-04-01T00:00:00Z', purged: false },
      ]);
      // 6-column takes fence with non-table line: surgical purge widens header to 7 columns so reservation row re-parses without TAKES_TABLE_EXTRA_CELLS.
      const sixColTakesSlug = "companies/six-col-takes-purge-example";
      const sixColTakesDoc = pageDoc(
        "Six Col Takes Purge",
        takesFence(
          `> 6-col note ${CANARY}`,
          "| # | claim | kind | who | weight | since |",
          "|---|-------|------|-----|--------|-------|",
          "| 1 | Purge this 6-col take | bet | world | 0.8 | 2026-01 |",
          "| 2 | Keep this 6-col take | take | world | 0.7 | 2026-02 |",
        ),
      );
      await engine.transaction((tx) => withCoordinatedWrite(tx, ['default'], async () => {
        await tx.executeRaw(
          `INSERT INTO take_purges (source_id, subject, claim_hash) VALUES ('default', '*', gbrain_fact_fingerprint($1))`,
          ['Purge this 6-col take'],
        );
      }, TEST_WRITE_ATTRIBUTION));
      const sixColPurged = await dropPurgedFenceRows(engine, 'default', sixColTakesDoc, sixColTakesSlug);
      expect(sixColPurged).toContain(`> 6-col note ${CANARY}`);
      expect(sixColPurged).not.toContain("Purge this 6-col take");
      expect(sixColPurged).toContain("Keep this 6-col take");
      const sixColReparsed = parseTakesFence(sixColPurged);
      expect(sixColReparsed.rewriteWarnings?.some((w) => w.includes("TAKES_TABLE_EXTRA_CELLS")) ?? false).toBe(false);
      // Removing the non-table line leaves a completely clean, rewritable takes fence.
      const sixColCleaned = parseTakesFence(sixColPurged.replace(`> 6-col note ${CANARY}\n`, ""));
      expect(sixColCleaned.warnings).toEqual([]);
      expect(sixColCleaned.rewriteWarnings).toBeUndefined();

      expect(overlaidSparse).toContain(`> Sparse note ${CANARY}`);
      const parsedSparse = parseFactsFence(overlaidSparse);
      expect(parsedSparse.warnings).toEqual([]);
      expect(parsedSparse.facts.find((f) => f.rowNum === 1)?.forgotten).toBe(true);
      expect(sanitizeRemoteBody(overlaidSparse)).not.toContain(sparseClaim);
      expect(sanitizeRemoteBody(overlaidSparse)).toContain('Public sparse remaining');
    }, { databaseUrl }), 180_000);

    test('companion repairs (lost-fence-rows and accepted-takes) classify lossy fences as fence_unreadable instead of overwriting', () => managedBrain(async ({ engine, ctx }) => {
      // 1. lost-fence-rows: create v1 with take & fact -> drop fences -> recreate with lossy takes & facts fences.
      const v1 = pageDoc(
        'Acme Example',
        `## Facts\n\n${renderFactsTable([{ rowNum: 1, claim: 'Lost fact alpha', kind: 'fact', confidence: 1, visibility: 'world', notability: 'medium', validFrom: '2026-01-01', source: 'manual', active: true }])}\n\n## Takes\n\n${renderTakesFence([{ rowNum: 1, claim: 'Lost take alpha', kind: 'bet', holder: 'world', weight: 0.5, active: true }])}`,
      );
      await operationsByName.put_page!.handler(ctx, { slug, content: v1, request_id: randomUUID() });
      const rev1 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      await operationsByName.put_page!.handler(ctx, { slug, content: pageDoc('Acme Example', 'No fences temporarily.'), expected_revision: rev1, request_id: randomUUID() });
      const rev2 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      const lossyRecreated = pageDoc(
        'Acme Example',
        `## Facts\n\n${factsFence(`> Keep fact note ${CANARY}`, FH10, FS10, '| 2 | Live fact beta | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |')}\n\n## Takes\n\n${takesFence(`> Keep take note ${CANARY}`, '| # | claim | kind | who | weight | since | source | note |', '|---|-------|------|-----|--------|-------|--------|------|', '| 2 | Live take beta | bet | world | 0.6 | 2026-01 | memo | keep |')}`,
      );
      await operationsByName.put_page!.handler(ctx, { slug, content: lossyRecreated, expected_revision: rev2, request_id: randomUUID() });
      const rev3 = (await engine.readPageSnapshot(slug, { sourceId: 'default' }))!.revision;
      await operationsByName.put_page!.handler(ctx, { slug, content: lossyRecreated + '\nExtra line.\n', expected_revision: rev3, request_id: randomUUID() });

      const lostScan = await scanLostFenceRows(engine, ['default'], { source_id: 'default', slug });
      expect(lostScan.pages).toHaveLength(0);
      expect(lostScan.residuals.fence_unreadable).toBeGreaterThanOrEqual(1);

      // 2. accepted-takes: remove a take cleanly (archiving its version & reserving #1), then hand-edit the live fence to carry a lossy custom column + note.
      const accSlug = 'companies/accepted-lossy-example';
      const accV1 = pageDoc('Accepted Lossy Example', takesFence(TH7, TS7, '| 1 | Accepted take one | bet | world | 0.7 | 2026-01 | memo |'));
      await operationsByName.put_page!.handler(ctx, { slug: accSlug, content: accV1, request_id: randomUUID() });
      const nonce = randomUUID();
      const [prop] = await engine.executeRaw<{ id: number }>(
        `INSERT INTO trust_proposals (source_id, action, target_table, target_id, status, proposer, before_state, after_state)
         VALUES ('default', 'forget', 'takes', 1, 'pending', 'trust', '{"change":"deactivated","writer_tier":"agent_written"}'::jsonb, jsonb_build_object('accept_nonce', $1::text))
         RETURNING id::int AS id`,
        [nonce],
      );
      await submitPageMutation(ctx, {
        operation: 'takes_remove',
        params: { slug: accSlug, source_id: 'default', row_num: 1, trust_accept: prop!.id, trust_accept_nonce: nonce, request_id: randomUUID() },
      });
      await engine.executeRaw(`UPDATE trust_proposals SET status = 'accepted' WHERE id = $1`, [prop!.id]);
      const accRev2 = (await engine.readPageSnapshot(accSlug, { sourceId: 'default' }))!.revision;
      const accLossy = pageDoc(
        'Accepted Lossy Example',
        takesFence(
          `> Hand note ${CANARY}`,
          '| # | claim | kind | who | weight | since | source | note |',
          '|---|-------|------|-----|--------|-------|--------|------|',
          '| 1 | ~~(removed)~~ | take | world | 0.0 |  | removed |  |',
          '| 2 | Other take | bet | world | 0.6 | 2026-02 | memo | keep |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: accSlug, content: accLossy, expected_revision: accRev2, request_id: randomUUID() });
      const accScan = await scanRemovedTakes(engine, ['default']);
      expect(accScan.takes.filter(t => t.slug === accSlug)).toHaveLength(0);
      expect(accScan.residuals.fence_unreadable).toBeGreaterThanOrEqual(1);

      // 3. take-supersession: a page with a lossy takes fence is skipped as unparsed instead of overwritten.
      const supSlug = 'companies/supersede-lossy-example';
      const supDoc = pageDoc(
        'Supersede Lossy Example',
        takesFence(
          `> Supersession note ${CANARY}`,
          '| # | claim | kind | who | weight | since | source | note |',
          '|---|-------|------|-----|--------|-------|--------|------|',
          '| 1 | ~~Old claim~~ | bet | world | 0.7 | 2026-01 | memo | keep |',
          '| 2 | New claim | bet | world | 0.6 | 2026-02 | superseded by #2 | keep2 |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: supSlug, content: supDoc, request_id: randomUUID() });
      const scope = await resolveRepairScope(engine, 'default');
      const supPlan = await takeSupersessionRepair.plan(engine, scope, null);
      expect(supPlan.items.filter(i => i.slug === supSlug)).toHaveLength(0);
      expect(supPlan.residuals.unparsed_pages ?? 0).toBeGreaterThanOrEqual(1);

      void emptyFenceBlock;
    }, { databaseUrl }), 180_000);

    test('remote put_page cannot drop private facts via non-table line, live forget works on lossy fences, and unmanaged writeFactsToFence returns typed refusal', () => managedBrain(async ({ engine, ctx }) => {
      const remoteCtx: OperationContext = { ...ctx, remote: true };
      const privSlug = 'companies/private-lossy-example';
      const cleanWithPrivate = pageDoc(
        'Private Lossy Example',
        factsFence(
          FH10,
          FS10,
          '| 1 | Public fact alpha | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Secret private fact | fact | 1.0 | private | high | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: privSlug, content: cleanWithPrivate, request_id: randomUUID() });
      const snap1 = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;

      // Attack 1: remote=true caller adds a non-table line inside the facts fence (omitting private row #2).
      const incomingWithNote = pageDoc(
        'Private Lossy Example',
        factsFence(
          `> Injected note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Public fact alpha | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
        ),
      );
      await expect(mergeHiddenFactRows(engine, privSlug, { compiled_truth: incomingWithNote, timeline: '' }, snap1.page)).rejects.toMatchObject({
        canonicalCode: 'invalid_fence',
      });
      await expect(operationsByName.put_page!.handler(remoteCtx, {
        slug: privSlug,
        content: incomingWithNote,
        expected_revision: snap1.revision,
        request_id: randomUUID(),
      })).rejects.toThrow();

      // Attack 2: stored page already has a non-table line + private row; remote caller sends clean world-only fence.
      const lossyWithPrivate = pageDoc(
        'Private Lossy Example',
        factsFence(
          `> Stored note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Public fact alpha | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Secret private fact | fact | 1.0 | private | high | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: privSlug, content: lossyWithPrivate, expected_revision: snap1.revision, request_id: randomUUID() });
      const snap2 = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;
      const worldOnlyClean = pageDoc(
        'Private Lossy Example',
        factsFence(FH10, FS10, '| 1 | Public fact alpha edited | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'),
      );
      await expect(mergeHiddenFactRows(engine, privSlug, { compiled_truth: worldOnlyClean, timeline: '' }, snap2.page)).rejects.toMatchObject({
        canonicalCode: 'invalid_fence',
      });
      await expect(operationsByName.put_page!.handler(remoteCtx, {
        slug: privSlug,
        content: worldOnlyClean,
        expected_revision: snap2.revision,
        request_id: randomUUID(),
      })).rejects.toThrow();
      // Stored page still retains the private fact row untouched.
      const afterAttempt = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;
      expect(afterAttempt.page.compiled_truth).toContain('Secret private fact');
      expect(afterAttempt.page.compiled_truth).toContain(`> Stored note ${CANARY}`);

      // Live forget on a lossy facts fence succeeds, redacts snapshots/get_page, and preserves the non-table note.
      const [publicFact] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM facts WHERE source_id = 'default' AND source_markdown_slug = $1 AND fact = 'Public fact alpha'`,
        [privSlug],
      );
      expect(publicFact?.id).toBeDefined();
      await operationsByName.forget!.handler(ctx, {
        fact_id: String(publicFact!.id),
        request_id: randomUUID(),
      });
      const afterForget = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;
      expect(afterForget.page.compiled_truth).toContain(`> Stored note ${CANARY}`);
      expect(afterForget.page.compiled_truth).toContain('~~Public fact alpha~~');
      const remoteGet = await operationsByName.get_page!.handler(remoteCtx, { slug: privSlug });
      expect(JSON.stringify(remoteGet)).not.toContain('Secret private fact');
      expect(JSON.stringify(remoteGet)).not.toContain('| Public fact alpha |');



      // Holding page (memory/unattributed with entity column + non-table line) gets lossy manual-edit suggestion.
      const holdingLossy = factsFence(
        `> Holding note ${CANARY}`,
        '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | entity |',
        '|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|--------|',
        '| 1 | Held fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  | people/alice-example |',
      );
      const holdingRefusal = unparsedFenceRefusal({ compiled_truth: holdingLossy, timeline: '' }, 'facts', 'memory/unattributed', 'default');
      expect(holdingRefusal.suggestion).toContain('move notes outside the fence markers');
      expect(holdingRefusal.suggestion).not.toContain(CANARY);

      // Zero-oracle check on remote put_page: lossy incoming fence refuses identically on world-only pages and
      // even when the caller guesses the exact private (rowNum, claim), without disclosing hidden/held rows.
      const worldSlug = 'companies/world-only-oracle-example';
      const worldOnlyPage = pageDoc(
        'World Only Oracle Example',
        factsFence(FH10, FS10, '| 1 | Public fact beta | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'),
      );
      await operationsByName.put_page!.handler(ctx, { slug: worldSlug, content: worldOnlyPage, request_id: randomUUID() });
      const worldSnap = (await engine.readPageSnapshot(worldSlug, { sourceId: 'default' }))!;
      const probeIncomingWorld = pageDoc(
        'World Only Oracle Example',
        factsFence('> Probe note', FH10, FS10, '| 1 | Public fact beta | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'),
      );
      let worldErr: unknown;
      try {
        await mergeHiddenFactRows(engine, worldSlug, { compiled_truth: probeIncomingWorld, timeline: '' }, worldSnap.page);
      } catch (e) { worldErr = e; }
      expect((worldErr as { canonicalCode?: string; suggestion?: string })?.canonicalCode).toBe('invalid_fence');
      expect((worldErr as { suggestion?: string })?.suggestion ?? '').not.toContain('hidden or held');

      const probeGuessPrivate = pageDoc(
        'Private Lossy Example',
        factsFence(
          '> Probe note',
          FH10,
          FS10,
          '| 1 | Public fact alpha | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Secret private fact | fact | 1.0 | private | high | 2026-01-02 |  | manual |  |',
        ),
      );
      let guessErr: unknown;
      try {
        await mergeHiddenFactRows(engine, privSlug, { compiled_truth: probeGuessPrivate, timeline: '' }, snap1.page);
      } catch (e) { guessErr = e; }
      expect((guessErr as { canonicalCode?: string; suggestion?: string })?.canonicalCode).toBe('invalid_fence');
      expect((guessErr as { suggestion?: string })?.suggestion ?? '').not.toContain('hidden or held');

      // planAcceptFence throws FenceRewriteRefusal with non-empty warnings on lossy fences and broken headers.
      let acceptLossyErr: unknown;
      try {
        planAcceptFence(
          lossyWithPrivate,
          { id: 1, source_id: 'default', entity_slug: privSlug, fact: 'Public fact alpha', visibility: 'world', valid_from: null, valid_until: null, expired_at: null, superseded_by: null, row_num: 1, source_markdown_slug: privSlug },
          { id: 2, source_id: 'default', entity_slug: privSlug, fact: 'Newer fact', visibility: 'world', valid_from: null, valid_until: null, expired_at: null, superseded_by: null, row_num: null, source_markdown_slug: null },
          '2026-06-01',
        );
      } catch (e) { acceptLossyErr = e; }
      expect(acceptLossyErr).toBeInstanceOf(FenceRewriteRefusal);
      expect((acceptLossyErr as FenceRewriteRefusal).warnings.length).toBeGreaterThan(0);

      const brokenHeaderBody = pageDoc(
        'Broken Header Example',
        factsFence(
          '| # | claim | kind | bogus_col |',
          '|---|-------|------|-----------|',
          '| 1 | Public fact alpha | fact | x |',
        ),
      );
      let brokenHeaderErr: unknown;
      try {
        planAcceptFence(
          brokenHeaderBody,
          { id: 1, source_id: 'default', entity_slug: privSlug, fact: 'Public fact alpha', visibility: 'world', valid_from: null, valid_until: null, expired_at: null, superseded_by: null, row_num: 1, source_markdown_slug: privSlug },
          { id: 2, source_id: 'default', entity_slug: privSlug, fact: 'Newer fact', visibility: 'world', valid_from: null, valid_until: null, expired_at: null, superseded_by: null, row_num: null, source_markdown_slug: null },
          '2026-06-01',
        );
      } catch (e) { brokenHeaderErr = e; }
      expect(brokenHeaderErr).toBeInstanceOf(FenceRewriteRefusal);
      expect((brokenHeaderErr as FenceRewriteRefusal).warnings.length).toBeGreaterThan(0);

      // Drift recovery via prepareReconcileResult: lossy stored DB copy must not deadlock world-only or clean-file recovery.
      const driftWorldSlug = 'companies/drift-lossy-world-example';
      const lossyWorldStored = pageDoc(
        'Drift Lossy World',
        factsFence(`> Stored drift note ${CANARY}`, FH10, FS10, '| 1 | World drift fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'),
      );
      await operationsByName.put_page!.handler(ctx, { slug: driftWorldSlug, content: lossyWorldStored, request_id: randomUUID() });
      const driftWorldSnap = (await engine.readPageSnapshot(driftWorldSlug, { sourceId: 'default' }))!;
      const cleanedWorldFile = reconcileCanonical(
        { ...driftWorldSnap.page, compiled_truth: `# Drift Lossy World\n\n${factsFence(FH10, FS10, '| 1 | World drift fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}` },
        driftWorldSnap.tags,
      );
      const driftWorldState = {
        path: `${driftWorldSlug}.md`,
        snapshot: driftWorldSnap,
        file: cleanedWorldFile,
        originSourcePath: null,
        pins: { source_id: 'default', slug: driftWorldSlug, assessment_at: new Date().toISOString() },
      } as unknown as ReconcileState;
      const worldTakeFile = await prepareReconcileResult(engine, driftWorldState, [{ path: '/compiled_truth', action: 'take_file' }]);
      expect(worldTakeFile.ready).toBeDefined();
      const worldTakeDb = await prepareReconcileResult(engine, driftWorldState, [{ path: '/compiled_truth', action: 'take_database' }]);
      expect(worldTakeDb.ready).toBeDefined();

      // Private-row page with lossy stored DB copy: clean file recovery restores private row, while lossy file omitting private row refuses.
      const lossyPrivSnap = (await engine.readPageSnapshot(privSlug, { sourceId: 'default' }))!;
      const cleanedPrivFile = reconcileCanonical(
        { ...lossyPrivSnap.page, compiled_truth: `# Private Lossy Example\n\n${factsFence(FH10, FS10, '| 1 | Public fact alpha edited | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}` },
        lossyPrivSnap.tags,
      );
      const cleanedPrivState = {
        path: `${privSlug}.md`,
        snapshot: lossyPrivSnap,
        file: cleanedPrivFile,
        originSourcePath: null,
        pins: { source_id: 'default', slug: privSlug, assessment_at: new Date().toISOString() },
      } as unknown as ReconcileState;
      const privRecovered = await prepareReconcileResult(engine, cleanedPrivState, [{ path: '/compiled_truth', action: 'take_file' }]);
      expect(privRecovered.ready).toBeDefined();
      expect(privRecovered.ready!.parsedPage.compiled_truth).toContain('Secret private fact');

      const lossyFileOmittingPriv = reconcileCanonical(
        { ...lossyPrivSnap.page, compiled_truth: `# Private Lossy Example\n\n${factsFence('> File note', FH10, FS10, '| 1 | Public fact alpha edited | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}` },
        lossyPrivSnap.tags,
      );
      const lossyFileState = {
        path: `${privSlug}.md`,
        snapshot: lossyPrivSnap,
        file: lossyFileOmittingPriv,
        originSourcePath: null,
        pins: { source_id: 'default', slug: privSlug, assessment_at: new Date().toISOString() },
      } as unknown as ReconcileState;
      await expect(prepareReconcileResult(engine, lossyFileState, [{ path: '/compiled_truth', action: 'take_file' }])).rejects.toMatchObject({
        code: 'invalid_params',
      });

      // Managed and tryRedirectPhantom hold redirect as drift when canonical or phantom facts fence has a non-table line.
      const cleanCanonBody = `# Phantom Target\n\n${factsFence(FH10, FS10, '| 1 | Canonical fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}`;
      const lossyCanonBody = `# Phantom Target\n\n${factsFence(`> Canon note ${CANARY}`, FH10, FS10, '| 1 | Canonical fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}`;
      const cleanPhantomBody = factsFence(FH10, FS10, '| 1 | Phantom fact | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |');
      const lossyPhantomBody = factsFence(`> Phantom note ${CANARY}`, FH10, FS10, '| 1 | Phantom fact | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |');
      for (const [pSlug, cBody, pBody] of [
        ['lossycanon', lossyCanonBody, cleanPhantomBody],
        ['lossyphantom', cleanCanonBody, lossyPhantomBody],
      ] as const) {
        const cSlug = `people/${pSlug}-example`;
        await operationsByName.put_page!.handler(ctx, { slug: cSlug, content: `---\ntitle: ${pSlug}\ntype: person\n---\n\n${cBody}`, request_id: randomUUID() });
        await engine.transaction((tx) => withCoordinatedWrite(tx, ['default'], () => tx.putPage(pSlug, {
          type: 'person', title: pSlug, compiled_truth: pBody, timeline: '', frontmatter: {},
        }), TEST_WRITE_ATTRIBUTION));
        const phantomRow = (await engine.getPage(pSlug, { sourceId: 'default' }))!;
        expect(await phantomHasResidue(engine, phantomRow)).toBe(false);
        expect(await redirectManagedPhantom(engine, phantomRow, cSlug, 'default')).toEqual({ outcome: 'drift', canonical: cSlug });
        expect((await tryRedirectPhantom(engine, phantomRow, 'default', '', false)).outcome).toBe('drift');
        expect((await engine.getPage(cSlug, { sourceId: 'default' }))!.compiled_truth).toContain(cBody.trim());
        expect((await engine.getPage(pSlug, { sourceId: 'default' }))!.compiled_truth).toBe(pBody);
      }

      // Remote takes_add and edit_page on unrelated prose succeed on a page with a lossy facts fence and preserve the note verbatim.
      const mixedSlug = 'companies/mixed-lossy-facts-clean-takes-example';
      const mixedDoc = pageDoc(
        'Mixed Lossy Facts Clean Takes',
        `Opening paragraph before edit.\n\n${factsFence(
          `> Keep facts note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | World mixed fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Private mixed fact | fact | 1.0 | private | high | 2026-01-02 |  | manual |  |',
        )}\n\n${takesFence(TH7, TS7, '| 1 | Clean existing bet | bet | world | 0.7 | 2026-01 | memo |')}`,
      );
      await operationsByName.put_page!.handler(ctx, { slug: mixedSlug, content: mixedDoc, request_id: randomUUID() });
      const mixedSnap1 = (await engine.readPageSnapshot(mixedSlug, { sourceId: 'default' }))!;
      await operationsByName.takes_add!.handler(remoteCtx, {
        slug: mixedSlug,
        claim: 'Added remote bet',
        kind: 'bet',
        holder: 'world',
        weight: 0.8,
        source: 'memo',
        request_id: randomUUID(),
      });
      const mixedAfterTake = (await engine.readPageSnapshot(mixedSlug, { sourceId: 'default' }))!;
      expect(mixedAfterTake.page.compiled_truth).toContain(`> Keep facts note ${CANARY}`);
      expect(mixedAfterTake.page.compiled_truth).toContain('Private mixed fact');
      expect(mixedAfterTake.page.compiled_truth).toContain('Added remote bet');

      await operationsByName.edit_page!.handler(remoteCtx, {
        slug: mixedSlug,
        expected_revision: mixedAfterTake.revision,
        edits: [{ old_text: 'Opening paragraph before edit.', new_text: 'Opening paragraph after remote edit.' }],
        request_id: randomUUID(),
      });
      const mixedAfterEdit = (await engine.readPageSnapshot(mixedSlug, { sourceId: 'default' }))!;
      expect(mixedAfterEdit.page.compiled_truth).toContain('Opening paragraph after remote edit.');
      expect(mixedAfterEdit.page.compiled_truth).toContain(`> Keep facts note ${CANARY}`);
      expect(mixedAfterEdit.page.compiled_truth).toContain('Private mixed fact');

      // Hosted brain owner (ownerRemoteWriter=true) can repair their own lossy facts fence via clean put_page and restore private rows;
      // deleted tombstones with old lossy fences also do not block recreation.
      const ownerCleanBody = `# Mixed Lossy Facts Clean Takes\n\n${factsFence(FH10, FS10, '| 1 | World mixed fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}`;
      const ownerParsed = { compiled_truth: ownerCleanBody, timeline: "" };
      await mergeHiddenFactRows(engine, mixedSlug, ownerParsed, mixedSnap1.page, false, true);
      expect(ownerParsed.compiled_truth).toContain('Private mixed fact');
      expect(ownerParsed.compiled_truth).not.toContain(`> Keep facts note ${CANARY}`);

      const ownerProseEdit = { compiled_truth: mixedSnap1.page.compiled_truth.replace("Opening paragraph before edit.", "Owner prose update."), timeline: "" };
      await mergeHiddenFactRows(engine, mixedSlug, ownerProseEdit, mixedSnap1.page, false, true);
      expect(ownerProseEdit.compiled_truth).toContain(`> Keep facts note ${CANARY}`);
      expect(ownerProseEdit.compiled_truth).toContain('Owner prose update.');

      // Owner sending a lossy incoming fence that omits a stored private row must still refuse.
      const ownerLossyDropPrivate = {
        compiled_truth: `# Mixed Lossy Facts Clean Takes\n\n${factsFence(`> Keep facts note ${CANARY}`, FH10, FS10, '| 1 | World mixed fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}`,
        timeline: '',
      };
      await expect(mergeHiddenFactRows(engine, mixedSlug, ownerLossyDropPrivate, mixedSnap1.page, false, true)).rejects.toMatchObject({
        canonicalCode: 'invalid_fence',
      });

      // Remote non-owner revert_version to a version before private facts were added must still preserve current private facts.
      const revSlug = 'companies/revert-preserves-private-example';
      const revV1 = pageDoc(
        'Revert Preserves Private',
        factsFence(FH10, FS10, '| 1 | Initial world fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |'),
      );
      await operationsByName.put_page!.handler(ctx, { slug: revSlug, content: revV1, request_id: randomUUID() });
      const revV1Snap = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      const revV2 = pageDoc(
        'Revert Preserves Private',
        factsFence(
          FH10,
          FS10,
          '| 1 | Updated world fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Post-v1 private fact | fact | 1.0 | private | high | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: revSlug, content: revV2, expected_revision: revV1Snap.revision, request_id: randomUUID() });
      const [v1Row] = await engine.executeRaw<{ id: number | string }>(
        `SELECT pv.id FROM page_versions pv JOIN pages p ON p.id = pv.page_id WHERE p.source_id = 'default' AND p.slug = $1 ORDER BY pv.id ASC LIMIT 1`,
        [revSlug],
      );
      expect(v1Row?.id).toBeDefined();
      const revV2Snap = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      await operationsByName.revert_version!.handler(remoteCtx, {
        slug: revSlug,
        version_id: Number(v1Row!.id),
        expected_revision: revV2Snap.revision,
        request_id: randomUUID(),
      });
      const afterRevert = (await engine.readPageSnapshot(revSlug, { sourceId: 'default' }))!;
      expect(afterRevert.page.compiled_truth).toContain('Post-v1 private fact');

      // Owner-bound local_stdio (owner: true, ownerReads: false) get_page -> put_page must refuse target_fence_malformed instead of dropping lossy notes.
      await expect(withCallerAccess({ owner: true }, () => operationsByName.put_page!.handler(remoteCtx, {
        slug: mixedSlug,
        content: pageDoc('Mixed Lossy Facts Clean Takes', factsFence(FH10, FS10, '| 1 | World mixed fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')),
        expected_revision: mixedAfterEdit.revision,
        request_id: randomUUID(),
      }))).rejects.toThrow();
      expect((await engine.readPageSnapshot(mixedSlug, { sourceId: 'default' }))!.page.compiled_truth).toContain(`> Keep facts note ${CANARY}`);

      const deletedExisting = { ...mixedSnap1.page, deleted_at: new Date() };
      const recreateParsed = { compiled_truth: ownerCleanBody, timeline: "" };
      await mergeHiddenFactRows(engine, mixedSlug, recreateParsed, deletedExisting, true, false);
      expect(recreateParsed.compiled_truth).toContain('World mixed fact');

      // duplicate-facts repair classifies duplicate fenced rows on a lossy facts fence as fence_unreadable instead of crashing.
      const dupLossySlug = 'companies/dup-lossy-facts-example';
      const dupLossyDoc = pageDoc(
        'Dup Lossy Facts',
        factsFence(
          `> Dup note ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Duplicate lossy claim | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Duplicate lossy claim | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: dupLossySlug, content: dupLossyDoc, request_id: randomUUID() });
      const dupGroups = await findDuplicateFacts(engine, ['default']);
      const dupGroup = dupGroups.find((g) => g.claim === 'Duplicate lossy claim');
      expect(dupGroup).toBeDefined();
      expect(dupGroup!.retire).toEqual([]);
      expect(dupGroup!.fence_unreadable.length).toBe(1);

      // duplicateFactsRepair.apply returns outcome 'fence_unreadable' cleanly when a page's facts fence becomes lossy after preview.
      const dupApplySlug = 'companies/dup-apply-lossy-example';
      const dupCleanDoc = pageDoc(
        'Dup Apply Lossy',
        factsFence(
          FH10,
          FS10,
          '| 1 | Duplicate apply claim | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Duplicate apply claim | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: dupApplySlug, content: dupCleanDoc, request_id: randomUUID() });
      const dupScope = await resolveRepairScope(engine, 'default');
      const dupPlan = await duplicateFactsRepair.plan(engine, dupScope, null, { apply: false });
      const dupItem = dupPlan.items.find((it) => it.slug === dupApplySlug);
      expect(dupItem).toBeDefined();
      const dupCleanSnap = (await engine.readPageSnapshot(dupApplySlug, { sourceId: 'default' }))!;
      const dupNowLossyDoc = pageDoc(
        'Dup Apply Lossy',
        factsFence(
          `> Became lossy ${CANARY}`,
          FH10,
          FS10,
          '| 1 | Duplicate apply claim | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |',
          '| 2 | Duplicate apply claim | fact | 1.0 | world | medium | 2026-01-02 |  | manual |  |',
        ),
      );
      await operationsByName.put_page!.handler(ctx, { slug: dupApplySlug, content: dupNowLossyDoc, expected_revision: dupCleanSnap.revision, request_id: randomUUID() });
      const dupOutcome = await duplicateFactsRepair.apply({ engine, config: ctx.config, remote: false, apply: true, logger: { log() {}, warn() {}, error() {} } } as never, dupItem!);
      expect(dupOutcome).toMatchObject({ outcome: 'fence_unreadable', applied: false });
      expect((await engine.readPageSnapshot(dupApplySlug, { sourceId: 'default' }))!.page.compiled_truth).toContain(`> Became lossy ${CANARY}`);

      // Segmented pages keep full unreadable:{body,timeline} parity between segmentedFactsFenceView, incrementalFactsFenceView, and factsFenceView.
      await engine.setConfig('pages.segmented_storage', 'on');
      const pad = '## Section\n\n' + 'Segmented filler line for parity coverage.\n'.repeat(16_000);
      const segCleanSlug = 'companies/seg-clean-facts-parity-example';
      const segLossySlug = 'companies/seg-lossy-facts-parity-example';
      const segCleanDoc = pageDoc(
        'Seg Clean Parity',
        `${pad}\n${factsFence(FH10, FS10, '| 1 | Clean segmented fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}\n${pad}`,
      );
      const segLossyDoc = pageDoc(
        'Seg Lossy Parity',
        `${pad}\n${factsFence(`> Segmented note ${CANARY}`, FH10, FS10, '| 1 | Lossy segmented fact | fact | 1.0 | world | medium | 2026-01-01 |  | manual |  |')}\n${pad}`,
      );
      await operationsByName.put_page!.handler(ctx, { slug: segCleanSlug, content: segCleanDoc, request_id: randomUUID() });
      await operationsByName.put_page!.handler(ctx, { slug: segLossySlug, content: segLossyDoc, request_id: randomUUID() });
      for (const [segSlug, expectedBodyUnreadable] of [[segCleanSlug, false], [segLossySlug, true]] as const) {
        const segPage = (await engine.getPage(segSlug, { sourceId: 'default' }))!;
        expect((segPage as { body_storage?: string }).body_storage).toBe('segmented');
        const expectedView = factsFenceView(await materializedPage(engine, segPage));
        expect(expectedView.unreadable).toEqual({ body: expectedBodyUnreadable, timeline: false });
        expect(await segmentedFactsFenceView(engine, segPage)).toEqual(expectedView);
        expect(await incrementalFactsFenceView(engine, segPage)).toEqual(expectedView);
      }
    }, { databaseUrl }), 180_000);
  });
}
