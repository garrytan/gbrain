/**
 * Postgres twin of test/shadow-follow-producer.test.ts: the follow producer (src/shadow/follow.ts) over a real
 * Postgres primary, where the pre-reads run as typed parameterised queries and a transaction is a real BEGIN/COMMIT.
 *
 * Protects: a committed transaction publishes one batch after COMMIT; a rolled-back one and a rolled-back savepoint
 * publish nothing for the undone work; a delete carries the keys of the rows it removed; raw SQL write targets reach
 * the batch; a failed write publishes relation-level.
 * Regression it catches: a pre-read query Postgres rejects (the item silently degrades to relation-level), and a
 * batch published before the commit lands.
 * Needs DATABASE_URL; skips without it.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { Invalidation } from '../../src/shadow/invalidations.ts';
import { hasDatabase } from './helpers.ts';
import { samplePostgresWritesForTests } from '../../src/shadow/write-capture.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { publicationConcurrency, tryAcquirePublicationCapacity } from '../../src/core/persistence/pool-capacity.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import { busyPreReadIsRelationLevel, driverFragmentStaysAFragment, driverNativeExecutionWaitsForPreRead, driverQueriesKeepTheirContract, nestedThatWaitsForALaterCallMatchesShadowOff, driverHelpersKeepTheirProperties, driverStructuralWriteIsSeen, driverWriteSurvivesFailedPreRead, writesKeepOrderBesideNestedTransaction, nestedFollowedWritesStayInTheirSavepoint, finishedNestedIsNotBusy, heldCallKeepsItsContext, heldCallRollsBackWithItsTransaction, outerWriteSurvivesNestedRollback, sampledSiblingDoesNotWaitForItself, unawaitedFollowedWriteCommits, syncThrowRollsBackHeldWrite, failedPreReadKeepsSiblingWrites, failedPreReadKeepsTransaction, followHarness, PAGE, restoreFollowProbes } from '../helpers/follow-producer.ts';
// These cases test the Postgres write comparison itself, which ships off (POSTGRES_SAMPLING_OFF); the switch is put back after this file.
beforeAll(() => samplePostgresWritesForTests(true));
afterAll(() => samplePostgresWritesForTests(false));

const d = hasDatabase() ? describe : describe.skip;

let template: Awaited<ReturnType<typeof persistencePostgresTemplate>>;
let engine: PostgresEngine;
let close: () => Promise<void>;

const rows = (items: Invalidation[], relation: string) => items.filter((i) => i.kind === 'rows' && i.relation === relation) as Extract<Invalidation, { kind: 'rows' }>[];

d('shadow follow producer on Postgres', () => {
  beforeAll(async () => { template = await persistencePostgresTemplate(process.env.DATABASE_URL!); }, 120_000);
  afterAll(async () => { await template.dispose(); });
  beforeEach(async () => { ({ engine, close } = await template.clone()); }, 60_000);
  afterEach(async () => { restoreFollowProbes(); await close(); });

  test('a transaction publishes one batch after commit with the rows and tables it touched', async () => {
    const h = followHarness(engine);
    let inside = -1;
    await h.engine.transaction(async (tx) => {
      await tx.putPage('people/alice', PAGE('Alice'));
      await tx.putPage('companies/acme', PAGE('Acme'));
      await tx.addLink('people/alice', 'companies/acme', 'works at', 'works_at');
      await tx.addTag('people/alice', 'team');
      await tx.insertFact({ fact: 'Alice likes tea', entity_slug: 'people/alice', source: 'mcp:remember' }, { source_id: 'default' });
      inside = h.batches.length;
    });
    expect(inside).toBe(0);
    expect(h.batches).toHaveLength(1);
    const items = h.batches[0]!.items;
    // Inside a transaction no pre-read runs: a link or tag write (its selector names a page) is relation-level, and so is pages. The batch
    // then goes whole, so the fact is relation-level too.
    for (const relation of ['pages', 'links', 'tags', 'facts']) {
      expect(rows(items, relation)).toEqual([]);
      expect(items).toContainEqual({ kind: 'relation', relation, reason: 'pre_read_busy' });
    }
    expect(items.filter((i) => i.kind === 'invalid')).toEqual([]);
  }, 60_000);

  test('a transaction whose writes need no pre-read keeps its row items', async () => {
    const h = followHarness(engine);
    await engine.putPage('people/alice', PAGE('Alice'));
    await h.engine.transaction(async (tx) => {
      await tx.insertFact({ fact: 'Alice likes tea', entity_slug: 'people/alice', source: 'mcp:remember' }, { source_id: 'default' });
    });
    expect(h.batches).toHaveLength(1);
    expect(rows(h.batches[0]!.items, 'facts')).toHaveLength(1);
    expect(h.batches[0]!.items.filter((i) => i.kind === 'relation' && i.reason === 'pre_read_busy')).toEqual([]);
  }, 60_000);

  test('a transaction\'s sql handle keys the publication counter the same with shadow on as off', async () => {
    // pool-capacity.ts ordinaryPool keys an in-process counter on tx.sql, which shadow mode replaces with a view inside a
    // transaction. The view must be one object per transaction and pass options through, or the counter splits.
    const measure = (e: BrainEngine) => e.transaction(async (tx) => {
      const sql = (tx as unknown as { sql: unknown }).sql;
      const held: Array<() => void> = [];
      for (let release = tryAcquirePublicationCapacity(tx); release && held.length < 20; release = tryAcquirePublicationCapacity(tx)) held.push(release);
      let nestedShares = true;
      await tx.transaction(async (inner) => { nestedShares = (inner as unknown as { sql: unknown }).sql === sql; });
      held.forEach((release) => release());
      return { stable: (tx as unknown as { sql: unknown }).sql === sql, concurrency: publicationConcurrency(tx), acquired: held.length, nestedShares };
    });
    const off = await measure(engine);
    const on = await measure(followHarness(engine).engine);
    expect(off.acquired).toBeGreaterThan(0);
    expect(on).toEqual(off);
  }, 60_000);
  test('a failed pre-read does not abort the transaction around it', async () => { await failedPreReadKeepsTransaction(engine); }, 60_000);
  test('a failed pre-read does not undo sibling writes of the transaction that were in flight around it (pipelined)', async () => { await failedPreReadKeepsSiblingWrites(engine); }, 60_000);
  test('a pre-read waits for a running nested transaction, whose own followed write never waits for it: both commit with no stall', async () => { await busyPreReadIsRelationLevel(engine); }, 60_000);
  test('a callback that throws at once rolls back the write a pre-read held (it is sent before the ROLLBACK)', async () => { await syncThrowRollsBackHeldWrite(engine); }, 60_000);
  test('with write sampling on too, a call the sampler held does not wait for itself when it is let go', async () => { await sampledSiblingDoesNotWaitForItself(engine); }, 60_000);
  test('a followed write the callback did not await is sent before the COMMIT and commits', async () => { await unawaitedFollowedWriteCommits(engine); }, 60_000);
  test('followed writes inside a nested transaction stay in its savepoint and never wait on it', async () => { await nestedFollowedWritesStayInTheirSavepoint(engine); }, 60_000);
  test('writes keep their submission order beside a running nested transaction', async () => { await writesKeepOrderBesideNestedTransaction(engine); }, 60_000);
  test('a driver-handle write survives a failed shadow pre-read and reaches the follower', async () => { await driverWriteSurvivesFailedPreRead(engine); }, 60_000);
  test('a driver query fragment is never sent on its own, and a query keeps .values()', async () => { await driverFragmentStaysAFragment(engine); }, 60_000);
  test('a driver write whose target or statement comes from an identifier, a builder or a fragment is seen as a write', async () => { await driverStructuralWriteIsSeen(engine); }, 60_000);
  test('a driver helper keeps its own properties (sql.typed, sql.types) inside a shadowed transaction', async () => { await driverHelpersKeepTheirProperties(engine); }, 60_000);
  test('a nested transaction that waits for a later outer call commits what it commits with shadow off (a nested rollback, a later outer write)', async () => { await nestedThatWaitsForALaterCallMatchesShadowOff(engine); }, 60_000);
  test('a driver query started with .execute() or .forEach() waits behind a shadow pre-read', async () => { await driverNativeExecutionWaitsForPreRead(engine); }, 60_000);
  test('driver queries keep their native contract (start order, cursors, describe, cancel) with shadow on', async () => { await driverQueriesKeepTheirContract(engine); }, 60_000);
  test('a call held behind a slow pre-read is rolled back with its transaction when the callback fails', async () => { await heldCallRollsBackWithItsTransaction(engine); }, 60_000);
  test('a write sent while a nested transaction runs is not undone by that nested rollback', async () => { await outerWriteSurvivesNestedRollback(engine); }, 60_000);
  test("a call held behind a pre-read keeps its own caller's context (a stored legacy slug spelling)", async () => { await heldCallKeepsItsContext(engine); }, 60_000);
  test('a nested transaction already awaited does not make the next followed write busy', async () => { await finishedNestedIsNotBusy(engine); }, 60_000);

  test('a rolled-back transaction and a rolled-back savepoint publish nothing for the undone work', async () => {
    const h = followHarness(engine);
    await expect(h.engine.transaction(async (tx) => {
      await tx.putPage('people/bob', PAGE('Bob'));
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(h.batches).toEqual([]);
    await h.engine.transaction(async (tx) => {
      await tx.putPage('people/cara', PAGE('Cara'));
      await tx.transaction(async (inner) => {
        await inner.putPage('people/dave', PAGE('Dave'));
        throw new Error('inner abort');
      }).catch(() => {});
    });
    expect(h.batches).toHaveLength(1);
    expect(rows(h.batches[0]!.items, 'pages').map((i) => i.selector.slug)).toEqual(['people/cara']);
  }, 60_000);

  test('deletePage and removeTag name what they remove as deletes, never reading the rows first', async () => {
    await engine.putPage('people/erin', PAGE('Erin'));
    await engine.addTag('people/erin', 'vip');
    const h = followHarness(engine);
    const id = String((await engine.executeRaw<{ id: unknown }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/erin'`))[0]!.id);
    await h.engine.removeTag('people/erin', 'vip');
    await h.engine.deletePage('people/erin');
    expect(await engine.getPage('people/erin')).toBeNull();
    expect(rows(h.batches[0]!.items, 'tags')).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: id, tag: 'vip' }, before_keys: null, deletes: true }]);
    expect(rows(h.batches[1]!.items, 'pages')).toEqual([{ kind: 'rows', relation: 'pages', selector: { source_id: 'default', slug: 'people/erin' }, before_keys: null, deletes: true }]);
  }, 60_000);

  test('raw SQL write targets reach the batch and a failed write publishes relation-level', async () => {
    const h = followHarness(engine);
    await h.engine.executeRaw(`INSERT INTO config (key, value) VALUES ('follow_probe', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    expect(h.batches[0]!.items).toEqual([{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]);
    await expect(h.engine.putPage('', PAGE('Nobody'))).rejects.toThrow(/Invalid slug/);
    expect(h.batches[1]!.items).toEqual([{ kind: 'relation', relation: 'pages', reason: 'write_rejected' }, { kind: 'relation', relation: 'config', reason: 'write_rejected' }]);
  }, 60_000);
});
