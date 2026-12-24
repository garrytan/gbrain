/**
 * #12377: a call made of many PGLite statements never returned to the event loop, so `gbrain serve` read no other
 * client and answered no /health until it ended. PGLite only: the Postgres driver waits on a socket between statements.
 *
 * Every assertion is about which statement ran first, never about wall-clock time.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { shareEventLoop, withoutEventLoopTurns } from '../src/core/pglite-event-loop.ts';
import { createReadOnlyEngine } from '../src/core/read-only-engine.ts';

let engine: PGLiteEngine;
let wrapped: PGLiteEngine;
let outside: PGLiteEngine;
let late: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  wrapped = new PGLiteEngine();
  outside = new PGLiteEngine();
  late = new PGLiteEngine();
  for (const e of [engine, wrapped, outside, late]) await e.connect({ engine: 'pglite' } as never);
  await engine.executeRaw('CREATE TABLE seen (who text, n serial)');
  shareEventLoop(engine);
  shareEventLoop(createReadOnlyEngine(wrapped, 'test'));
});
afterAll(async () => { for (const e of [engine, wrapped, outside, late]) await e.disconnect(); });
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

test('a memory hook is answered without turns, until its own client timeout has passed', async () => {
  expect(await withoutEventLoopTurns(createReadOnlyEngine(engine, 'test'), 60_000, () => longCallWithVisitor(engine))).toEqual(['long call', 'visitor']);
  expect(await withoutEventLoopTurns(engine, 0, () => longCallWithVisitor(engine))).toEqual(['visitor', 'long call']);
  expect(await longCallWithVisitor(engine)).toEqual(['visitor', 'long call']);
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

const opens: Array<[string, (on: PGLiteEngine) => Promise<unknown>]> = [
  ['executeRaw', on => on.executeRaw('BEGIN')],
  ['executeRaw after a comment', on => on.executeRaw('/* note */ begin isolation level serializable')],
  ['exec', on => on.db.exec('START TRANSACTION')],
  ['exec with BEGIN last', on => on.db.exec('SELECT 1; BEGIN')],
  ['a migration with BEGIN last', on => on.runMigration(0, 'SELECT 1; START TRANSACTION')],
  ['the sql tag', on => on.db.sql`BEGIN`],
];
for (const [name, open] of opens) {
  test(`a call that leaves a transaction open on a shared engine is refused and takes no other client's write with it: ${name}`, async () => {
    await engine.executeRaw('SELECT 1');
    await engine.executeRaw('SELECT pg_sleep(0.05)');
    const opened = new Promise<unknown>(resolve => { setTimeout(() => { open(engine).then(() => 'opened', e => e).then(resolve); }, 0); });
    const visitors = [visitorAfter(0), visitorAfter(1)];
    await engine.executeRaw('SELECT 1');
    expect(await opened).toMatchObject({ code: 'pglite_shared_transaction' });
    await Promise.all(visitors);
    await engine.executeRaw('ROLLBACK');
    expect(await saved()).toEqual(['visitor', 'visitor']);
    expect(await open(outside).then(() => 'opened', e => e)).toBe('opened');
    await outside.executeRaw('ROLLBACK');
  });
}

test('a call that opens a transaction and then fails keeps its own error, and nothing stays open on a shared engine', async () => {
  const error = await engine.db.exec(`BEGIN; INSERT INTO seen (who) VALUES ('mine'); SELECT * FROM missing_table`).then(() => null, e => e);
  expect(error).toMatchObject({ code: '42P01' });
  await engine.executeRaw(`INSERT INTO seen (who) VALUES ('after')`);
  await engine.executeRaw('ROLLBACK');
  expect(await saved()).toEqual(['after']);
});

test('a whole transaction in one call still commits on a shared engine', async () => {
  await engine.db.exec(`BEGIN; INSERT INTO seen (who) VALUES ('whole'); COMMIT`);
  expect(await saved()).toEqual(['whole']);
});

test('no turn inside a transaction that was open before the engine was shared', async () => {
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
});
