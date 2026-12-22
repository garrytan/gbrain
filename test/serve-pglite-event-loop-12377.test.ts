/**
 * #12377: a call made of many PGLite statements never returned to the event loop, so `gbrain serve` read no other
 * client and answered no /health until it ended. PGLite only: the Postgres driver waits on a socket between statements.
 *
 * Every assertion is about which statement ran first, never about wall-clock time.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { shareEventLoop } from '../src/core/pglite-event-loop.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';

let engine: PGLiteEngine;
let wrapped: PGLiteEngine;
let outside: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  wrapped = new PGLiteEngine();
  outside = new PGLiteEngine();
  for (const e of [engine, wrapped, outside]) await e.connect({ engine: 'pglite' } as never);
  await engine.executeRaw('CREATE TABLE seen (who text, n serial)');
  shareEventLoop(engine);
  shareEventLoop(createReadOnlyEngine(wrapped, 'test'));
});
afterAll(async () => { for (const e of [engine, wrapped, outside]) await e.disconnect(); });
beforeEach(async () => { await engine.executeRaw('TRUNCATE seen'); });

const LONG = 12;
/** A call of many short statements, and another client's request that reaches this process while it runs (a timer, as a socket read would). */
async function longCallWithVisitor(on: PGLiteEngine) {
  const order: string[] = [];
  const visitor = new Promise<void>((resolve, reject) => {
    setTimeout(() => { on.executeRaw('SELECT 1').then(() => { order.push('visitor'); resolve(); }, reject); }, 1);
  });
  for (let i = 0; i < LONG; i++) await on.executeRaw('SELECT pg_sleep(0.02)');
  order.push('long call');
  await visitor;
  return order;
}

test('a shared engine answers another client while a call of many statements runs', async () => {
  expect(await longCallWithVisitor(engine)).toEqual(['visitor', 'long call']);
});

test('sharing through a wrapper reaches the engine that owns the database', async () => {
  expect(await longCallWithVisitor(wrapped)).toEqual(['visitor', 'long call']);
});

test('an engine outside serve is unchanged', async () => {
  expect(await longCallWithVisitor(outside)).toEqual(['long call', 'visitor']);
});

test('a statement waiting for its turn keeps its place ahead of one issued during that turn', async () => {
  const issued: string[] = [];
  const insert = (who: string) => { issued.push(who); return engine.executeRaw('INSERT INTO seen (who) VALUES ($1)', [who]); };
  await engine.executeRaw('SELECT 1');
  await engine.executeRaw('SELECT pg_sleep(0.05)');
  const later = new Promise<void>((resolve, reject) => { setTimeout(() => { insert('second').then(() => resolve(), reject); }, 0); });
  await insert('first');
  await later;
  expect(issued).toEqual(['first', 'second']);
  expect((await engine.executeRaw<{ who: string }>('SELECT who FROM seen ORDER BY n')).map(r => r.who)).toEqual(issued);
});

/** Another client's write that reaches this process after `ms`. */
const visitorAfter = (ms: number) => new Promise<void>((resolve, reject) => {
  setTimeout(() => { engine.executeRaw(`INSERT INTO seen (who) VALUES ('visitor')`).then(() => resolve(), reject); }, ms);
});
const saved = async () => (await engine.executeRaw<{ who: string }>('SELECT who FROM seen')).map(r => r.who);

for (const [name, rolledBack] of [
  ['transaction()', () => engine.transaction(async tx => {
    for (let i = 0; i < 4; i++) await tx.executeRaw(`INSERT INTO seen (who) SELECT 'mine' FROM pg_sleep(0.02)`);
    throw new Error('undo');
  }).catch(e => { if ((e as Error).message !== 'undo') throw e; })],
  ['withReservedConnection()', () => engine.withReservedConnection(async conn => {
    await conn.executeRaw('BEGIN');
    for (let i = 0; i < 4; i++) await conn.executeRaw(`INSERT INTO seen (who) SELECT 'mine' FROM pg_sleep(0.02)`);
    await conn.executeRaw('ROLLBACK');
  })],
] as Array<[string, () => Promise<unknown>]>) {
  test(`a transaction in ${name} never takes another client's write with it, also when it starts during a turn`, async () => {
    // The first statement is waiting for the loop when the transaction starts, and the visitor arrives during and after that wait.
    await engine.executeRaw('SELECT 1');
    await engine.executeRaw('SELECT pg_sleep(0.05)');
    const started = new Promise<void>((resolve, reject) => { setTimeout(() => { rolledBack().then(() => resolve(), reject); }, 0); });
    const visitors = [visitorAfter(0), visitorAfter(1), visitorAfter(20)];
    await engine.executeRaw('SELECT 1');
    await Promise.all([started, ...visitors]);
    expect(await saved()).toEqual(['visitor', 'visitor', 'visitor']);
  });
}

test('a bare BEGIN on a shared engine is refused, so no client\'s write can land inside it; an engine outside serve still takes one', async () => {
  for (const sql of ['BEGIN', '/* note */ begin isolation level serializable', 'START TRANSACTION']) {
    expect(await engine.executeRaw(sql).then(() => null, e => e)).toMatchObject({ code: 'pglite_shared_transaction' });
  }
  await engine.executeRaw(`INSERT INTO seen (who) VALUES ('after')`);
  expect(await saved()).toEqual(['after']);
  await outside.executeRaw('BEGIN');
  await outside.executeRaw('ROLLBACK');
});

test('no turn inside a transaction that was open before the engine was shared', async () => {
  const late = new PGLiteEngine();
  await late.connect({ engine: 'pglite' } as never);
  try {
    await late.executeRaw('CREATE TABLE seen (who text)');
    await late.executeRaw('BEGIN');
    shareEventLoop(late);
    const visitor = new Promise<void>((resolve, reject) => {
      setTimeout(() => { late.executeRaw(`INSERT INTO seen (who) VALUES ('visitor')`).then(() => resolve(), reject); }, 1);
    });
    for (let i = 0; i < 4; i++) await late.executeRaw(`INSERT INTO seen (who) SELECT 'mine' FROM pg_sleep(0.02)`);
    await late.executeRaw('ROLLBACK');
    await visitor;
    expect(await late.executeRaw<{ who: string }>('SELECT who FROM seen')).toEqual([{ who: 'visitor' }]);
  } finally { await late.disconnect(); }
});
