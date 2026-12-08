/**
 * Failback of a managed brain (src/core/engine-swap/managed-failback.ts, docs/guides/engine-swap.md#failback).
 *
 * Authoring gate (docs/TESTING.md): (1) protects the way back for a brain that was swapped to the Rust engine as a
 * managed brain: every managed row the Rust engine took after the swap (requests, effects, worktree heartbeats,
 * counters, markers, the mode record) reaches the old primary, the primary's writer guard stays on while it is
 * written, and nothing moves authority until both engines agree. (2) Fails when failback of a managed brain stops
 * with an untyped writer_coordinator_required, when it succeeds and leaves the Rust-written managed rows at their swap
 * values, when it bypasses the guard (a disabled trigger, a replica session), when the mode record is not written last,
 * when a precondition (queued work, a changed identity, a changed publication floor) is not refused by name before
 * any write, or when the unmanaged failback changes. (3) test/engine-swap-failback.test.ts covers the unmanaged
 * failback; test/engine-swap-managed-failback-run.serial.test.ts runs this against the real Rust store.
 * (4) Seam: a second PGLite engine stands in for the Rust engine and serves the export from its rows
 * (test/helpers/managed-failback-world.ts). The primary is real PGLite, and real Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { primaryFenced } from '../src/core/engine-swap/fence.ts';
import { readSwapRecord } from '../src/core/engine-swap/record.ts';
import { planFailback, runFailback, verifyFailback } from '../src/core/engine-swap/failback.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { tableColumns } from '../src/core/persistence/graduation-digest.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { openPglite, RUN, writeAfterSwap, type FailbackArm, type FailbackWorld } from './helpers/failback-world.ts';
import { MANAGED_RELATIONS, openManagedFailbackWorld, relationRows, rustManaged, writeManagedAfterSwap } from './helpers/managed-failback-world.ts';
import { withEnv } from './helpers/with-env.ts';

const URL_ = process.env.DATABASE_URL;

const arms: FailbackArm[] = [
  { name: 'PGLite', previous: { key: 'managed-failback-pglite', engine: 'pglite', database_path: '/brains/old.pglite' }, open: openPglite },
];
if (URL_) {
  arms.push({ name: 'Postgres', previous: { key: 'managed-failback-postgres', engine: 'postgres', database_path: '' },
    open: async () => { const r = await isolatedPersistencePostgres(URL_, 'instance', 4, { collation: 'icu-en-US' }); return { engine: r.engine, close: r.close }; } });
}

const inHome = <T>(w: FailbackWorld, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: w.home }, fn);

/** Runs the plan's hash and, when it stops, names where the record says it stopped. */
async function runPlanned(w: FailbackWorld): Promise<NonNullable<ReturnType<typeof readSwapRecord>>> {
  const plan = await inHome(w, () => planFailback(w.deps));
  try {
    return await inHome(w, () => runFailback(w.deps, plan.plan_hash));
  } catch (error) {
    const failback = readSwapRecord(w.deps.recordPath)?.failback;
    throw new Error(`${(error as Error).message} [record: state=${failback?.state ?? 'none'} error=${JSON.stringify(failback?.error ?? null)}]`);
  }
}

/**
 * Every carried relation as text rows on both engines; a difference names the relation, the row and the columns. The one
 * named exception is persistence_requests.page_id: page ids differ between the engines, so failback remaps or clears it (T10).
 */
async function expectManagedEqual(primary: BrainEngine, rust: BrainEngine): Promise<void> {
  for (const relation of MANAGED_RELATIONS) {
    const [mine, theirs] = [await relationRows(primary, relation), await relationRows(rust, relation)];
    const columns = (await tableColumns(primary, relation)).map(c => c.name);
    const differ = mine.map((row, i) => {
      const [a, b] = [JSON.parse(row) as unknown[], JSON.parse(theirs[i] ?? '[]') as unknown[]];
      return columns.filter((name, c) => a[c] !== b[c] && !(relation === 'persistence_requests' && name === 'page_id')).map(c => `${c}: ${String(a[columns.indexOf(c)])} vs ${String(b[columns.indexOf(c)])}`);
    });
    expect({ relation, rows: mine.length, differ }).toEqual({ relation, rows: theirs.length, differ: mine.map(() => []) });
  }
}

async function guardTriggers(engine: BrainEngine): Promise<{ total: number; enabled: number }> {
  const [row] = await engine.executeRaw<{ total: number; enabled: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE tgenabled = 'O'))::int AS enabled FROM pg_trigger WHERE tgname = 'managed_writer_guard'`);
  return { total: Number(row!.total), enabled: Number(row!.enabled) };
}

for (const arm of arms) {
  describe(`managed failback to a ${arm.name} primary`, () => {
    /** One world per scenario, opened in beforeAll and closed in afterAll. */
    function scenario(name: string, body: (w: FailbackWorld) => Promise<void>, timeout = 180_000): void {
      describe(name, () => {
        let w: FailbackWorld;
        beforeAll(async () => { w = await openManagedFailbackWorld(arm); }, 180_000);
        afterAll(async () => { await w?.close(); });
        test(name, () => body(w), timeout);
      });
    }

    scenario('T1: content and every managed row the Rust engine took after the swap reach the primary, the guard stays on', async w => {
      await writeAfterSwap(w.rust);
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const before = await guardTriggers(w.primary);
      expect(before.total).toBeGreaterThan(0);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      expect((await verifyFailback(w.rust, w.primary)).mismatches).toEqual([]);
      await expectManagedEqual(w.primary, w.rust);
      const [mode] = await w.primary.executeRaw<{ enabled: boolean }>('SELECT enabled FROM persistence_brain WHERE singleton = 1');
      expect(mode!.enabled).toBe(true);
      expect(await guardTriggers(w.primary)).toEqual(before);
      expect(await primaryFenced(w.primary, RUN)).toBe(false);
    });

    scenario('T1b: with no content difference, the managed rows the Rust engine wrote still reach the primary', async w => {
      await writeManagedAfterSwap(w.rust);
      await rustManaged(w.rust);
      const done = await runPlanned(w);
      expect(done.failback!.state).toBe('succeeded');
      await expectManagedEqual(w.primary, w.rust);
    });
  });
}
