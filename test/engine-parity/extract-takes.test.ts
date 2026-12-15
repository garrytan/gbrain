/**
 * BrainEngine parity — the whole takes re-extract write (cycle/extract-takes.ts), start to end.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: `extractTakesFromDb` and `extractTakesFromFs` read a page's takes fence, prune the stored takes that left
 *    it, keep (and contest) the ones more trusted than the page's restatement, and upsert the rest, with the same result,
 *    the same stored takes and the same owner proposals on every engine arm (PGLite always; Postgres with DATABASE_URL;
 *    the Rust arm through test/engine-parity/harness.ts).
 *  - Regression: an engine that answers one of the reconcile reads differently deletes a take the fence still states,
 *    overwrites an operator-curated take with a page restatement, or upserts into a quarantined page; the Rust engine has
 *    no SQL, so every read and write on the path has to be a typed member.
 *  - Why existing coverage misses it: the reads ran through `executeRaw` inside cycle/extract-takes.ts and
 *    trust/fence-guard.ts, which the parity cases cannot call (D18); test/extract-takes*.test.ts run PGLite only.
 *  - Rust: neither case is compared; both stop on a typed refusal, each pinned to its member and capability (`rustStop`):
 *    `extractTakesFromDb` on `insertTrustProposal` (`pages`): the reconcile reads, the prune and the upsert run on typed
 *    members, and the case stops where trust/fence-guard.ts `contestHeldRows` files the owner proposal for the held
 *    operator-curated rows. `extractTakesFromFs` stops on the `executeRaw` (`raw_sql`) of cycle/extract-takes.ts that
 *    part 7's caller conversion owns. The take-fence generation
 *    (generations/publish.ts `publishFenceGeneration`) and the taint edges (trust/taint.ts `recordTaintEdges`) are served by
 *    the store but are not reached on Rust until those stops are served.
 *    Each stop is also pinned to its stage and to what it leaves: the members the extract called up to the refusal are exactly
 *    the ones listed (so a refusal earlier in the scenario cannot stand in for it, and no write member is reached first), and
 *    the takes, take-fence generation and holds after it equal the state before the refusing extract (it writes nothing, as
 *    on PGLite). The Rust engine holds `listTrustProposals`, so the owner proposals are compared on the other arms only.
 *    Neither case can be compared until the two refusing members are served: `insertTrustProposal` (pages) and the
 *    quarantine check's `executeRaw` in cycle/extract-takes.ts.
 *  - Seam: `withWriteTrustSettings` stamps the operator-curated take (the transaction-local `gbrain.write_trust_tier`
 *    every arm sets with `applyTransactionSettings`). The FS path reads a markdown checkout in a temp directory.
 */
import { describe, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { extractTakesFromDb, extractTakesFromFs } from '../../src/core/cycle/extract-takes.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../../src/core/takes-fence.ts';
import { fenceOwnerKey, listFenceHolds, TAKE_FENCE_KIND } from '../../src/core/generations/fence.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

/** `member/capability` of a typed refusal, read off its `detail` (`member=<m> capability=<c> outcome=...`). */
function refusalLabel(error: unknown): string {
  const match = /member=(.+?) capability=(\w+) outcome=/.exec((error as { detail?: string } | null)?.detail ?? '');
  return match ? `${match[1]}/${match[2]}` : `unlabelled: ${(error as Error | null)?.message}`;
}

/** What a stop leaves behind: the active takes, the owner's open take proposals, and the take fence's live generation and holds. */
interface WrittenState {
  takes: Array<{ slug: string; takes: unknown[] }>;
  proposals: unknown[] | null;
  generations: Array<{ slug: string; live: boolean }>;
  holds: unknown[];
  holdRows: unknown[];
}

/** The state of a case before its extract runs, and what a stop must leave: nothing written for any of the pages. */
const nothingWritten = (backend: string, slugs: string[]): WrittenState => ({
  takes: slugs.map(slug => ({ slug, takes: [] })), proposals: backend === 'rust' ? null : [], generations: slugs.map(slug => ({ slug, live: false })), holds: [], holdRows: [],
});

/**
 * The take, proposal, generation and hold state of `pages`; ids and times never compare across arms. The Rust engine holds
 * `listTrustProposals` (it needs the `pages` capability), so its arm cannot read the proposals: the take, generation and hold
 * reads are the ones that run after the stop there, and `proposals` is `null` on that arm.
 */
async function writtenState(engine: BrainEngine, backend: string, pages: Array<{ slug: string; id: number }>): Promise<WrittenState> {
  return {
    takes: await Promise.all(pages.map(async p => ({ slug: p.slug, takes: ((await engine.listActiveTakesForPages([p.id])).get(p.id) ?? []).map(t => [t.row_num, t.claim, t.kind, t.holder, Number(t.weight), t.since_date, t.source]) }))),
    proposals: backend === 'rust' ? null : await takeProposals(engine, new Map()),
    generations: await Promise.all(pages.map(async p => ({ slug: p.slug,
      live: (await engine.readLiveGenerationRow({ kind: TAKE_FENCE_KIND, sourceId: 'default', ownerKey: fenceOwnerKey(p.slug) })) != null }))),
    holds: await listFenceHolds(engine, ['default']),
    // The typed held-row read itself, on every arm (listFenceHolds sends master's SQL on PGLite and Postgres).
    holdRows: await engine.listFenceHoldRows(['default'], [TAKE_FENCE_KIND]),
  };
}

/** The engine member a call reached (a call that repeats the previous one counts once, so the directory's file order does not matter); `executeRaw` carries the statement it ran, which names the stage. */
function callLabel(prop: string, args: unknown[]): string {
  return prop === 'executeRaw' ? `executeRaw ${String(args[0]).replace(/\s+/g, ' ').slice(0, 60)}` : prop;
}

/**
 * Rust arm only: both cases here end on a typed refusal (none is compared). The case's setup runs first, then `run` (the
 * extract under test) on an engine that records each member it calls. The stop is pinned to the stage:
 *  - the refusal is `expected.refusal` (member/capability), so another member refusing, a different failure, or a return fails here;
 *  - the members `run` called before and including it are exactly `expected.calls`, so a refusal at an earlier stage of the
 *    scenario cannot stand in for this one, and no write member is reached first;
 *  - the state after the refusal equals `before`, the state the PGLite arm holds at the same point (nothing written by the
 *    refusing extract). `before` is either a value or a function read at the stop, for a stop that comes after the scenario
 *    has already written (the case records the state just before the refusing extract).
 * The refusal is rethrown for the harness to count. The other arms run `run` as written.
 */
async function rustStop<T>(engine: BrainEngine, backend: string, expected: { refusal: string; calls: string[] },
  state: () => Promise<WrittenState>, before: WrittenState | (() => WrittenState), run: (engine: BrainEngine) => Promise<T>): Promise<T> {
  if (backend !== 'rust') return run(engine);
  const calls: string[] = [];
  const watch = (e: BrainEngine): BrainEngine => new Proxy(e, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(watch(tx)), ...args.slice(1)];
        }
        const label = callLabel(prop, args);
        if (calls[calls.length - 1] !== label) calls.push(label);
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
  let observed: string;
  let thrown: unknown = undefined;
  try {
    await run(watch(engine));
    observed = 'returned';
  } catch (error) {
    thrown = error;
    observed = (error as { code?: unknown } | null)?.code === 'engine_capability_missing' ? `refused ${refusalLabel(error)}`
      : `failed ${(error as { code?: string } | null)?.code ?? (error as Error | null)?.name}: ${(error as Error | null)?.message}`;
  }
  expect({ stop: observed, calls }).toEqual({ stop: `refused ${expected.refusal}`, calls: expected.calls });
  expect(await state()).toEqual(typeof before === 'function' ? before() : before);
  throw thrown;
}

const SLUG = 'people/takes-example';
// The members each case calls up to its stop (see `rustStop`).
// extractTakesFromDb: the first extract runs whole on typed members (page refs, managed-mode rows, covered sources, the page,
// the prune, the take-fence generation, the guarded upsert and its derivation edges); the case then curates rows 5 and 6 and
// restates the page; the second extract reaches the held-row guard and stops where it files the owner proposal for the held
// operator-curated rows (`insertTrustProposal`, the refusal). Its transaction then rolls back.
// extractTakesFromFs: the config read, the stored-page lookup and the quarantine check (`executeRaw`), where that statement is
// the refusal. Nothing that writes is reached first.
const CALLS_DB = [
  'listAllPageRefs', 'readManagedModeRows', 'listCoveredSources', 'getPage', 'readPersistenceBrainId',
  'transaction', 'readTransactionSettings', 'applyTransactionSettings', 'listTakeIdsLeavingFence', 'readTakePreimages',
  'lockGenerationKey', 'readLiveGenerationRow', 'activateGenerationRows', 'readPageTierRows', 'getAllConfig',
  'readTransactionSettings', 'applyTransactionSettings', 'listGuardedTakeRows', 'addTakesBatch',
  'findTakeId', 'recordDerivationEdges', 'findTakeId', 'recordDerivationEdges', 'findTakeId', 'recordDerivationEdges',
  'applyTransactionSettings',
  // the case: the first extract's check, the operator-curated rows 5 and 6, the take ids, the restated page
  'listActiveTakesForPages', 'readRowTrustRows', 'transaction', 'applyTransactionSettings', 'addTakesBatch', 'listActiveTakesForPages', 'putPage',
  // the second extract, up to the refusal
  'listAllPageRefs', 'readManagedModeRows', 'listCoveredSources', 'getPage', 'readPersistenceBrainId',
  'transaction', 'readTransactionSettings', 'applyTransactionSettings', 'listTakeIdsLeavingFence', 'readPageTierRef', 'listHeldRows',
  'insertTrustProposal', 'applyTransactionSettings',
];
const CALLS_FS = ['getConfig', 'readLivePageIdBySlug', 'executeRaw SELECT 1 FROM pages WHERE id=$1 AND frontmatter ? $2'];
const HEADER = '| # | claim | kind | who | weight | since | source |\n|---|-------|------|-----|--------|-------|--------|';
const fence = (rows: string[]) => `# Takes Example\n\nSome prose.\n\n## Takes\n\n${TAKES_FENCE_BEGIN}\n${HEADER}\n${rows.join('\n')}\n${TAKES_FENCE_END}\n`;

const FIRST = fence([
  '| 1 | CEO of Acme Example | fact | world | 1.0 | 2017-01 | public filing |',
  '| 2 | Strong technical founder | take | garry | 0.85 | 2026-04-29 | OH 2026-04-29 |',
  '| 3 | Will reach $50B | bet | garry | 0.7 | 2026-04-29 | OH 2026-04-29 |',
]);
// Row 1 unchanged, row 2 restated with a new claim, row 3 gone, row 4 new; row 5 (operator curated) restated with a new
// claim and row 6 (operator curated) gone, both held.
const SECOND = fence([
  '| 1 | CEO of Acme Example | fact | world | 1.0 | 2017-01 | public filing |',
  '| 2 | Strong product founder | take | garry | 0.8 | 2026-05-01 | OH 2026-05-01 |',
  '| 4 | Will raise a Series A | bet | garry | 0.6 | 2026-05-01 | OH 2026-05-01 |',
  '| 5 | Will hire a CFO next year | bet | garry | 0.4 | 2026-05-01 | OH 2026-05-01 |',
]);

/** Fixture: run `fn` with the write trust settings `names` set to `values` for one transaction. */
async function withWriteTrustSettings<T>(engine: BrainEngine, names: string[], values: string[], fn: (tx: BrainEngine) => Promise<T>): Promise<T> {
  return engine.transaction(async (tx) => {
    await tx.applyTransactionSettings(names, values);
    return fn(tx);
  });
}

/** The page's active takes and their stored tier, by row number; ids never compare across arms. */
async function storedTakes(engine: BrainEngine, pageId: number) {
  const takes = (await engine.listActiveTakesForPages([pageId])).get(pageId) ?? [];
  const tiers = new Map((await engine.readRowTrustRows({ table: 'takes', ids: takes.map(t => Number(t.id)) })).map(r => [Number(r.id), r.trust_tier]));
  return takes.map(t => ({ row_num: t.row_num, claim: t.claim, kind: t.kind, holder: t.holder, weight: Number(Number(t.weight).toFixed(4)),
    since_date: t.since_date, source: t.source, tier: tiers.get(Number(t.id)) ?? null })).sort((a, b) => a.row_num - b.row_num);
}

/** The owner's open proposals on takes, with the claim of the take each targets in place of its id. */
async function takeProposals(engine: BrainEngine, claimOf: Map<number, string>) {
  return (await engine.listTrustProposals({ status: 'pending' })).filter(p => p.target_table === 'takes')
    .map(p => ({ action: p.action, target: claimOf.get(Number(p.target_id)) ?? `other:${p.target_id}`, proposer: p.proposer,
      change: (p.before_state as { change?: string }).change ?? null }))
    .sort((a, b) => a.target.localeCompare(b.target));
}


const summary = (r: Awaited<ReturnType<typeof extractTakesFromDb>>) => ({ scanned: r.pagesScanned, withTakes: r.pagesWithTakes, upserted: r.takesUpserted,
  warnings: r.warnings, failed: r.failedFiles, gate: r.writeGate ?? null });

describe('engine parity: the takes re-extract write', () => {
  parityTest('extractTakesFromDb projects a page fence, prunes and replaces the rows that left it, and keeps a more trusted take with a contest', {
    methods: ['putPage', 'listAllPageRefs', 'getPage', 'addTakesBatch', 'listActiveTakesForPages', 'readRowTrustRows', 'listTrustProposals', 'readLiveGenerationRow', 'listFenceHoldRows'],
  }, async (engine, backend) => {
    const page = await engine.putPage(SLUG, { type: 'person', title: 'Takes Example', compiled_truth: FIRST, timeline: '' });
    // Rust: the first extract runs; the second stops on the owner proposal for the held rows, and leaves the state it found.
    const before = await writtenState(engine, backend, [page]);
    expect(before).toEqual(nothingWritten(backend, [SLUG]));
    const raw = engine;
    let atSecond: WrittenState | undefined;
    return rustStop(engine, backend, { refusal: 'insertTrustProposal/pages', calls: CALLS_DB },
      () => writtenState(raw, backend, [page]), () => atSecond!, async engine => {
      const first = summary(await extractTakesFromDb(engine, {}));
      const afterFirst = await storedTakes(engine, page.id);
      expect(afterFirst.map(t => t.claim)).toEqual(['CEO of Acme Example', 'Strong technical founder', 'Will reach $50B']);

      // An operator curates rows 5 and 6: the page's restatement (tier unknown) may neither replace nor delete them.
      await withWriteTrustSettings(engine, ['gbrain.write_trust_tier'], ['operator_curated'], tx => tx.addTakesBatch([
        { page_id: page.id, row_num: 5, claim: 'Will hire a CFO this year', kind: 'bet', holder: 'garry', weight: 0.5, since_date: '2026-04-29', source: 'operator' },
        { page_id: page.id, row_num: 6, claim: 'Will open a second office', kind: 'bet', holder: 'garry', weight: 0.5, since_date: '2026-04-29', source: 'operator' },
      ]));
      const claimOf = new Map((await engine.listActiveTakesForPages([page.id])).get(page.id)!.map(t => [Number(t.id), t.claim]));

      await engine.putPage(SLUG, { type: 'person', title: 'Takes Example', compiled_truth: SECOND, timeline: '' });
      // Read through the unrecorded engine, so the pinned call list holds only the scenario's own calls.
      if (backend === 'rust') atSecond = await writtenState(raw, backend, [page]);
      const second = summary(await extractTakesFromDb(engine, { rebuild: true }));
      const afterSecond = await storedTakes(engine, page.id);
      expect(afterSecond.map(t => [t.row_num, t.claim, t.tier])).toEqual([
        [1, 'CEO of Acme Example', 'unknown'], [2, 'Strong product founder', 'unknown'], [4, 'Will raise a Series A', 'unknown'],
        [5, 'Will hire a CFO this year', 'operator_curated'], [6, 'Will open a second office', 'operator_curated']]);
      const proposals = await takeProposals(engine, claimOf);
      expect(proposals).toEqual([
        { action: 'forget', target: 'Will hire a CFO this year', proposer: 'takes_reextract', change: 'replaced' },
        { action: 'forget', target: 'Will open a second office', proposer: 'takes_reextract', change: 'removed' },
      ]);

      // A second identical run changes nothing and files no second proposal.
      const third = summary(await extractTakesFromDb(engine, { rebuild: true }));
      expect(await storedTakes(engine, page.id)).toEqual(afterSecond);
      expect(await takeProposals(engine, claimOf)).toEqual(proposals);
      return { first, afterFirst, second, afterSecond, proposals, third };
    });
  });

  parityTest('extractTakesFromFs projects the checkout\'s fences onto their pages, skips a page not in the brain and a quarantined page', {
    methods: ['putPage', 'listActiveTakesForPages', 'readRowTrustRows', 'listTrustProposals', 'readLiveGenerationRow', 'listFenceHoldRows'],
  }, async (engine, backend) => {
    const repo = mkdtempSync(join(tmpdir(), 'gbrain-parity-extract-takes-'));
    try {
      mkdirSync(join(repo, 'people'), { recursive: true });
      writeFileSync(join(repo, `${SLUG}.md`), FIRST);
      writeFileSync(join(repo, 'people/not-imported-example.md'), FIRST);
      writeFileSync(join(repo, 'people/quarantined-example.md'), FIRST);
      const page = await engine.putPage(SLUG, { type: 'person', title: 'Takes Example', compiled_truth: 'Imported.', timeline: '' });
      const quarantined = await engine.putPage('people/quarantined-example', { type: 'person', title: 'Quarantined', compiled_truth: 'Held.', timeline: '',
        frontmatter: { quarantine: { reason: 'parity fixture' } } });
      // Rust: the first extract stops on the quarantine check of the first file whose page is stored, with nothing written for either page.
      const pages = [page, quarantined].map(p => ({ slug: p.slug, id: p.id }));
      const before = await writtenState(engine, backend, pages);
      expect(before).toEqual(nothingWritten(backend, pages.map(p => p.slug)));
      return await rustStop(engine, backend, { refusal: 'executeRaw/raw_sql', calls: CALLS_FS }, () => writtenState(engine, backend, pages), before, async engine => {
        const first = summary(await extractTakesFromFs(engine, { repoPath: repo }));
        writeFileSync(join(repo, `${SLUG}.md`), SECOND);
        const second = summary(await extractTakesFromFs(engine, { repoPath: repo, rebuild: true }));
        return { first, second, takes: await storedTakes(engine, page.id), quarantined: await storedTakes(engine, quarantined.id) };
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
    }
  });
});

// Part 8.6 pin: the stop of each case is pinned at its `rustStop` call (extractTakesFromDb: insertTrustProposal/pages; extractTakesFromFs: executeRaw/raw_sql), with the members called before it and the state after it. This tally only counts them: another member refusing first, or a case that returns, fails that case.
test('the Rust arm compares 0 cases and stops on a typed refusal in 2', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/extract-takes.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 0, refused: 2, diverged: 0 });
});
