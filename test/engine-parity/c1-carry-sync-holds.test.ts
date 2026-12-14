/**
 * C1 carry parity: the git sync hold reads a sync of an added folder takes (persistence/sync-holds.ts readGitSourceHolds,
 * readGitHoldRetryPaths and buildHoldReport's summary and mirror reads; commands/sync/holds.ts openLegacyHolds), on
 * every arm (PGLite always; Postgres with DATABASE_URL; Rust through test/engine-parity/harness.ts).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: with hold rows, a retry request and a summary row stored for the source's current incarnation (and one
 *    hold row under an older incarnation), the hold readers answer the same on every arm: the current incarnation's
 *    holds by path, a run's holds alone when a run id is given, the retry paths, the legacy run state, and the hold
 *    report (outstanding count, run holds, mirror flag). A read-only mirror marks every record `read_only_checkout`.
 *  - Regression: on Rust these reads ran through `executeRaw`, so a sync of an added folder stopped at
 *    readGitSourceHolds (persistence/sync-holds.ts:566, from commands/sync/holds.ts:86 openLegacyHolds) with
 *    `engine_capability_missing`, and `sources retry-held`, `sources status` and the repair commands that read holds
 *    refused the same way.
 *  - Why existing coverage misses it: the typed members (readGitHoldRecords, readGitHoldRetryRequest,
 *    readGitHoldReportInputs) had no caller, and the hold tests run on PGLite only.
 *  - Seam: none. Real engines; the rows are stored through the typed hold store members every arm serves.
 *
 * Strict: every typed `engine_capability_missing` an engine call raises during a case is recorded, even one a caller
 * swallows, and fails the case.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { addSource } from '../../src/core/sources-ops.ts';
import { GIT_HOLD_RETRY_OP } from '../../src/core/engine-sql/sync-hold-reads.ts';
import { buildHoldReport, readGitHoldRetryPaths, readGitSourceHolds, readSyncHoldPolicy, summaryFingerprint } from '../../src/core/persistence/sync-holds.ts';
import { openLegacyHolds } from '../../src/commands/sync/holds.ts';
import { parityArms, rustArmTally } from './harness.ts';
import { rustArmRequested } from './rust-arm.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

let root = '';
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'gbrain-c1-sync-holds-')); });
afterAll(() => { if (root) rmSync(root, { recursive: true, force: true }); });

/** The engine, with every typed refusal recorded in `refused` (a caller may swallow it), transactions included. */
function strict(engine: BrainEngine, refused: string[]): BrainEngine {
  const wrap = (target: BrainEngine): BrainEngine => new Proxy(target, {
    get(next, prop, receiver) {
      const value = Reflect.get(next, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if ((prop === 'transaction' || prop === 'transactionDirect') && typeof args[0] === 'function') {
          const run = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => run(wrap(tx)), ...args.slice(1)];
        }
        const note = (error: unknown) => {
          if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') refused.push(prop);
          throw error;
        };
        try {
          const result = (value as (...a: unknown[]) => unknown).apply(target, args);
          return result instanceof Promise ? result.catch(note) : result;
        } catch (error) { return note(error); }
      };
    },
  });
  return wrap(engine);
}

const AT = '2026-01-02T03:04:05.000Z';

/** A hold record for `path` (no fence code, so the report reads no fence auto-repair state). */
function hold(incarnation: string, path: string, runId: string, code = 'content_rejected') {
  return {
    version: 1, source_id: 'notes', incarnation, path, source_path: path, slug: path.replace(/\.md$/, ''), page_id: null,
    code, message: 'body: rejected', upstream_version: 'a'.repeat(64), observed_at: AT, held_at: AT,
    updated_at: AT, run_id: runId, mode: 'legacy', meta: {},
  };
}

/** A source with two current holds (two runs; the other run's is a file-drift hold, counted in the summary), one hold under an older incarnation, a retry request and a summary. */
async function seed(engine: BrainEngine): Promise<string> {
  await addSource(engine, { id: 'notes', localPath: join(root, 'notes'), federated: true });
  const incarnation = (await engine.readSourceIncarnation('notes'))!.incarnation!;
  await engine.writeGitHoldRow('notes', incarnation, 'b.md', hold(incarnation, 'b.md', 'run-1'));
  await engine.writeGitHoldRow('notes', incarnation, 'a.md', hold(incarnation, 'a.md', 'run-2', 'file_drift'));
  await engine.writeGitHoldRow('notes', 'older', 'c.md', hold('older', 'c.md', 'run-1'));
  await engine.insertOpCheckpointIfAbsent(GIT_HOLD_RETRY_OP, summaryFingerprint('notes', incarnation),
    [{ source_id: 'notes', incarnation, paths: ['b.md', 'z.md', 7] }]);
  await engine.lockGitHoldSummary('notes', incarnation);
  await engine.adjustGitHoldSummary('notes', incarnation, 2, { stale: 0, images: 0, fences: 0, concurrent: 0, stalled: 0, dirty: 0, drift: 1 });
  return incarnation;
}

const paths = (listed: Awaited<ReturnType<typeof readGitSourceHolds>>) =>
  listed.map(source => ({ source: source.sourceId, count: source.count, holds: source.holds.map(h => `${h.path}:${h.run_id}${h.read_only_checkout ? ':ro' : ''}`) }));

describe('c1 carry: the git sync hold reads on a brain without managed storage', () => {
  parityTest('the hold readers list the current holds, a run\'s holds, the retry paths and the legacy run state', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readSourceIncarnation', 'writeGitHoldRow', 'insertOpCheckpointIfAbsent', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRecords', 'readGitHoldRetryRequest', 'getConfig'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const incarnation = await seed(engine);
    const legacy = await openLegacyHolds(engine, 'notes');
    const result = {
      all: paths(await readGitSourceHolds(engine, { sourceIds: ['notes'] })),
      run1: paths(await readGitSourceHolds(engine, { sourceIds: ['notes'], runId: 'run-1' })),
      other: paths(await readGitSourceHolds(engine, { sourceIds: ['elsewhere'] })),
      retry: await readGitHoldRetryPaths(engine, 'notes', incarnation),
      noRetry: await readGitHoldRetryPaths(engine, 'notes', 'older'),
      legacy: { existing: [...(legacy?.existing.keys() ?? [])], retry: [...(legacy?.retryPaths ?? [])], active: legacy?.active ?? null },
    };
    expect(refused).toEqual([]);
    expect(result).toEqual({
      all: [{ source: 'notes', count: 2, holds: ['a.md:run-2', 'b.md:run-1'] }],
      run1: [{ source: 'notes', count: 1, holds: ['b.md:run-1'] }],
      other: [], retry: ['b.md', 'z.md'], noRetry: [],
      legacy: { existing: ['a.md', 'b.md'], retry: ['b.md', 'z.md'], active: result.legacy.active },
    });
    return result;
  });

  parityTest('the hold report reads the summary count and the mirror flag, and a mirror marks every record', { methods: ['readSourceIdAndPath', 'listOtherSourcePaths', 'insertPathSource', 'readSourceIncarnation', 'writeGitHoldRow', 'insertOpCheckpointIfAbsent', 'lockGitHoldSummary', 'adjustGitHoldSummary', 'readGitHoldRecords', 'readGitHoldReportInputs', 'updateSourceConfig', 'getConfig'] }, async (raw) => {
    const refused: string[] = [];
    const engine = strict(raw, refused);
    const incarnation = await seed(engine);
    const report = async () => {
      const r = await buildHoldReport(engine, { sourceId: 'notes', incarnation, runId: 'run-1', remote: false, policy: readSyncHoldPolicy(engine, {}), screened: 10 });
      return { count: r.held_count, outstanding: r.holds_outstanding, held: JSON.stringify(r.held ?? null), fix: JSON.stringify(r.holds_fix ?? null) };
    };
    const before = await report();
    await engine.updateSourceConfig('notes', { mirror_read_only: true });
    const after = await report();
    const marked = paths(await readGitSourceHolds(engine, { sourceIds: ['notes'] }));
    const result = { before, after, marked };
    expect(refused).toEqual([]);
    expect(result.before.outstanding).toBe(2);
    expect([before.fix.includes('read-only mirror'), after.fix.includes('read-only mirror')]).toEqual([false, true]);
    expect(result.marked).toEqual([{ source: 'notes', count: 2, holds: ['a.md:run-2:ro', 'b.md:run-1:ro'] }]);
    return result;
  });
});

// Carry alone: both cases are compared. A hold read that starts refusing on Rust changes this pin.
test('the Rust arm compares both cases of this file', () => {
  if (!rustArmRequested()) return;
  const tally = rustArmTally('test/engine-parity/c1-carry-sync-holds.test.ts');
  expect({ compared: tally.compared, refused: tally.refused, diverged: tally.diverged }).toEqual({ compared: 2, refused: 0, diverged: 0 });
});
