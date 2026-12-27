/**
 * #6278 (plan item 1.4): `boundedReads`, the engine view a preparer reads
 * through. Protects: a raw statement runs with `timeoutMs` set to the clock's
 * remaining budget and the clock's signal (which ends only the wait for a
 * connection); a caller's own signal keeps its statement unbounded; the view
 * is the engine itself without a deadline or on PGLite; a statement the
 * server ends at the bound (57014, or a 55P03 lock timeout) surfaces as the
 * member's `preparation_deadline` (the signal's reason once it aborted, the
 * typed error naming the step before that), which `preparationAbortReason`
 * classifies as the deadline, never a terminal failure; any other error
 * passes through; and a group's shared read (`preparationReads`) answers a
 * bounded read once with the bound and signal dropped. Fails when the bound
 * stops reaching the statement, when a server timeout is left as a raw
 * Postgres error (a `storage_error` receipt), or when a member's bound leaks
 * into a sibling's shared read.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import postgres from '#postgres';
import type { BrainEngine } from '../src/core/engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { boundedReads, isStatementTimeout, PreparationDeadlineError, TYPED_PREPARATION_READS } from '../src/core/persistence/bounded-reads.ts';
import { readDeadline } from '../src/core/read-deadline.ts';
import { startClaimPhase, enterClaimStep } from '../src/core/persistence/claim-phase.ts';
import { preparationAbortReason } from '../src/core/persistence/coordinator.ts';
import { preparationReads } from '../src/core/persistence/group-publish.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

type Call = { sql: string; opts?: { signal?: AbortSignal; timeoutMs?: number } };
function fakeEngine(kind: 'postgres' | 'pglite', respond: (call: Call) => Promise<unknown[]>) {
  const calls: Call[] = [];
  const engine = { kind, executeRaw: (sql: string, _params?: unknown[], opts?: Call['opts']) => { const call = { sql, opts }; calls.push(call); return respond(call); },
    getConfig: async () => null } as unknown as BrainEngine;
  return { engine, calls };
}
const pgError = (code: string, message: string) => Object.assign(new Error(message), { code });

test('a raw statement runs with the remaining budget and the clock\'s signal; a caller\'s signal keeps it unbounded', async () => {
  const { engine, calls } = fakeEngine('postgres', async () => [{ ok: true }]);
  const cancel = new AbortController();
  const clock = startClaimPhase(Date.now(), cancel.signal, 10_000);
  const reads = boundedReads(engine, clock);
  expect(await reads.executeRaw('SELECT 1 FROM pages')).toEqual([{ ok: true }]);
  expect(calls[0]!.opts!.timeoutMs).toBeGreaterThan(9_000);
  expect(calls[0]!.opts!.timeoutMs).toBeLessThanOrEqual(10_000);
  expect(calls[0]!.opts!.signal).toBe(cancel.signal);
  const own = new AbortController();
  await reads.executeRaw('SELECT 1 FROM pages', [], { signal: own.signal });
  expect(calls[1]!.opts).toEqual({ signal: own.signal });
  // Other members are the engine's own.
  expect(typeof reads.getConfig).toBe('function');
});

test('a read issued after the deadline is refused before it is sent: the deadline, never a fast read that finished inside the 1 ms floor', async () => {
  const { engine, calls } = fakeEngine('postgres', async () => [{ ok: true }]);
  const clock = startClaimPhase(Date.now() - 5_000, undefined, 1_000);
  enterClaimStep(clock, 'journal_sweep');
  const error = await boundedReads(engine, clock).executeRaw('SELECT 1 FROM persistence_requests').then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(PreparationDeadlineError);
  expect(preparationAbortReason(error)).toBe('preparation_deadline');
  expect((error as PreparationDeadlineError).sqlstate).toBeNull();
  expect((error as PreparationDeadlineError).message).toContain('at step journal_sweep was not sent');
  expect(calls).toHaveLength(0);
  const cancel = new AbortController();
  const aborted = startClaimPhase(Date.now() - 5_000, cancel.signal, 1_000);
  cancel.abort(new Error('claim released'));
  await expect(boundedReads(engine, aborted).executeRaw('SELECT 1 FROM persistence_requests')).rejects.toThrow('claim released');
  expect(calls).toHaveLength(0);
});

test('without a deadline, or on PGLite, the view is the engine itself', () => {
  const { engine } = fakeEngine('postgres', async () => []);
  expect(boundedReads(engine, undefined)).toBe(engine);
  expect(boundedReads(engine, startClaimPhase(Date.now(), new AbortController().signal))).toBe(engine);
  const pglite = fakeEngine('pglite', async () => []).engine;
  expect(boundedReads(pglite, startClaimPhase(Date.now(), undefined, 5_000))).toBe(pglite);
});

test('a statement the server ends at the bound is the member\'s preparation_deadline; the signal\'s reason once it aborted; other errors pass through', async () => {
  let fail: unknown = pgError('57014', 'canceling statement due to statement timeout');
  const { engine } = fakeEngine('postgres', async () => { throw fail; });
  const cancel = new AbortController();
  const clock = startClaimPhase(Date.now(), cancel.signal, 10_000);
  enterClaimStep(clock, 'origin_check', undefined, 'db');
  const reads = boundedReads(engine, clock);
  const error = await reads.executeRaw('SELECT id FROM pages').catch(e => e);
  expect(error).toBeInstanceOf(PreparationDeadlineError);
  expect(error).toMatchObject({ code: 'preparation_deadline', step: 'origin_check', sqlstate: '57014' });
  expect(error.message).toContain('step origin_check');
  expect(preparationAbortReason(error, cancel.signal)).toBe('preparation_deadline');
  // A shorter session lock_timeout raised by the same lock wait is the same deadline.
  fail = pgError('55P03', 'canceling statement due to lock timeout');
  expect(await reads.executeRaw('SELECT id FROM pages').catch(e => e)).toMatchObject({ code: 'preparation_deadline', sqlstate: '55P03' });
  // Any other failure is the preparer's own.
  fail = pgError('42P01', 'relation "pages" does not exist');
  expect(await reads.executeRaw('SELECT id FROM pages').catch(e => e)).toBe(fail);
  expect(isStatementTimeout(fail)).toBe(false);
  // The budget passed on this side first: the error is the abort reason the consumer already knows.
  fail = pgError('57014', 'canceling statement due to statement timeout');
  cancel.abort({ code: 'group_member_waiting' });
  expect(await reads.executeRaw('SELECT id FROM pages').catch(e => e)).toEqual({ code: 'group_member_waiting' });
});

test('a group\'s shared read answers a bounded read once, with the member\'s bound and signal dropped', async () => {
  const STABLE = 'SELECT local_path FROM sources WHERE id=$1';
  const { engine, calls } = fakeEngine('postgres', async () => [{ local_path: '/brain' }]);
  const shared = preparationReads(engine);
  const a = startClaimPhase(Date.now(), new AbortController().signal, 10_000), b = startClaimPhase(Date.now(), new AbortController().signal, 10_000);
  const [readA, readB] = await Promise.all([boundedReads(shared, a).executeRaw(STABLE, ['default']), boundedReads(shared, b).executeRaw(STABLE, ['default'])]);
  expect(readA).toEqual([{ local_path: '/brain' }]);
  expect(readB).toEqual([{ local_path: '/brain' }]);
  expect(calls).toEqual([{ sql: STABLE, opts: undefined }]);
  // An unmemoized read keeps its own bound.
  await boundedReads(shared, a).executeRaw('SELECT id FROM pages WHERE source_id=$1', ['default']);
  expect(calls[1]!.opts!.timeoutMs).toBeGreaterThan(0);
  expect(calls[1]!.opts!.signal).toBe(a.signal);
});

test('a typed preparation read runs under the clock\'s deadline in every preparer view and names itself on the claim stamp; other members stay the engine\'s', async () => {
  const seen: Array<{ key: string; deadline: number | undefined }> = [];
  const engine = { kind: 'postgres', executeRaw: async () => [],
    getPageSealState: async () => { seen.push({ key: 'getPageSealState', deadline: readDeadline() }); return null; },
    getStats: async () => { seen.push({ key: 'getStats', deadline: readDeadline() }); return null; } } as unknown as BrainEngine;
  for (const opts of [{}, { engineReads: true }]) {
    seen.length = 0;
    const clock = startClaimPhase(Date.now(), undefined, 10_000);
    const reads = boundedReads(engine, clock, opts);
    expect(TYPED_PREPARATION_READS.has('getPageSealState')).toBe(true);
    await reads.getPageSealState(7);
    await reads.getStats();
    expect(seen[0]).toEqual({ key: 'getPageSealState', deadline: clock.deadlineAt });
    expect(seen[1]).toEqual({ key: 'getStats', deadline: 'engineReads' in opts ? clock.deadlineAt : undefined });
    expect(clock.lastSql?.label).toBe('SELECT getPageSealState');
  }
});

/** A fake Postgres engine whose typed preparation read (`matchTakeRows`) and engine read (`getStats`) fail with `fail()`. */
function failingReads(fail: () => unknown) {
  return { kind: 'postgres', executeRaw: async () => [],
    matchTakeRows: async () => { throw fail(); },
    getStats: async () => { throw fail(); } } as unknown as BrainEngine;
}

/**
 * #11727: a 55P03 a shorter session `lock_timeout` raised on a typed preparation read, before the budget, is the
 * member's `preparation_deadline`, as it already is for a raw statement. Fails when the typed-read catch lets the raw
 * Postgres lock-timeout error reach the user (the pre-fix path: it rethrew every timeout that arrived before the deadline).
 */
test('an early 55P03 on a typed preparation read is the member\'s preparation_deadline (#11727)', async () => {
  const fail = pgError('55P03', 'canceling statement due to lock timeout');
  const cancel = new AbortController();
  const clock = startClaimPhase(Date.now(), cancel.signal, 10_000);
  enterClaimStep(clock, 'take_collisions', undefined, 'db');
  const reads = boundedReads(failingReads(() => fail), clock);
  expect(TYPED_PREPARATION_READS.has('matchTakeRows')).toBe(true);
  const error = await reads.matchTakeRows(7, [], 10).catch((e: unknown) => e);
  expect(error).toBeInstanceOf(PreparationDeadlineError);
  expect(error).toMatchObject({ code: 'preparation_deadline', step: 'take_collisions', sqlstate: '55P03' });
  expect((error as PreparationDeadlineError).cause).toBe(fail);
  expect(preparationAbortReason(error, cancel.signal)).toBe('preparation_deadline');
});

/**
 * #11727 guard: only a typed read's early 55P03 maps. An early 57014 on a typed or engine read can be the read's own
 * timeout (a keyword search's), an early 55P03 on an engine read stays the engine's, and a non-timeout error is the
 * preparer's own: each passes through unchanged. Fails when the fix maps every early timeout, or every error.
 */
test('an early 57014 on a typed or engine read, an engine read\'s early 55P03, and any other error pass through unchanged (#11727)', async () => {
  let fail: unknown;
  const clock = startClaimPhase(Date.now(), new AbortController().signal, 10_000);
  const reads = boundedReads(failingReads(() => fail), clock, { engineReads: true });
  fail = pgError('57014', 'canceling statement due to statement timeout');
  expect(await reads.matchTakeRows(7, [], 10).catch((e: unknown) => e)).toBe(fail);
  expect(await reads.getStats().catch((e: unknown) => e)).toBe(fail);
  fail = pgError('55P03', 'canceling statement due to lock timeout');
  expect(await reads.getStats().catch((e: unknown) => e)).toBe(fail);
  fail = pgError('42P01', 'relation "takes" does not exist');
  expect(await reads.matchTakeRows(7, [], 10).catch((e: unknown) => e)).toBe(fail);
  expect(await reads.getStats().catch((e: unknown) => e)).toBe(fail);
});

/**
 * #11727 on Postgres: a database whose session `lock_timeout` (40 ms) is far shorter than the 5,000 ms budget, and another
 * session holding `takes` ACCESS EXCLUSIVE. The raw statement and the typed `matchTakeRows` read both end at the lock timeout,
 * long before the budget, and both reach the consumer as `preparation_deadline`. Fails when the typed read's 55P03 reaches the
 * caller as the raw Postgres error (the pre-fix path).
 */
const postgresArm = testBackends().includes('postgres');
let lockTimeoutDb: { engine: PostgresEngine; url: string; close: () => Promise<void> } | undefined;
beforeAll(async () => {
  if (!postgresArm) return;
  const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
  try {
    const name = new URL(pg.databaseUrl).pathname.slice(1);
    await pg.engine.executeRaw(`ALTER DATABASE ${name} SET lock_timeout = '40ms'`);
    const engine = new PostgresEngine();
    await engine.connect({ database_url: pg.databaseUrl, poolSize: 4 });
    lockTimeoutDb = { engine, url: pg.databaseUrl, close: async () => { await engine.disconnect(); await pg.close(); } };
  } catch (error) { await pg.close(); throw error; }
}, 120_000);
afterAll(async () => { await lockTimeoutDb?.close(); });

test.skipIf(!postgresArm)('on Postgres: a short session lock_timeout ends a raw and a typed preparation read as preparation_deadline (#11727)', async () => {
  const { engine, url } = lockTimeoutDb!;
  expect((await engine.executeRaw<{ lock_timeout: string }>('SHOW lock_timeout'))[0]!.lock_timeout).toBe('40ms');
  const holder = postgres(url, { max: 1, prepare: false, onnotice: () => {} });
  const locked = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const holding = holder.begin(async sql => {
    await sql.unsafe('LOCK TABLE takes IN ACCESS EXCLUSIVE MODE');
    locked.resolve();
    await release.promise;
  }).catch(error => { locked.reject(error); throw error; });
  try {
    await locked.promise;
    const clock = startClaimPhase(Date.now(), new AbortController().signal, 5_000);
    enterClaimStep(clock, 'take_collisions', undefined, 'db');
    const reads = boundedReads(engine, clock);
    const started = Date.now();
    const raw = await reads.executeRaw('SELECT row_num FROM takes WHERE page_id=$1', [1]).catch((e: unknown) => e);
    const typed = await reads.matchTakeRows(1, [{ row_num: 1, claim: 'a claim', kind: 'fact', holder: 'brain' }], 10).catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(5_000);
    for (const error of [raw, typed]) {
      expect(error).toBeInstanceOf(PreparationDeadlineError);
      expect(error).toMatchObject({ code: 'preparation_deadline', step: 'take_collisions', sqlstate: '55P03' });
    }
  } finally {
    release.resolve();
    try { await holding; } finally { await holder.end(); }
  }
}, 30_000);
