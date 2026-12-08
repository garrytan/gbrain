/**
 * Shared pieces of the managed failback tests (test/engine-swap-managed-failback*.test.ts): the arms (PGLite, and Postgres
 * when DATABASE_URL is set), running a planned failback, comparing every carried relation on both engines, and counting the
 * primary's writer guard triggers.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readSwapRecord } from '../../src/core/engine-swap/record.ts';
import { planFailback, runFailback, type FailbackDeps } from '../../src/core/engine-swap/failback.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OperationError } from '../../src/core/ops/contract.ts';
import { tableColumns } from '../../src/core/persistence/graduation-digest.ts';
import { isolatedPersistencePostgres } from './persistence-postgres.ts';
import { openPglite, type FailbackArm, type FailbackWorld } from './failback-world.ts';
import { MANAGED_RELATIONS, openManagedFailbackWorld, relationRows } from './managed-failback-world.ts';
import { withEnv } from './with-env.ts';

const URL_ = process.env.DATABASE_URL;

export const arms: FailbackArm[] = [
  { name: 'PGLite', previous: { key: 'managed-failback-pglite', engine: 'pglite', database_path: '/brains/old.pglite' }, open: openPglite },
];
if (URL_) {
  arms.push({ name: 'Postgres', previous: { key: 'managed-failback-postgres', engine: 'postgres', database_path: '' },
    open: async () => { const r = await isolatedPersistencePostgres(URL_, 'instance', 4, { collation: 'icu-en-US' }); return { engine: r.engine, databaseUrl: r.databaseUrl, close: r.close }; } });
}

export const inHome = <T>(w: FailbackWorld, fn: () => Promise<T>): Promise<T> => withEnv({ GBRAIN_HOME: w.home }, fn);

/** Runs the plan's hash and, when it stops, names where the record says it stopped. */
export async function runPlanned(w: FailbackWorld): Promise<NonNullable<ReturnType<typeof readSwapRecord>>> {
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
export async function expectManagedEqual(primary: BrainEngine, rust: BrainEngine): Promise<void> {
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

export async function guardTriggers(engine: BrainEngine): Promise<{ total: number; enabled: number }> {
  const [row] = await engine.executeRaw<{ total: number; enabled: number }>(
    `SELECT count(*)::int AS total, (count(*) FILTER (WHERE tgenabled = 'O'))::int AS enabled FROM pg_trigger WHERE tgname = 'managed_writer_guard'`);
  return { total: Number(row!.total), enabled: Number(row!.enabled) };
}


/** One scenario of one arm: a fresh managed world opened for it (`over` adds failback dependencies), closed after. */
export function scenario(arm: FailbackArm, name: string, body: (w: FailbackWorld) => Promise<void>,
  over: (w: { primary: BrainEngine; rust: BrainEngine }) => Partial<FailbackDeps> = () => ({}), timeout = 180_000): void {
  describe(name, () => {
    let w: FailbackWorld;
    beforeAll(async () => { w = await openManagedFailbackWorld(arm, over); }, 180_000);
    afterAll(async () => { await w?.close(); });
    test(name, () => body(w), timeout);
  });
}

/** The error a promise rejects with (fails the test when it resolves). */
export async function rejection(promise: Promise<unknown>): Promise<OperationError> {
  try {
    await promise;
  } catch (error) {
    return error as OperationError;
  }
  throw new Error('expected a refusal, but the call succeeded');
}

/** Every carried relation of an engine as text rows. */
export async function managedSnapshot(engine: BrainEngine): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const relation of MANAGED_RELATIONS) out[relation] = await relationRows(engine, relation);
  return out;
}
