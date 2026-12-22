/** Test harness for the shadow follow producer: a wrapped engine whose invalidation batches land in an array. */
import type { BrainEngine } from '../../src/core/engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { mergeItems, nextSeq, type Invalidation, type InvalidationBatch, type InvalidationSink } from '../../src/shadow/invalidations.ts';
import { wrapShadowEngine, type ShadowSink } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { WRITE_MAP } from '../../src/core/engine-write-map.ts';
import { withStoredSlug } from '../../src/core/utils.ts';

export interface FollowHarness<E extends BrainEngine> {
  engine: E;
  batches: InvalidationBatch[];
  /** The page-id reads the producer ran on the primary (internal engine SQL is not counted). */
  rawCalls: string[];
  setShadowActive(on: boolean): void;
}

const PRE_READ_MARK = '/* shadow-follow page-id read */';
const restorers: Array<() => void> = [];
/** Undoes every probe the harness installed; call from beforeEach. */
export function restoreFollowProbes(): void { for (const undo of restorers.splice(0).reverse()) undo(); }

/**
 * A sink that publishes to `publish` and takes seats like the follower (`pend`): a write that reads page ids after its call publishes once that read is done,
 * after its caller already has the result. `settled()` resolves once every seat taken so far is filled. A seat filled with nothing publishes nothing.
 */
export function pendingSink(publish: (batch: InvalidationBatch) => void): InvalidationSink & { settled(): Promise<void> } {
  const open = new Set<Promise<void>>();
  return {
    publish,
    pend: () => {
      let done!: () => void;
      const seat = new Promise<void>((resolve) => { done = resolve; });
      open.add(seat);
      const seq = nextSeq();
      let filled = false;
      return (items: readonly Invalidation[], committedAt: number) => {
        if (filled) return;
        filled = true;
        open.delete(seat);
        done();
        if (items.length) publish({ seq, committed_at: committedAt, items: mergeItems(items) });
      };
    },
    async settled() { while (open.size) await Promise.all([...open]); },
  };
}

const isThenable = (value: unknown): value is Promise<unknown> => !!value && typeof (value as { then?: unknown }).then === 'function';

/**
 * Wraps `primary` with follow on. `failRawWith` makes every page-id read throw. The returned engine resolves (or rejects) a call only once every write it
 * sent has published (`pendingSink`), so a test reads the batches right after it awaits the call.
 */
export function followHarness<E extends BrainEngine>(primary: E, opts: { failRawWith?: Error; publish?: (batch: InvalidationBatch) => void; /** Sent in place of every page-id read (a statement that fails on the database after a while). */ preReadSql?: string } = {}): FollowHarness<E> {
  const batches: InvalidationBatch[] = [];
  const rawCalls: string[] = [];
  let active = true;
  // Count (or fail) executeRaw on the primary itself; a Proxy or Object.create copy of a PGLite engine hangs its page lock.
  const original = primary.executeRaw;
  (primary as { executeRaw: unknown }).executeRaw = function (this: unknown, sql: string, ...rest: unknown[]) {
    if (!sql.startsWith(PRE_READ_MARK)) return (original as (...a: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
    rawCalls.push(sql);
    if (opts.failRawWith) return Promise.reject(opts.failRawWith);
    if (opts.preReadSql) return (original as (...a: unknown[]) => Promise<unknown>).call(this, opts.preReadSql);
    return (original as (...a: unknown[]) => Promise<unknown>).call(this, sql, ...rest);
  };
  restorers.push(() => { (primary as { executeRaw: unknown }).executeRaw = original; });
  const sink: ShadowSink = { counters: newMirrorCounters(), offer: () => {}, active: () => active };
  const follow = pendingSink(opts.publish ?? ((batch) => { batches.push(batch); }));
  const wrapped = wrapShadowEngine(primary, sink, { sampleRate: 0, follow: { sink: follow } });
  const engine = new Proxy(wrapped, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const out = value.apply(target, args);
        return isThenable(out) ? out.then(async (r) => { await follow.settled(); return r; }, async (e) => { await follow.settled(); throw e; }) : out;
      };
    },
  });
  return { engine, batches, rawCalls, setShadowActive: (on) => { active = on; } };
}

export const PAGE = (title: string) => ({ type: 'person' as const, title, compiled_truth: `${title} body.`, timeline: '' });

/**
 * A write member whose pre-read selects a column that does not exist, so the pre-read query would fail. Run it inside a
 * transaction after a real write: the transaction must still commit and the batch must carry a relation-level item for the
 * member's table (`pre_read_busy`: inside a transaction no pre-read runs).
 */
export async function failedPreReadKeepsTransaction(primary: BrainEngine): Promise<void> {
  const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
  proto.testBadPreRead = async () => undefined;
  WRITE_MAP.testBadPreRead = { tables: ['pages'], plan: () => [{ relation: 'pages', sel: { no_such_column: '1' }, del: true }] };
  restorers.push(() => { delete proto.testBadPreRead; delete WRITE_MAP.testBadPreRead; });
  const h = followHarness(primary);
  await h.engine.transaction(async (tx) => {
    await tx.putPage('people/savepoint', PAGE('Savepoint'));
    await (tx as unknown as { testBadPreRead(): Promise<void> }).testBadPreRead();
    await tx.addTag('people/savepoint', 'after');
  });
  if (!(await primary.getPage('people/savepoint'))) throw new Error('the transaction did not commit');
  if (!(await primary.getTags('people/savepoint')).includes('after')) throw new Error('the write after the failed pre-read was lost');
  const items = h.batches.flatMap((b) => b.items);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'pages' && i.reason === 'pre_read_busy')) throw new Error(`no relation-level item: ${JSON.stringify(items)}`);
}

/**
 * The same failing pre-read, sent while sibling writes of the same transaction are in flight (how a pipelined import or put_page
 * sends its statements together): a shadow read must not undo any of them, and inside a transaction none runs. Every sibling call resolves,
 * so a sibling write missing after the commit is a primary write the shadow rolled back.
 */
export async function failedPreReadKeepsSiblingWrites(primary: BrainEngine): Promise<void> {
  const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
  proto.testBadPreRead = async () => undefined;
  WRITE_MAP.testBadPreRead = { tables: ['pages'], plan: () => [{ relation: 'pages', sel: { slug: 'people/sibling' }, del: true }] };
  restorers.push(() => { delete proto.testBadPreRead; delete WRITE_MAP.testBadPreRead; });
  const h = followHarness(primary, { preReadSql: 'SELECT 1/(extract(epoch FROM clock_timestamp()) * 0)::int FROM pg_sleep(0.3)' }); // a pre-read that fails on the database once a while has passed (a statement timeout does the same)
  await primary.putPage('people/sibling', PAGE('Sibling'));
  await h.engine.transaction(async (tx) => {
    await Promise.all([
      tx.putPage('people/sibling-two', PAGE('Sibling Two')),
      tx.addTag('people/sibling', 'first'),
      (tx as unknown as { testBadPreRead(): Promise<void> }).testBadPreRead(),
      tx.addTag('people/sibling', 'second'),
      (async () => { // a sibling that sends its next statement once its first one answered, while the pre-read is open (how a pipelined import's chunk and seal statements arrive)
        await tx.executeRaw('SELECT 1');
        await new Promise((r) => setTimeout(r, 50));
        await tx.executeRaw("UPDATE pages SET title = 'Raw Sibling' WHERE slug = 'people/sibling'");
      })(),
    ]);
  });
  const tags = await primary.getTags('people/sibling');
  const lost = [...['first', 'second'].filter((t) => !tags.includes(t)), ...(await primary.getPage('people/sibling-two')) ? [] : ['people/sibling-two'],
    ...((await primary.getPage('people/sibling'))?.title === 'Raw Sibling' ? [] : ['the raw page update'])];
  if (lost.length) throw new Error(`the failed shadow pre-read rolled back sibling writes that reported success: ${lost.join(', ')}`);
  const items = h.batches.flatMap((b) => b.items);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'pages' && i.reason === 'pre_read_busy')) throw new Error(`no relation-level item: ${JSON.stringify(items)}`);
}

/**
 * A followed delete beside a running nested transaction, and a followed write inside it: both commit with no stall, and both are relation-level
 * (`pre_read_busy`), because inside a transaction no pre-read runs and nothing waits for one.
 */
export async function busyPreReadIsRelationLevel(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.putPage('people/busy', PAGE('Busy'));
  await primary.putPage('people/busy-gone', PAGE('Busy Gone'));
  const t0 = Date.now();
  await h.engine.transaction(async (tx) => {
    await Promise.all([
      tx.transaction(async (nested) => { await new Promise((r) => setTimeout(r, 30)); await nested.addTag('people/busy', 'nested'); }),
      tx.deletePage('people/busy-gone'), // inside a transaction a delete reads nothing and is relation-level
    ]);
  });
  const ms = Date.now() - t0;
  if (!(await primary.getTags('people/busy')).includes('nested')) throw new Error('the nested write was lost');
  if (await primary.getPage('people/busy-gone')) throw new Error('the delete did not commit');
  if (ms > 1_500) throw new Error(`the nested write and the waiting delete stalled each other until the bound (${ms} ms)`);
  const items = h.batches.flatMap((b) => b.items);
  for (const relation of ['pages', 'tags']) if (!items.some((i) => i.kind === 'relation' && i.relation === relation && i.reason === 'pre_read_busy')) throw new Error(`no relation-level ${relation} item: ${JSON.stringify(items)}`);
  if (items.some((i) => i.kind === 'rows' && (i.relation === 'pages' || i.relation === 'tags'))) throw new Error(`an in-transaction write was read row by row: ${JSON.stringify(items)}`);
}

/**
 * A callback that throws at once, after starting a slow statement and a followed delete (whose pre-read waits for the statement): the delete is held
 * by the lane, and the transaction's ROLLBACK must wait until it has been sent, so the delete is rolled back with everything else.
 */
export async function syncThrowRollsBackHeldWrite(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.putPage('people/held', PAGE('Held'));
  let pending: Promise<unknown> | undefined;
  let threw = false;
  try {
    await h.engine.transaction(((tx: BrainEngine) => {
      void tx.executeRaw('SELECT pg_sleep(0.2)').catch(() => undefined);
      pending = tx.deletePage('people/held');
      throw new Error('abort');
    }) as never);
  } catch (error) { threw = (error as Error).message === 'abort'; }
  await pending?.catch(() => undefined);
  await new Promise((r) => setTimeout(r, 300));
  if (!threw) throw new Error('the transaction did not report the callback error');
  if (!(await primary.getPage('people/held'))) throw new Error('the held delete committed after the transaction rolled back');
}

/**
 * Follow and write sampling wired together, as production wires them: a sampled page write holds the sampler's gate, and a tag write sent beside it
 * waits there. When it is let go it must not wait for itself (no stall until a bound); it is relation-level at once, as every in-transaction followed write is.
 */
export async function sampledSiblingDoesNotWaitForItself(primary: BrainEngine): Promise<void> {
  const batches: InvalidationBatch[] = [];
  const sampler = createWriteSampler({ rate: 1, active: () => true, send: () => true });
  const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler, follow: { sink: { publish: (b) => { batches.push(b); } } } });
  await primary.putPage('notes/gate', PAGE('Gate'));
  const t0 = Date.now();
  await engine.transaction(async (tx) => { await Promise.all([tx.putPage('notes/gate', PAGE('Gate Updated'), { sourceId: 'default', inline: true } as never), tx.addTag('notes/gate', 'tagged')]); });
  const ms = Date.now() - t0;
  await sampler.settle(2_000);
  const items = batches.flatMap((b) => b.items);
  if (ms > 1_500) throw new Error(`a call waited for itself (${ms} ms): ${JSON.stringify(items)}`);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'tags' && i.reason === 'pre_read_busy')) throw new Error(`the tag write was not relation-level: ${JSON.stringify(items)}`);
  if (!(await primary.getTags('notes/gate')).includes('tagged')) throw new Error('the tag write was lost');
}

/**
 * A followed write the callback starts and does not await (its pre-read runs first): the transaction's COMMIT waits until it has been sent, so
 * it commits as it would without the shadow, never failing on a connection the transaction already gave back.
 */
export async function unawaitedFollowedWriteCommits(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.putPage('people/unawaited', PAGE('Unawaited'));
  const failures: unknown[] = [];
  let pending: Promise<unknown> | undefined;
  await h.engine.transaction(async (tx) => { pending = tx.deletePage('people/unawaited').catch((e) => { failures.push(e); }); });
  await pending;
  if (failures.length) throw new Error(`the followed write failed after the COMMIT: ${String((failures[0] as Error)?.message ?? failures[0])}`);
  if (await primary.getPage('people/unawaited')) throw new Error('the followed delete did not commit');
}

/** A call held behind a slow pre-read, when the callback then fails: the held call is sent before the ROLLBACK, so it is rolled back with the rest. */
export async function heldCallRollsBackWithItsTransaction(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary, { preReadSql: 'SELECT pg_sleep(0.3)' }); // a slow pre-read holds the lane
  await primary.putPage('people/held-delete', PAGE('Held Delete'));
  let pending: Promise<unknown> | undefined;
  let threw = false;
  try {
    await h.engine.transaction(async (tx) => {
      void tx.deletePage('people/held-delete').catch(() => undefined);
      pending = tx.putPage('people/queued', PAGE('Queued')).catch(() => undefined); // held while the pre-read runs
      await new Promise((r) => setTimeout(r, 50));
      throw new Error('abort');
    });
  } catch (error) { threw = (error as Error).message === 'abort'; }
  await pending;
  await new Promise((r) => setTimeout(r, 300));
  if (!threw) throw new Error('the transaction did not report the callback error');
  if (await primary.getPage('people/queued')) throw new Error('the held page write committed after the transaction rolled back');
  if (!(await primary.getPage('people/held-delete'))) throw new Error('the delete committed after the transaction rolled back');
}

/** A write sent while a nested transaction runs waits for it, so the nested rollback cannot undo the outer write. */
export async function outerWriteSurvivesNestedRollback(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.setConfig('test.follow.nested', 'set');
  await h.engine.transaction(async (tx) => {
    await Promise.all([
      tx.transaction(async (nested) => { await nested.getConfig('test.follow.nested'); await new Promise((r) => setTimeout(r, 50)); throw new Error('nested abort'); }).catch(() => undefined),
      tx.unsetConfig('test.follow.nested'),
    ]);
  });
  const [row] = await primary.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'test.follow.nested'");
  const left = row?.value;
  if (left !== null && left !== undefined) throw new Error(`the outer unsetConfig was undone by the nested rollback (value ${JSON.stringify(left)})`);
}

/** A call held behind a pre-read keeps its own caller's context: a write scoped to a page's stored legacy spelling updates that page, never a twin. */
export async function heldCallKeepsItsContext(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary, { preReadSql: 'SELECT pg_sleep(0.1)' });
  await primary.putPage('people/legacy-seed', PAGE('Legacy'));
  await primary.executeRaw("UPDATE pages SET slug='People/Legacy' WHERE slug='people/legacy-seed'");
  await primary.putPage('people/gone', PAGE('Gone'));
  await h.engine.transaction(async (tx) => {
    await Promise.all([
      tx.deletePage('people/gone'), // its pre-read holds the lane
      withStoredSlug('People/Legacy', () => tx.putPage('People/Legacy', PAGE('Legacy Updated'))), // held behind it
    ]);
  });
  const rows = await primary.executeRaw<{ slug: string; title: string }>("SELECT slug, title FROM pages WHERE lower(slug) = 'people/legacy' ORDER BY slug");
  if (JSON.stringify(rows.map((r) => [r.slug, r.title])) !== JSON.stringify([['People/Legacy', 'Legacy Updated']])) throw new Error(`the held write lost its caller's context: ${JSON.stringify(rows)}`);
}

/** A followed write after a nested transaction the callback already awaited commits at once and is relation-level, as every in-transaction followed write is. */
export async function finishedNestedIsNotBusy(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.putPage('people/after-nested', PAGE('After Nested'));
  await h.engine.transaction(async (tx) => {
    await tx.transaction(async (nested) => { await nested.getPage('people/after-nested'); });
    await tx.addTag('people/after-nested', 'next');
  });
  const items = h.batches.flatMap((b) => b.items);
  if (!(await primary.getTags('people/after-nested')).includes('next')) throw new Error('the write after the nested transaction was lost');
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'tags' && i.reason === 'pre_read_busy') || items.some((i) => i.kind === 'rows' && i.relation === 'tags')) throw new Error(`the in-transaction tag write was not relation-level: ${JSON.stringify(items)}`);
}

/** An unawaited followed write inside a nested transaction that then throws stays rolled back with it, and an awaited one inside a nested transaction never waits on that transaction. */
export async function nestedFollowedWritesStayInTheirSavepoint(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.setConfig('test.follow.rollback', 'keep');
  await primary.setConfig('test.follow.awaited', 'drop');
  let pending: Promise<unknown> | undefined;
  const t0 = Date.now();
  await h.engine.transaction(async (tx) => {
    await tx.transaction(async (inner) => { pending = inner.unsetConfig('test.follow.rollback').catch(() => undefined); throw new Error('abort'); }).catch(() => undefined);
    await pending;
    await tx.transaction(async (inner) => { await inner.unsetConfig('test.follow.awaited'); });
  });
  const ms = Date.now() - t0;
  const value = async (key: string) => (await primary.executeRaw<{ value: string }>('SELECT value FROM config WHERE key = $1', [key]))[0]?.value;
  if ((await value('test.follow.rollback')) !== 'keep') throw new Error('the unawaited write escaped its nested rollback');
  if ((await value('test.follow.awaited')) !== undefined) throw new Error('the awaited nested write did not commit');
  if (ms > 1_500) throw new Error(`a write inside a nested transaction waited on that transaction (${ms} ms)`);
}

/** Writes keep their submission order while a sibling nested transaction runs: an unset sent before a set of the same key never lands after it. */
export async function writesKeepOrderBesideNestedTransaction(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.setConfig('test.follow.order', 'first');
  let release!: () => void; const latch = new Promise<void>((r) => { release = r; });
  await h.engine.transaction(async (tx) => {
    const sibling = tx.transaction(async (nested) => { await latch; await nested.getConfig('test.follow.order'); });
    const unset = tx.unsetConfig('test.follow.order');
    await new Promise((r) => setTimeout(r, 20));
    const set = tx.setConfig('test.follow.order', 'replacement');
    setTimeout(release, 50);
    await Promise.all([sibling, unset, set]);
  });
  const [row] = await primary.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'test.follow.order'");
  if (row?.value !== 'replacement') throw new Error(`the unset landed after the later set (value ${JSON.stringify(row?.value)})`);
}

/**
 * A statement sent straight to the transaction's driver handle (`tx.sql` on Postgres, `tx.db` on PGLite) while a sibling's shadow pre-read fails:
 * the failed read must not undo it, and the follower must see its table, as it does for the same statement sent through `executeRaw`.
 */
export async function driverWriteSurvivesFailedPreRead(primary: BrainEngine): Promise<void> {
  const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
  proto.testBadPreRead = async () => undefined;
  // The failing pre-read is on another table, so the follower's pages item can only come from the driver writes (items on one table merge).
  WRITE_MAP.testBadPreRead = { tables: ['tags'], plan: () => [{ relation: 'tags', sel: { tag: 'driver' }, del: true }] };
  restorers.push(() => { delete proto.testBadPreRead; delete WRITE_MAP.testBadPreRead; });
  const h = followHarness(primary, { preReadSql: 'SELECT 1/(extract(epoch FROM clock_timestamp()) * 0)::int FROM pg_sleep(0.3)' });
  await primary.putPage('people/driver', PAGE('Driver'));
  await primary.putPage('people/driver-two', PAGE('Driver Two'));
  await h.engine.transaction(async (tx) => {
    const driver = (tx as unknown as { sql?: any; db?: any });
    const send = (text: string): Promise<unknown> => (primary.kind === 'postgres' ? driver.sql.unsafe(text) : driver.db.query(text));
    await Promise.all([
      (tx as unknown as { testBadPreRead(): Promise<void> }).testBadPreRead(),
      (async () => { // sent once the pre-read has opened its savepoint
        await new Promise((r) => setTimeout(r, 50));
        await send("UPDATE pages SET title = 'Driver Write' WHERE slug = 'people/driver'");
      })(),
      (async () => {
        await new Promise((r) => setTimeout(r, 60));
        if (primary.kind === 'postgres') await driver.sql`UPDATE pages SET title = ${'Tagged Write'} WHERE slug = ${'people/driver-two'}`;
        else await driver.db.query('UPDATE pages SET title = $1 WHERE slug = $2', ['Tagged Write', 'people/driver-two']);
      })(),
    ]);
  });
  const lost = [
    ...((await primary.getPage('people/driver'))?.title === 'Driver Write' ? [] : ['the driver page update']),
    ...((await primary.getPage('people/driver-two'))?.title === 'Tagged Write' ? [] : ['the parameterized driver update']),
  ];
  if (lost.length) throw new Error(`the failed shadow pre-read rolled back driver writes that reported success: ${lost.join(', ')}`);
  const items = h.batches.flatMap((b) => b.items);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'pages' && i.reason === 'raw_sql')) throw new Error(`the follower did not see the driver writes: ${JSON.stringify(items)}`);
}

/**
 * Postgres only: a postgres.js query built as a fragment of another query (sql`... ${sql`slug = ${v}`}`) is never sent on its own through the driver
 * handle's wrapping, a query keeps its own members (`.values()`), and the follower still sees the statement.
 */
export async function driverFragmentStaysAFragment(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  await primary.putPage('people/fragment', PAGE('Fragment'));
  let values: unknown;
  await h.engine.transaction(async (tx) => {
    const sql = (tx as unknown as { sql: any }).sql;
    await sql`UPDATE pages SET title = ${'Fragment Write'} WHERE ${sql`slug = ${'people/fragment'}`}`;
    values = await sql`SELECT title FROM pages WHERE slug = ${'people/fragment'}`.values();
  });
  if ((await primary.getPage('people/fragment'))?.title !== 'Fragment Write') throw new Error('the update built from a fragment did not land');
  if (JSON.stringify(values) !== JSON.stringify([['Fragment Write']])) throw new Error(`.values() lost its row shape: ${JSON.stringify(values)}`);
  const items = h.batches.flatMap((b) => b.items);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'pages' && i.reason === 'raw_sql')) throw new Error(`the follower did not see the update: ${JSON.stringify(items)}`);
}

/**
 * Postgres only: a driver statement whose write target or write comes from a structural interpolation (an identifier
 * `sql('pages')`, a column builder `sql({...})`, or a query fragment holding the write itself) is seen by the follower
 * as the statement postgres.js sends, never as a read.
 */
export async function driverStructuralWriteIsSeen(primary: BrainEngine): Promise<void> {
  await primary.putPage('people/structural', PAGE('Structural'));
  const pageId = Number((await primary.getPage('people/structural'))!.id);
  const cases: Array<[string, (sql: any) => Promise<unknown>]> = [
    ['an identifier as the UPDATE target', (sql) => sql`UPDATE ${sql('pages')} SET title = ${'Identifier Write'} WHERE slug = ${'people/structural'}`],
    ['a column builder in the INSERT', (sql) => sql`INSERT INTO ${sql('tags')} ${sql({ page_id: pageId, tag: 'builder' }, 'page_id', 'tag')} ON CONFLICT DO NOTHING`],
    ['a modifying CTE given as a fragment', (sql) => sql`WITH w AS (${sql`UPDATE pages SET title = ${'Cte Write'} WHERE slug = ${'people/structural'} RETURNING id`}) SELECT count(*) FROM w`],
  ];
  const missed: string[] = [];
  for (const [name, run] of cases) {
    const h = followHarness(primary);
    await h.engine.transaction(async (tx) => { await run((tx as unknown as { sql: any }).sql); });
    const items = h.batches.flatMap((b) => b.items);
    const relation = name.includes('INSERT') ? 'tags' : 'pages';
    if (!items.some((i) => i.kind === 'invalid' || (i.kind === 'relation' && i.relation === relation))) missed.push(`${name}: ${JSON.stringify(items)}`);
    restoreFollowProbes();
  }
  if ((await primary.getPage('people/structural'))?.title !== 'Cte Write') throw new Error('the structural driver writes did not land');
  if (!(await primary.getTags('people/structural')).includes('builder')) throw new Error('the builder insert did not land');
  if (missed.length) throw new Error(`the follower read a driver write as a read:\n${missed.join('\n')}`);
}

/** Postgres only: a driver helper with its own properties (`sql.typed.bigint`, `sql.types.bigint`) keeps them through the shadow's view of the handle. */
export async function driverHelpersKeepTheirProperties(primary: BrainEngine): Promise<void> {
  const h = followHarness(primary);
  const got = await h.engine.transaction(async (tx) => {
    const sql = (tx as unknown as { sql: any }).sql;
    const [a] = await sql`SELECT ${sql.typed.bigint(1n)}::bigint AS n`;
    const [b] = await sql`SELECT ${sql.types.bigint(2n)}::bigint AS n`;
    return [a.n, b.n];
  });
  if (JSON.stringify(got.map(String)) !== JSON.stringify(['1', '2'])) throw new Error(`typed helpers returned ${got.map(String)}`);
}

/** PGLite only: a write sent with the transaction handle's tagged template (`tx.db.sql`) is seen by the follower. */
export async function pgliteTemplateWriteIsSeen(primary: BrainEngine): Promise<void> {
  await primary.putPage('people/template', PAGE('Template'));
  const h = followHarness(primary);
  await h.engine.transaction(async (tx) => {
    const db = (tx as unknown as { db: any }).db;
    await db.sql`UPDATE pages SET title = ${'Template Write'} WHERE slug = ${'people/template'}`;
  });
  if ((await primary.getPage('people/template'))?.title !== 'Template Write') throw new Error('the template write did not land');
  const items = h.batches.flatMap((b) => b.items);
  if (!items.some((i) => i.kind === 'relation' && i.relation === 'pages' && i.reason === 'raw_sql')) throw new Error(`the follower did not see the template write: ${JSON.stringify(items)}`);
}

/**
 * A nested transaction that is still open while its enclosing transaction sends an outer write and then waits on a later outer call: the committed
 * result is the one the same calls give with shadow off. The engine holds the outer calls until the nested transaction ends (page-state/transactions.ts),
 * so the nested transaction ends on its own (a timer), never by waiting for an outer call: that pattern hangs and is unsupported. Two cases: the nested
 * transaction rolls back (the outer delete must survive it) and it commits while a later outer write follows the delete (it must not overtake it).
 */
export async function nestedBesideHeldOuterCallsMatchesShadowOff(primary: BrainEngine): Promise<void> {
  const rolledBack = async (eng: BrainEngine) => {
    await primary.setConfig('test.follow.trapped', 'present');
    let opened!: () => void; const nestedOpen = new Promise<void>((r) => { opened = r; });
    await eng.transaction(async (tx) => {
      const nested = tx.transaction(async (inner) => { await inner.executeRaw('SELECT 1'); opened(); await new Promise((r) => setTimeout(r, 50)); throw new Error('nested rollback'); })
        .catch((e: Error) => { if (e.message !== 'nested rollback') throw e; });
      await nestedOpen;
      const write = tx.unsetConfig('test.follow.trapped');
      await tx.executeRaw('SELECT 1'); // a later outer call, held until the nested transaction has rolled back
      await write;
      await nested;
    });
    return (await primary.getConfig('test.follow.trapped')) ?? 'none';
  };
  // The same delete sent on the transaction's driver handle (shadow mode wraps that handle's queries itself).
  const driverDelete = async (eng: BrainEngine) => {
    await primary.setConfig('test.follow.driver', 'present');
    let opened!: () => void; const nestedOpen = new Promise<void>((r) => { opened = r; });
    await eng.transaction(async (tx) => {
      const nested = tx.transaction(async (inner) => { await inner.executeRaw('SELECT 1'); opened(); await new Promise((r) => setTimeout(r, 50)); throw new Error('nested rollback'); })
        .catch((e: Error) => { if (e.message !== 'nested rollback') throw e; });
      await nestedOpen;
      const handle = tx as unknown as { sql?: { unsafe(text: string, params: unknown[]): Promise<unknown> }; db?: { query(text: string, params: unknown[]): Promise<unknown> } };
      const text = "DELETE FROM config WHERE key = $1";
      const write = handle.sql ? handle.sql.unsafe(text, ['test.follow.driver']) : handle.db!.query(text, ['test.follow.driver']);
      await write;
      await nested;
    });
    return (await primary.getConfig('test.follow.driver')) ?? 'none';
  };
  const overtaken = async (eng: BrainEngine) => {
    await primary.setConfig('test.follow.order', 'original');
    let opened!: () => void; const nestedOpen = new Promise<void>((r) => { opened = r; });
    await eng.transaction(async (tx) => {
      const nested = tx.transaction(async (inner) => { await inner.executeRaw('SELECT 1'); opened(); await new Promise((r) => setTimeout(r, 50)); });
      await nestedOpen;
      const unset = tx.unsetConfig('test.follow.order');
      await tx.setConfig('test.follow.order', 'replacement'); // a later outer write, held with the unset until the nested transaction ends
      await Promise.all([nested, unset]);
    });
    return (await primary.getConfig('test.follow.order')) ?? 'none';
  };
  const wrong: string[] = [];
  for (const [name, run, expected] of [['a nested rollback beside an outer delete', rolledBack, 'none'], ['a nested rollback beside a driver-handle delete', driverDelete, 'none'], ['a later outer write', overtaken, 'replacement']] as const) {
    const off = await run(primary);
    const on = await run(followHarness(primary).engine);
    if (on !== off) wrong.push(`${name}: '${on}' with shadow on, '${off}' with shadow off`);
    else if (off !== expected) wrong.push(`${name}: '${off}' committed with shadow on and off, expected '${expected}'`);
  }
  if (wrong.length) throw new Error(`shadow mode changed what a transaction committed: ${wrong.join('; ')}`);
}

/** Postgres only: a driver query started with `.execute()` or `.forEach()` waits behind a shadow pre-read like an awaited one, so the pre-read's failed savepoint never undoes it. */
export async function driverNativeExecutionWaitsForPreRead(primary: BrainEngine): Promise<void> {
  const proto = Object.getPrototypeOf(primary) as Record<string, unknown>;
  proto.testBadPreRead = async () => undefined;
  WRITE_MAP.testBadPreRead = { tables: ['tags'], plan: () => [{ relation: 'tags', sel: { tag: 'driver' }, del: true }] };
  restorers.push(() => { delete proto.testBadPreRead; delete WRITE_MAP.testBadPreRead; });
  const h = followHarness(primary, { preReadSql: 'SELECT 1/(extract(epoch FROM clock_timestamp()) * 0)::int FROM pg_sleep(0.3)' });
  await primary.putPage('people/execute', PAGE('Execute'));
  await primary.putPage('people/for-each', PAGE('For Each'));
  await h.engine.transaction(async (tx) => {
    const sql = (tx as unknown as { sql: any }).sql;
    await Promise.all([
      (tx as unknown as { testBadPreRead(): Promise<void> }).testBadPreRead(),
      (async () => { await new Promise((r) => setTimeout(r, 50)); await sql.unsafe("UPDATE pages SET title = 'Execute Write' WHERE slug = 'people/execute'").execute(); })(),
      (async () => { await new Promise((r) => setTimeout(r, 60)); await sql`UPDATE pages SET title = ${'For Each Write'} WHERE slug = ${'people/for-each'} RETURNING id`.forEach(() => undefined); })(),
    ]);
  });
  const lost = [
    ...((await primary.getPage('people/execute'))?.title === 'Execute Write' ? [] : ['the .execute() update']),
    ...((await primary.getPage('people/for-each'))?.title === 'For Each Write' ? [] : ['the .forEach() update']),
  ];
  if (lost.length) throw new Error(`a driver query started without an await crossed the pre-read hold and was rolled back: ${lost.join(', ')}`);
}

/**
 * Postgres only: driver queries keep their native contract with shadow on: a query started with `.then()` lands before one started after it with
 * `.execute()`, a cursor that ends releases its transaction at once, a described write writes nothing and publishes nothing, and a cancelled query
 * that waited behind a pre-read rejects only to its caller (no unhandled rejection).
 */
export async function driverQueriesKeepTheirContract(primary: BrainEngine): Promise<void> {
  const problems: string[] = [];
  await primary.setConfig('test.follow.native', 'original');
  const value = async () => (await primary.executeRaw<{ value: string }>("SELECT value FROM config WHERE key = 'test.follow.native'"))[0]?.value;
  const unseeded = wrapShadowEngine(primary, { counters: newMirrorCounters(), active: () => true, offer: () => undefined }, { sampleRate: 1, onCommittedWrite: () => undefined });
  for (const [mode, engine] of [['unseeded shadow', unseeded], ['follow', followHarness(primary).engine]] as const) {
    await engine.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: any }).sql;
      const first = sql.unsafe("UPDATE config SET value = 'first' WHERE key = 'test.follow.native'").then(() => undefined);
      const second = sql.unsafe("UPDATE config SET value = 'second' WHERE key = 'test.follow.native'").execute();
      await Promise.all([first, second]);
    });
    if ((await value()) !== 'second') problems.push(`${mode}: a .then() write landed after the .execute() write made after it`);
    await primary.setConfig('test.follow.native', 'original');
  }
  const h = followHarness(primary);
  const t0 = Date.now();
  await h.engine.transaction(async (tx) => { for await (const _rows of (tx as unknown as { sql: any }).sql`SELECT 1 WHERE false`.cursor(2)) { /* none */ } });
  if (Date.now() - t0 > 1_000) problems.push(`an ended cursor held its transaction open for ${Date.now() - t0} ms`);
  const before = h.batches.length;
  await h.engine.transaction(async (tx) => { await (tx as unknown as { sql: any }).sql.unsafe("UPDATE config SET value = 'described' WHERE key = 'test.follow.native'").describe(); });
  if ((await value()) !== 'original') problems.push('a described write changed the row');
  const described = h.batches.slice(before).flatMap((b) => b.items);
  if (described.length) problems.push(`a described write published ${JSON.stringify(described)}`);
  restoreFollowProbes();
  const slow = followHarness(primary, { preReadSql: 'SELECT pg_sleep(0.3)' });
  await primary.putPage('people/cancel', PAGE('Cancel'));
  const unhandled: unknown[] = [];
  const onUnhandled = (e: unknown): void => { unhandled.push((e as { code?: unknown })?.code ?? e); };
  process.on('unhandledRejection', onUnhandled);
  try {
    let caught: unknown;
    // postgres.js fails a transaction in which a statement rejected, a cancelled one included: the transaction rejects with the same error.
    const ended = await slow.engine.transaction(async (tx) => {
      const busy = tx.deletePage('people/cancel'); // its pre-read holds the lane
      await new Promise((r) => setTimeout(r, 50));
      const q = (tx as unknown as { sql: any }).sql.unsafe('SELECT 1');
      const handled = q.catch((e: { code?: unknown }) => e.code);
      await q.cancel();
      caught = await handled;
      await busy;
    }).then(() => 'committed', (e: { code?: unknown }) => e.code);
    await new Promise((r) => setTimeout(r, 50));
    if (caught !== '57014') problems.push(`the cancelled query did not reject to its caller (${String(caught)})`);
    if (ended !== '57014') problems.push(`the transaction did not end with the cancelled query's error (${String(ended)})`);
    if (unhandled.length) problems.push(`the cancelled query raised an unhandled rejection: ${JSON.stringify(unhandled)}`);
  } finally { process.off('unhandledRejection', onUnhandled); }
  if (problems.length) throw new Error(problems.join('\n'));
}
