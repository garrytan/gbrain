/**
 * Two PGLite engines used in opposite nesting orders wait for each other forever.
 * Each engine has one connection (PGlite's transaction mutex), so a caller that holds
 * engine A and calls engine B while another caller holds B and calls A is a cycle.
 * `PgliteStatementCache.refuseOutOfOrder` breaks it only for reservations nested in
 * reservations (test/pglite-reserved-connection-lane.test.ts); a transaction, a plain
 * statement and `db.sql` still wait.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: two callers that nest two PGLite engines in opposite orders never
 *    wait for each other; the later-nested call is refused with
 *    `pglite_reservation_order` and the earlier caller finishes.
 * 2. Fails when a reservation or transaction on one engine calling the other
 *    engine's executeRaw or transaction, while the other engine's caller does the
 *    reverse, never settles; or when `db.sql` inside a reservation queues behind
 *    the reservation that issued it instead of being refused.
 * 3. Existing coverage (the lane test's reservation-in-reservation case) names only
 *    reservations, so these shapes were never exercised.
 * 4. No production seam: plain PGLiteEngine on in-memory brains, bounded waits.
 *
 * The cases are `test.todo`: the fix for them is a design choice that can refuse a
 * call pattern which works today (a plain read on an earlier engine from inside a
 * later engine's transaction); run them with `bun test --todo` to see them fail.
 * A wedged engine never recovers, so each case uses engines of its own and never
 * disconnects them.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/** A call's outcome within a bound: 'resolved', its error code (or message), or 'deadlock' when it never settles. */
const bounded = (work: Promise<unknown>, ms = 2_000) => Promise.race([
  work.then(() => 'resolved', (error: { code?: string }) => error?.code ?? String(error)),
  sleep(ms).then(() => 'deadlock'),
]);

/** Every engine a case created; each case needs its own pair, since a deadlocked pair cannot be reused. */
const created: PGLiteEngine[] = [];
/** Two connected in-memory engines; `first` was created (connected) before `second`. Set up per file in beforeAll. */
let engines: () => Promise<{ first: PGLiteEngine; second: PGLiteEngine }>;
beforeAll(() => {
  engines = async () => {
    const first = new PGLiteEngine();
    created.push(first);
    await first.connect({});
    const second = new PGLiteEngine();
    created.push(second);
    await second.connect({});
    return { first, second };
  };
});
afterAll(async () => { for (const engine of created) await engine.disconnect().catch(() => {}); });

type Hold = (engine: PGLiteEngine, inside: () => Promise<unknown>) => Promise<unknown>;
const holdReservation: Hold = (engine, inside) => engine.withReservedConnection(inside);
const holdTransaction: Hold = (engine, inside) => engine.transaction(inside);
type Call = (engine: PGLiteEngine) => Promise<unknown>;
const callExecuteRaw: Call = engine => engine.executeRaw('SELECT 1');
const callTransaction: Call = engine => engine.transaction(tx => tx.executeRaw('SELECT 1'));

/**
 * Each outer callback waits until both outer holds are taken, then calls the other engine.
 * The caller that nests from the earlier engine to the later one is the allowed order.
 */
async function oppositeOrders(hold: Hold, call: Call) {
  const { first, second } = await engines();
  const bothHeld = Promise.withResolvers<void>();
  let held = 0;
  const nest = (outer: PGLiteEngine, inner: PGLiteEngine) => hold(outer, async () => {
    if (++held === 2) bothHeld.resolve();
    await bothHeld.promise;
    await call(inner);
  });
  const [forward, backward] = await Promise.all([bounded(nest(first, second), 5_000), bounded(nest(second, first), 5_000)]);
  return { forward, backward };
}

describe('two PGLite engines nested in opposite orders never wait for each other', () => {
  test.todo('a reservation on each engine calling the other engine\'s executeRaw', async () => {
    expect(await oppositeOrders(holdReservation, callExecuteRaw)).toEqual({ forward: 'resolved', backward: 'pglite_reservation_order' });
  });

  test.todo('a transaction on each engine calling the other engine\'s executeRaw', async () => {
    expect(await oppositeOrders(holdTransaction, callExecuteRaw)).toEqual({ forward: 'resolved', backward: 'pglite_reservation_order' });
  });

  test.todo('a transaction on each engine opening a transaction on the other engine', async () => {
    expect(await oppositeOrders(holdTransaction, callTransaction)).toEqual({ forward: 'resolved', backward: 'pglite_reservation_order' });
  });

  test.todo('db.sql inside a reservation is refused like any call into the engine, not queued behind the reservation', async () => {
    const { first } = await engines();
    const handle = (first as unknown as { db: { sql(strings: TemplateStringsArray, ...params: unknown[]): Promise<unknown> } }).db;
    let outcome = '';
    expect(await bounded(first.withReservedConnection(async () => {
      outcome = await bounded(handle.sql`SELECT 1`, 1_000);
    }), 10_000)).toBe('resolved');
    expect(outcome).toBe('pglite_reserved_reentry');
  });
});
