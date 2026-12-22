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

test('no turn inside a transaction its caller opened: another client\'s write is not rolled back with it', async () => {
  const visitor = new Promise<void>((resolve, reject) => {
    setTimeout(() => { engine.executeRaw(`INSERT INTO seen (who) VALUES ('visitor')`).then(() => resolve(), reject); }, 1);
  });
  await engine.executeRaw('BEGIN');
  for (let i = 0; i < 4; i++) await engine.executeRaw(`INSERT INTO seen (who) SELECT 'mine' FROM pg_sleep(0.02)`);
  await engine.executeRaw('ROLLBACK');
  await visitor;
  expect((await engine.executeRaw<{ who: string }>('SELECT who FROM seen')).map(r => r.who)).toEqual(['visitor']);
});

test('no turn just before a caller\'s BEGIN: another client\'s write cannot queue behind it, inside that transaction', async () => {
  await engine.executeRaw('SELECT 1');
  await engine.executeRaw('SELECT pg_sleep(0.05)');
  const visitor = new Promise<void>((resolve, reject) => {
    setTimeout(() => { engine.executeRaw(`INSERT INTO seen (who) VALUES ('visitor')`).then(() => resolve(), reject); }, 0);
  });
  await engine.executeRaw('BEGIN');
  await engine.executeRaw(`INSERT INTO seen (who) VALUES ('mine')`);
  await engine.executeRaw('ROLLBACK');
  await visitor;
  expect((await engine.executeRaw<{ who: string }>('SELECT who FROM seen')).map(r => r.who)).toEqual(['visitor']);
});
