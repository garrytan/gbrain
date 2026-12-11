/**
 * Shadow follow, serving-process side (src/shadow/follow.ts, write-map.ts, sql-writes.ts, invalidations.ts): every
 * committed primary write becomes one invalidation batch published after the outermost commit.
 *
 * Protects: a transaction publishes once, after commit, with the rows its writes touched; a rolled-back transaction or
 * savepoint publishes nothing; a standalone write publishes at once and a rejected one publishes the relation-level
 * answer; a delete carries the keys of the rows it removed; raw SQL write targets are parsed (CTE, quoted,
 * schema-qualified, DDL); a new engine write member fails the pin test until it is mapped or ignored; with shadow off
 * no pre-read runs; a failing pre-read or sink never changes what the caller sees.
 * Regression it catches: a batch published before commit or for rolled-back work, a delete the follower cannot see,
 * a write member that silently escapes the map, and an invalidation path that can fail a primary write.
 * Postgres twin: test/e2e/shadow-follow-producer.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { JOURNAL_BOOKKEEPING_MEMBERS, journalItems, journalWriteItems } from '../src/shadow/follow.ts';
import { bookkeepingMember, JOURNAL_MEMBER_STATEMENTS } from '../src/shadow/write-capture.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { busyPreReadIsRelationLevel, driverWriteSurvivesFailedPreRead, nestedBesideHeldOuterCallsMatchesShadowOff, pgliteTemplateWriteIsSeen, writesKeepOrderBesideNestedTransaction, nestedFollowedWritesStayInTheirSavepoint, finishedNestedIsNotBusy, heldCallKeepsItsContext, heldCallRollsBackWithItsTransaction, outerWriteSurvivesNestedRollback, sampledSiblingDoesNotWaitForItself, unawaitedFollowedWriteCommits, syncThrowRollsBackHeldWrite, failedPreReadKeepsSiblingWrites, failedPreReadKeepsTransaction, followHarness, PAGE, restoreFollowProbes } from './helpers/follow-producer.ts';
import { mergeItems, type Invalidation } from '../src/shadow/invalidations.ts';
import { isShadowReadMember, SHADOW_TRANSACTION_MEMBERS } from '../src/shadow/reads.ts';
import { sqlWrites } from '../src/shadow/sql-writes.ts';
import { IGNORED_MEMBERS, READ_ONLY_MEMBERS, UNMAPPED_WRITE_MEMBERS, memberKind, RAW_MEMBERS, SCHEMA_MEMBERS, WRITE_MAP } from '../src/shadow/write-map.ts';
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  restoreFollowProbes();
  await engine.disconnect();
});

beforeEach(async () => {
  restoreFollowProbes();
  await resetPgliteState(engine);
});

const rows = (items: Invalidation[], relation: string) => items.filter((i) => i.kind === 'rows' && i.relation === relation) as Extract<Invalidation, { kind: 'rows' }>[];
const pageId = async (slug: string): Promise<string> => String((await engine.getPage(slug))!.id);

describe('committed writes publish once after commit', () => {
  test('a transaction publishes one batch with the rows and tables its writes touched', async () => {
    const h = followHarness(engine);
    let insideCount = -1;
    await h.engine.transaction(async (tx) => {
      await tx.putPage('people/alice', PAGE('Alice'));
      await tx.putPage('companies/acme', PAGE('Acme'));
      await tx.addLink('people/alice', 'companies/acme', 'works at', 'works_at');
      await tx.addTag('people/alice', 'team');
      await tx.insertFact({ fact: 'Alice likes tea', entity_slug: 'people/alice', source: 'mcp:remember' }, { source_id: 'default' });
      insideCount = h.batches.length;
    });
    expect(insideCount).toBe(0);
    expect(h.batches).toHaveLength(1);
    const batch = h.batches[0]!;
    // A link or tag selector names a page, which would need a pre-read: inside a transaction none runs, so those tables are relation-level, and so is
    // pages (a tag or link write also marks its page, and a relation item stands for its rows). A batch with such a table goes whole, so the fact
    // (whose row needs no pre-read) is relation-level too: a row the follower applied at once could otherwise reach the store before its parent.
    for (const relation of ['pages', 'links', 'tags', 'facts']) {
      expect(rows(batch.items, relation)).toEqual([]);
      expect(batch.items).toContainEqual({ kind: 'relation', relation, reason: 'pre_read_busy' });
    }
    expect(batch.items.filter((i) => i.kind === 'invalid')).toEqual([]);
  });

  test('a transaction whose writes need no pre-read keeps its row items', async () => {
    const h = followHarness(engine);
    await engine.putPage('people/alice', PAGE('Alice'));
    await h.engine.transaction(async (tx) => {
      await tx.insertFact({ fact: 'Alice likes tea', entity_slug: 'people/alice', source: 'mcp:remember' }, { source_id: 'default' });
    });
    expect(h.batches).toHaveLength(1);
    const facts = rows(h.batches[0]!.items, 'facts');
    expect(facts).toHaveLength(1);
    expect(facts[0]!.selector.id).toMatch(/^\d+$/);
    expect(h.batches[0]!.items.filter((i) => i.kind === 'relation' && i.reason === 'pre_read_busy')).toEqual([]);
  });

  test('a standalone write publishes right after it resolves; seq rises by one', async () => {
    const h = followHarness(engine);
    await h.engine.putPage('people/bob', PAGE('Bob'));
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]!.items).toEqual([
      { kind: 'rows', relation: 'pages', selector: { source_id: 'default', slug: 'people/bob' }, before_keys: null },
      { kind: 'rows', relation: 'config', selector: { key: 'access.restrictions_present' }, before_keys: null }, // a readable_by page sets it
    ]);
    await h.engine.putPage('people/bob', PAGE('Bob again'));
    expect(h.batches[1]!.seq).toBe(h.batches[0]!.seq + 1);
    expect(h.batches[1]!.committed_at).toBeGreaterThan(0);
  });

  test('deletePage is sent at once, reads nothing and names the deleted page by its selector (the follower rechecks pages: the selector is not its key)', async () => {
    await engine.putPage('people/carol', PAGE('Carol'));
    const h = followHarness(engine);
    await h.engine.deletePage('people/carol');
    expect(await engine.getPage('people/carol')).toBeNull();
    expect(h.rawCalls).toEqual([]);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]!.items).toContainEqual({ kind: 'rows', relation: 'pages', selector: { source_id: 'default', slug: 'people/carol' }, before_keys: null, deletes: true });
    expect(h.batches[0]!.items.filter((i) => i.kind === 'relation' && i.relation === 'pages')).toEqual([]);
  });

  test('removeTag names the removed tag row after the call (a delete) and still names the page row', async () => {
    await engine.putPage('people/dan', PAGE('Dan'));
    await engine.addTag('people/dan', 'vip');
    const h = followHarness(engine);
    await h.engine.removeTag('people/dan', 'vip');
    const items = h.batches[0]!.items;
    const id = String((await engine.executeRaw<{ id: unknown }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/dan'`))[0]!.id);
    expect(rows(items, 'tags')).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: id, tag: 'vip' }, before_keys: null, deletes: true }]);
    expect(rows(items, 'pages')).toHaveLength(1);
  });

  test('addTag resolves its page id after the call: the row item names the page the call wrote to', async () => {
    await engine.putPage('people/dora', PAGE('Dora'));
    const dora = await pageId('people/dora');
    const h = followHarness(engine);
    await h.engine.addTag('people/dora', 'vip');
    expect(h.rawCalls).toHaveLength(1);
    expect(rows(h.batches[0]!.items, 'tags')).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: dora, tag: 'vip' }, before_keys: null }]);
  });

  test('a write that touches nothing the follower copies publishes nothing', async () => {
    const h = followHarness(engine);
    await h.engine.logIngest({ source_type: 'test', source_ref: 'x', pages_updated: [], summary: 'noise' });
    expect(h.batches).toEqual([]);
  });
});

describe('rollbacks publish nothing', () => {
  test('a rolled-back transaction publishes nothing', async () => {
    const h = followHarness(engine);
    await expect(h.engine.transaction(async (tx) => {
      await tx.putPage('people/erin', PAGE('Erin'));
      throw new Error('abort');
    })).rejects.toThrow('abort');
    expect(h.batches).toEqual([]);
    expect(await engine.getPage('people/erin')).toBeNull();
  });

  test('a rolled-back savepoint inside a committed transaction publishes only the outer writes', async () => {
    const h = followHarness(engine);
    await h.engine.transaction(async (tx) => {
      await tx.putPage('people/gina', PAGE('Gina'));
      await tx.transaction(async (inner) => {
        await inner.putPage('people/hank', PAGE('Hank'));
        throw new Error('inner abort');
      }).catch(() => {});
    });
    expect(h.batches).toHaveLength(1);
    expect(rows(h.batches[0]!.items, 'pages').map((i) => i.selector.slug)).toEqual(['people/gina']);
    expect(await engine.getPage('people/hank')).toBeNull();
  });

  test('a committed savepoint merges into the outer batch', async () => {
    const h = followHarness(engine);
    await h.engine.transaction(async (tx) => {
      await tx.putPage('people/ivy', PAGE('Ivy'));
      await tx.transaction(async (inner) => { await inner.putPage('people/jack', PAGE('Jack')); });
    });
    expect(h.batches).toHaveLength(1);
    expect(rows(h.batches[0]!.items, 'pages').map((i) => i.selector.slug).sort()).toEqual(['people/ivy', 'people/jack']);
  });

  test('a rejected standalone write publishes the relation-level answer and rethrows the original error', async () => {
    const h = followHarness(engine);
    await expect(h.engine.putPage('', PAGE('Nobody'))).rejects.toThrow(/Invalid slug/);
    expect(h.batches).toHaveLength(1);
    expect(h.batches[0]!.items).toEqual([{ kind: 'relation', relation: 'pages', reason: 'write_rejected' }, { kind: 'relation', relation: 'config', reason: 'write_rejected' }]);
  });
});

describe('raw SQL and unmapped writes', () => {
  test('executeRaw publishes the tables the statement writes, and nothing for a SELECT', async () => {
    const h = followHarness(engine);
    await h.engine.executeRaw(`INSERT INTO config (key, value) VALUES ('follow_probe', '1') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`);
    expect(h.batches[0]!.items).toEqual([{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]);
    await h.engine.executeRaw('SELECT 1 AS one');
    expect(h.batches).toHaveLength(1);
  });

  test('raw SQL inside a transaction publishes with the commit, not before', async () => {
    const h = followHarness(engine);
    let insideCount = -1;
    await h.engine.transaction(async (tx) => {
      await tx.executeRaw(`UPDATE config SET value = 'x' WHERE key = 'follow_probe'`);
      insideCount = h.batches.length;
    });
    expect(insideCount).toBe(0);
    expect(h.batches[0]!.items).toEqual([{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]);
  });

  test('raw SQL on a reserved connection publishes when the callback ends', async () => {
    const h = followHarness(engine);
    let insideCount = -1;
    await h.engine.withReservedConnection(async (conn) => {
      await conn.executeRaw(`DELETE FROM config WHERE key = 'follow_probe'`);
      insideCount = h.batches.length;
    });
    expect(insideCount).toBe(0);
    expect(h.batches[0]!.items).toEqual([{ kind: 'relation', relation: 'config', reason: 'raw_sql' }]);
  });

  test('a migration publishes an invalid item', async () => {
    const calls: unknown[] = [];
    const fake = { kind: 'pglite', runMigration: async (...a: unknown[]) => { calls.push(a); }, registerBeforeDisconnect() {} };
    const h = followHarness(fake as never);
    await (h.engine as unknown as { runMigration(v: number): Promise<void> }).runMigration(1);
    expect(h.batches[0]!.items).toEqual([{ kind: 'invalid', reason: 'schema_change:runMigration' }]);
  });

  test('upsertChronicleRow publishes the one chronicle_page_state row it decides, keyed by the table\'s primary key', async () => {
    const h = followHarness(engine);
    await h.engine.putPage('meetings/launch-example', { ...PAGE('Launch review'), type: 'meeting' } as never);
    const page = Number(await pageId('meetings/launch-example'));
    await h.engine.upsertChronicleRow({
      sourceId: 'default', pageId: page, contentHash: 'hash-1', extractorVersion: 2, slug: 'meetings/launch-example',
      state: 'pending', reason: null, trigger: 'backfill', principalKind: null, principalId: null, requestId: null,
      noExtract: false, nextAttemptAt: null,
    });
    const batch = h.batches.at(-1)!;
    expect(batch.items.filter((i) => i.kind === 'invalid')).toEqual([]);
    expect(rows(batch.items, 'chronicle_page_state').map((i) => i.selector)).toEqual([
      { source_id: 'default', page_id: String(page), content_hash: 'hash-1', extractor_version: '2' },
    ]);
  });

  // A Postgres serve start calls onCheckout to add a pool listener: no statement runs, so nothing may invalidate the
  // follower's coverage watermark. A member nobody listed (here onPoolRelease) still publishes unmapped_write.
  test('onCheckout publishes nothing, and an unlisted member beside it still publishes unmapped_write', async () => {
    expect(memberKind('onCheckout')).toBe('ignored');
    const listener = (): void => undefined;
    const fake = { kind: 'postgres', onCheckout: async (fn: unknown) => (fn === listener ? 'added' : 'wrong'), onPoolRelease: async () => 'done', registerBeforeDisconnect() {} };
    const h = followHarness(fake as never);
    const e = h.engine as unknown as { onCheckout(fn: unknown): Promise<string>; onPoolRelease(): Promise<string> };
    expect(await e.onCheckout(listener)).toBe('added');
    expect(h.batches.flatMap((b) => b.items)).toEqual([]);
    expect(await e.onPoolRelease()).toBe('done');
    expect(h.batches.flatMap((b) => b.items)).toEqual([{ kind: 'invalid', reason: 'unmapped_write:onPoolRelease' }]);
  });

  test('a write member missing from the map publishes unmapped_write', async () => {
    const fake = { kind: 'pglite', mysteryMutate: async () => 'done', registerBeforeDisconnect() {} };
    const h = followHarness(fake as never);
    expect(await (h.engine as unknown as { mysteryMutate(): Promise<string> }).mysteryMutate()).toBe('done');
    expect(h.batches[0]!.items).toEqual([{ kind: 'invalid', reason: 'unmapped_write:mysteryMutate' }]);
  });
});

describe('persistence-journal bookkeeping', () => {
  // The exemption is an explicit list. Changing it is a decision: this literal is the only other place it is written.
  const LISTED = ['declarePersistence', 'lockPersistenceCounters', 'completeWriteRow', 'insertPublicationEffects', 'completeEffectRow', 'setEffectTransactionLimits', 'lockEffectGuard', 'lockEffectClaimRow'];
  const call = async (name: string) => {
    const fake = { kind: 'pglite', [name]: async () => 'done', registerBeforeDisconnect() {} };
    const h = followHarness(fake as never);
    expect(await (h.engine as unknown as Record<string, () => Promise<string>>)[name]!()).toBe('done');
    return h.batches.flatMap((b) => b.items);
  };

  test('the exempt members are exactly the named list; every other member the map does not cover still publishes invalid', async () => {
    expect([...JOURNAL_BOOKKEEPING_MEMBERS].sort()).toEqual([...LISTED].sort());
    const candidates = new Set<string>([...UNMAPPED_WRITE_MEMBERS, ...JOURNAL_MEMBER_STATEMENTS.keys(), 'upsertWriteGateReceipt', 'mysteryMutate']);
    for (let p: object | null = PostgresEngine.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const key of Object.getOwnPropertyNames(p)) candidates.add(key);
    for (let p: object | null = PGLiteEngine.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const key of Object.getOwnPropertyNames(p)) candidates.add(key);
    expect([...candidates].filter((name) => journalItems(name) !== null).sort()).toEqual([...LISTED].sort());
    // The write sampler's bookkeeping rule (write-capture.ts `bookkeepingMember`, follower.ts `movesComparedRows`) names the same members as the follower's exemption.
    expect([...candidates].filter((name) => bookkeepingMember(name)).sort()).toEqual([...LISTED].sort());
    for (const name of UNMAPPED_WRITE_MEMBERS) {
      const items = await call(name);
      if (LISTED.includes(name)) expect(items.filter((i) => i.kind === 'invalid')).toEqual([]);
      else expect(items).toEqual([{ kind: 'invalid', reason: `unmapped_write:${name}` }]);
    }
  });

  test('onCheckout, which every Postgres serve start calls to add a pool listener, publishes nothing', async () => {
    expect(memberKind('onCheckout')).toBe('ignored');
    expect(await call('onCheckout')).toEqual([]);
  });

  test('each listed member publishes the tables its statements write as relation items, and the lock-only ones nothing', async () => {
    const relations = (items: Invalidation[]) => items.map((i) => (i.kind === 'relation' ? i.relation : `${i.kind}`)).sort();
    expect(await call('declarePersistence')).toEqual([]);
    for (const name of ['setEffectTransactionLimits', 'lockEffectGuard', 'lockEffectClaimRow']) expect(await call(name)).toEqual([]);
    expect(relations(await call('lockPersistenceCounters'))).toEqual(['persistence_counters']);
    expect(relations(await call('completeWriteRow'))).toEqual(['config', 'persistence_counters', 'persistence_requests']);
    expect(relations(await call('insertPublicationEffects'))).toEqual(['persistence_effects']);
    expect(relations(await call('completeEffectRow'))).toEqual(['persistence_effects']);
  });

  test('a listed member whose statements write a page, link, chunk, alias or tag table makes that relation dirty; one the parser cannot read is invalid', () => {
    for (const relation of ['pages', 'links', 'content_chunks', 'page_aliases', 'tags']) {
      expect(journalWriteItems([`UPDATE ${relation} SET id = id WHERE false`])).toEqual([{ kind: 'relation', relation, reason: 'journal_bookkeeping' }]);
    }
    expect(journalWriteItems(['this is not sql'])).toBeNull();
    expect(journalWriteItems([])).toBeNull();
    expect(journalWriteItems(undefined)).toBeNull();
    expect(journalItems('upsertWriteGateReceipt')).toBeNull();
  });

  test('a real page, link, chunk, alias and tag write still publishes its rows', async () => {
    const h = followHarness(engine);
    await h.engine.putPage('people/alice-example', PAGE('Alice Example'));
    await h.engine.putPage('companies/delta', PAGE('Delta'));
    await h.engine.addLink('people/alice-example', 'companies/delta', 'ctx', 'works_at');
    await h.engine.upsertChunks('people/alice-example', [{ chunk_index: 0, chunk_text: 'Alice Example text', chunk_source: 'compiled_truth' }]);
    await h.engine.setPageAliases('people/alice-example', 'default', ['alice e']);
    await h.engine.addTag('people/alice-example', 'team');
    const items = h.batches.flatMap((b) => b.items);
    for (const relation of ['pages', 'links', 'content_chunks', 'page_aliases', 'tags']) {
      expect(items.some((i) => (i.kind === 'rows' || i.kind === 'relation') && i.relation === relation)).toBe(true);
    }
    expect(items.filter((i) => i.kind === 'invalid')).toEqual([]);
  });
});

describe('the shadow never changes what the caller sees', () => {
  test('shadow off runs no pre-read and publishes nothing', async () => {
    await engine.putPage('people/kate', PAGE('Kate'));
    const h = followHarness(engine);
    h.setShadowActive(true);
    await h.engine.putPage('people/kate-probe', PAGE('Kate probe'));
    await h.engine.addTag('people/kate-probe', 'x');
    expect(h.rawCalls.length).toBeGreaterThan(0);
    h.rawCalls.length = 0;
    h.batches.length = 0;
    h.setShadowActive(false);
    await h.engine.deletePage('people/kate');
    await h.engine.addTag('people/kate', 'x').catch(() => {});
    await h.engine.executeRaw('SELECT 1');
    expect(h.rawCalls).toEqual([]);
    expect(h.batches).toEqual([]);
  });

  test('a failing page-id read becomes a relation-level item and the write still succeeds', async () => {
    await engine.putPage('people/liam', PAGE('Liam'));
    const h = followHarness(engine, { failRawWith: new Error('page-id read down') });
    await h.engine.addTag('people/liam', 'vip');
    expect(await engine.getTags('people/liam')).toEqual(['vip']);
    expect(h.batches[0]!.items).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'post_read_failed' });
    expect(rows(h.batches[0]!.items, 'tags')).toEqual([]);
  });

  test('a sink that throws does not fail the write', async () => {
    const h = followHarness(engine, { publish: () => { throw new Error('sink down'); } });
    const page = await h.engine.putPage('people/mia', PAGE('Mia'));
    expect(page.slug).toBe('people/mia');
  });
});

describe('invalidation items and lines', () => {
  test('mergeItems drops duplicates, unions before_keys and lets a relation item stand for its rows', () => {
    const merged = mergeItems([
      { kind: 'rows', relation: 'tags', selector: { page_id: '1' }, before_keys: [['5']] },
      { kind: 'rows', relation: 'tags', selector: { page_id: '1' }, before_keys: [['5'], ['6']] },
      { kind: 'rows', relation: 'links', selector: { from_page_id: '1' }, before_keys: null },
      { kind: 'relation', relation: 'links', reason: 'raw_sql' },
      { kind: 'relation', relation: 'links', reason: 'raw_sql' },
    ]);
    expect(merged).toEqual([
      { kind: 'rows', relation: 'tags', selector: { page_id: '1' }, before_keys: [['5'], ['6']] },
      { kind: 'relation', relation: 'links', reason: 'raw_sql' },
    ]);
  });
});

describe('a failed pre-read', () => {
  test('does not abort the transaction around it', async () => { await failedPreReadKeepsTransaction(engine); });
  test('does not undo sibling writes of the transaction that were in flight around it', async () => { await failedPreReadKeepsSiblingWrites(engine); });
  test('a pre-read waits for a running nested transaction, whose own followed write never waits for it: both commit with no stall', async () => { await busyPreReadIsRelationLevel(engine); });
  test('a callback that throws at once rolls back the write its pre-read held', async () => { await syncThrowRollsBackHeldWrite(engine); });
  test('with write sampling on too, a call the sampler held does not wait for itself when it is let go', async () => { await sampledSiblingDoesNotWaitForItself(engine); }, 30_000);
  test('a followed write the callback did not await is sent before the COMMIT and commits', async () => { await unawaitedFollowedWriteCommits(engine); });
  test('followed writes inside a nested transaction stay in its savepoint and never wait on it', async () => { await nestedFollowedWritesStayInTheirSavepoint(engine); });
  test('writes keep their submission order beside a running nested transaction', async () => { await writesKeepOrderBesideNestedTransaction(engine); });
  test('a driver-handle write survives a failed shadow pre-read and reaches the follower', async () => { await driverWriteSurvivesFailedPreRead(engine); });
  test('a write sent with the transaction handle\'s tagged template reaches the follower', async () => { await pgliteTemplateWriteIsSeen(engine); });
  test('a nested transaction beside held outer calls commits what it commits with shadow off (a nested rollback, a later outer write)', async () => { await nestedBesideHeldOuterCallsMatchesShadowOff(engine); }, 30_000);
  test('a call held behind a slow pre-read is rolled back with its transaction when the callback fails', async () => { await heldCallRollsBackWithItsTransaction(engine); });
  test('a write sent while a nested transaction runs is not undone by that nested rollback', async () => { await outerWriteSurvivesNestedRollback(engine); });
  test("a call held behind a pre-read keeps its own caller's context (a stored legacy slug spelling)", async () => { await heldCallKeepsItsContext(engine); });
  test('a nested transaction already awaited does not make the next followed write busy', async () => { await finishedNestedIsNotBusy(engine); });
});

describe('raw SQL write targets', () => {
  const rel = (...relations: string[]) => relations.map((relation) => ({ kind: 'relation', relation }));
  const cases: Array<[string, string, unknown[]]> = [
    ['insert', 'INSERT INTO pages (slug) VALUES ($1)', rel('pages')],
    ['insert with conflict update', 'INSERT INTO tags (a) VALUES (1) ON CONFLICT (a) DO UPDATE SET a = 2', rel('tags')],
    ['update', 'UPDATE ONLY pages SET title = $1 WHERE id = $2', rel('pages')],
    ['delete', 'DELETE FROM links WHERE id = ANY($1)', rel('links')],
    ['merge', 'MERGE INTO facts f USING src s ON f.id = s.id WHEN MATCHED THEN UPDATE SET fact = s.fact WHEN NOT MATCHED THEN INSERT (id) VALUES (s.id)', rel('facts')],
    ['truncate list', 'TRUNCATE TABLE tags, links', rel('tags', 'links')],
    ['data-modifying CTE', 'WITH gone AS (DELETE FROM links WHERE id = 1 RETURNING id) INSERT INTO takes SELECT * FROM gone', rel('links', 'takes')],
    ['quoted identifier', 'INSERT INTO "Odd Table" (a) VALUES (1)', rel('Odd Table')],
    ['schema-qualified public', 'UPDATE public.pages SET title = 1', rel('pages')],
    ['schema-qualified other', 'DELETE FROM audit.entries', rel('audit.entries')],
    ['two statements', 'UPDATE a SET x = 1; DELETE FROM b', rel('a', 'b')],
    ['keyword inside a string and a comment', `SELECT 'DELETE FROM pages' AS t /* UPDATE pages */ -- INSERT INTO pages`, []],
    ['dollar-quoted text', `SELECT $q$ INSERT INTO pages $q$`, []],
    ['comment markers inside a string', `SELECT '--'; DELETE FROM facts WHERE id = 1`, rel('facts')],
    ['block comment marker inside a string', `SELECT '/*' AS a; UPDATE facts SET fact = 'x'; SELECT '*/'`, rel('facts')],
    ['doubled quote inside a string', `SELECT 'it''s -- not a comment'; DELETE FROM tags`, rel('tags')],
    ['backslash escape in an E string', `SELECT E'a\\'--'; DELETE FROM links`, rel('links')],
    ['a backslash is plain in a normal string', `SELECT 'a\\'; DELETE FROM links`, rel('links')],
    ['dollar quote with a tag around a comment marker', `SELECT $t$ -- $t$; DELETE FROM takes`, rel('takes')],
    ['a $1 parameter is not a dollar quote', `UPDATE pages SET title = $1 WHERE id = $2; DELETE FROM tags WHERE a = $1`, rel('pages', 'tags')],
    ['nested block comment', `/* a /* DELETE FROM pages */ still comment */ DELETE FROM tags`, rel('tags')],
    ['comment marker inside a quoted name', `DELETE FROM "a--b"`, rel('a--b')],
    ['unterminated string', `SELECT 'oops; DELETE FROM facts`, [{ kind: 'invalid', reason: 'unparsable:error' }]],
    ['unterminated block comment', `SELECT 1 /* DELETE FROM facts`, [{ kind: 'invalid', reason: 'unparsable:error' }]],
    ['unterminated dollar quote', `SELECT $q$ DELETE FROM facts`, [{ kind: 'invalid', reason: 'unparsable:error' }]],
    ['unterminated quoted name', `DELETE FROM "facts`, [{ kind: 'invalid', reason: 'unparsable:error' }]],
    ['plain select', 'SELECT * FROM pages WHERE id = 1', []],
    ['select for update', 'SELECT id FROM pages WHERE id = 1 FOR UPDATE', []],
    ['select for no key update', 'SELECT id FROM pages FOR NO KEY UPDATE SKIP LOCKED', []],
    ['share update exclusive lock', 'LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE', []],
    ['share update exclusive lock, then a write', 'LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE; UPDATE takes SET weight = 1', rel('takes')],
    ['transaction control', 'BEGIN', []],
    ['ddl create', 'CREATE TABLE x (a int)', [{ kind: 'invalid', reason: 'ddl:create' }]],
    ['ddl alter', 'ALTER TABLE pages ADD COLUMN z int', [{ kind: 'invalid', reason: 'ddl:alter' }]],
    ['ddl drop', 'DROP INDEX foo', [{ kind: 'invalid', reason: 'ddl:drop' }]],
    ['truncate cascade', 'TRUNCATE pages CASCADE', [{ kind: 'relation', relation: 'pages' }, { kind: 'invalid', reason: 'truncate_cascade' }]],
    ['select into', 'SELECT * INTO copy FROM pages', [{ kind: 'invalid', reason: 'select_into' }]],
    ['call', 'CALL do_things()', [{ kind: 'invalid', reason: 'unparsable:call' }]],
    ['copy', 'COPY pages FROM STDIN', [{ kind: 'invalid', reason: 'unparsable:copy' }]],
  ];
  for (const [name, sql, expected] of cases) {
    test(`${name}`, () => {
      expect(sqlWrites(sql)).toEqual(expected as never);
    });
  }
});

describe('selectors match the real schema', () => {
  test('every selector column and key column the write map uses exists on its relation', async () => {
    const used: Record<string, string[]> = {
      pages: ['id', 'source_id', 'slug'], tags: ['id', 'page_id', 'tag'], content_chunks: ['id', 'page_id'],
      links: ['id', 'from_page_id', 'to_page_id', 'origin_page_id', 'link_source'], wanted_links: ['id', 'origin_page_id'],
      timeline_entries: ['id', 'page_id'], facts: ['id', 'source_id', 'source_markdown_slug', 'entity_slug'], takes: ['id', 'page_id', 'row_num'],
      synthesis_evidence: ['synthesis_page_id', 'take_page_id', 'take_row_num'], raw_data: ['id', 'page_id', 'source'], files: ['id', 'source_id', 'storage_path'],
      config: ['key'], page_aliases: ['id', 'source_id', 'slug'], page_versions: ['id', 'page_id'], sources: ['id'],
    };
    for (const [relation, columns] of Object.entries(used)) {
      await engine.executeRaw(`SELECT ${columns.map((c) => `"${c}"::text`).join(', ')} FROM "${relation}" LIMIT 0`);
    }
  });

  test('members that delete rows run no read before their call and mark each relation they delete from', async () => {
    await engine.putPage('people/nina', PAGE('Nina'));
    await engine.putPage('companies/orbit', PAGE('Orbit'));
    await engine.upsertChunks('people/nina', [{ chunk_index: 0, chunk_text: 'Nina text', chunk_source: 'compiled_truth' }]);
    await engine.addLink('people/nina', 'companies/orbit', 'ctx', 'works_at');
    await engine.addTag('people/nina', 'team');
    await engine.addTimelineEntry('people/nina', { date: '2026-01-02', source: 'm', summary: 's' });
    await engine.putRawData('people/nina', 'crm', { a: 1 });
    await engine.setConfig('follow_key', 'v');
    await engine.setPageAliases('people/nina', 'default', ['nina']);
    const h = followHarness(engine);
    await h.engine.deleteChunks('people/nina');
    await h.engine.removeLink('people/nina', 'companies/orbit');
    await h.engine.pruneFrontmatterTags('people/nina', []);
    await h.engine.unsetConfig('follow_key');
    await h.engine.setPageAliases('people/nina', 'default', []);
    await h.engine.deleteFactsForPage('people/nina', 'default');
    await h.engine.deletePages(['people/nina', 'companies/orbit'], { sourceId: 'default' });
    const items = h.batches.flatMap((b) => b.items);
    const deleted = [...new Set(items.filter((i) => i.kind === 'rows' && i.deletes).map((i) => (i as { relation: string }).relation))].sort();
    expect(deleted).toEqual(expect.arrayContaining(['config', 'content_chunks', 'links', 'pages', 'tags']));
    expect(rows(items, 'content_chunks').flatMap((i) => i.before_keys ?? [])).toEqual([]);
    expect(rows(items, 'pages').flatMap((i) => i.before_keys ?? [])).toEqual([]);
    expect(items.filter((i) => i.kind === 'invalid')).toEqual([]);
  });

});

describe('members that write more than their arguments name', () => {
  const relations = (items: Array<{ relation?: string }>) => [...new Set(items.map((i) => i.relation))];

  test('a rename also reports the page versions, facts, withdrawals, page aliases and owner marks it rewrites', async () => {
    await engine.putPage('people/rena', PAGE('Rena'));
    await engine.insertFact({ fact: 'Rena builds boats', entity_slug: 'people/rena', source: 'mcp:remember' }, { source_id: 'default' });
    const h = followHarness(engine);
    await h.engine.updateSlug('people/rena', 'people/rena-new');
    const items = h.batches.flatMap((b) => b.items) as Array<{ relation?: string }>;
    expect(relations(items)).toEqual(expect.arrayContaining(['pages', 'slug_aliases', 'slug_rename_history', 'page_versions', 'page_aliases', 'facts', 'fact_withdrawals', 'owner_only_marks']));
    expect(await engine.getPage('people/rena-new')).not.toBeNull();
  });

  test('the writers N3 added report the rows they touch: open loops, a page timeline, a source path', async () => {
    await engine.putPage('people/tess', PAGE('Tess'));
    const h = followHarness(engine);
    await h.engine.upsertOpenLoop({ sourceId: 'default', dedupKey: 'follow-key', loopType: 'unanswered_inbound', summary: 'Reply to Tess', evidence: [], detector: 'manual' });
    await h.engine.closeOpenLoop('default', 987654, 'done', 'test');
    await h.engine.deleteTimelineRows(Number(await pageId('people/tess')), []);
    await h.engine.attachSourcePath('default', '/tmp/follow-source');
    const items = h.batches.flatMap((b) => b.items) as Array<{ relation?: string }>;
    expect(relations(items)).toEqual(expect.arrayContaining(['open_loops', 'timeline_entries', 'sources', 'owner_only_marks']));
  });

  test('the decide store members report the relation each one writes', async () => {
    const h = followHarness(engine);
    await h.engine.upsertDecideState('follow_key', 'v');
    await h.engine.ensureDecideState('follow_key_2', 'v');
    await h.engine.deleteDecideState('follow_key');
    await h.engine.pruneDecideReceipts(30);
    const items = h.batches.flatMap((b) => b.items) as Array<{ relation?: string }>;
    expect(relations(items).sort()).toEqual(['decide_spend', 'decide_state', 'decision_receipts']);
  });

  test('trust allow add and remove report the allow rule row they wrote, by id', async () => {
    const h = followHarness(engine);
    const added = await h.engine.addTrustAllowRule({ sourceId: 'default', uriPrefix: 'https://feeds.example.com/', reasonFamily: null, createdBy: 'local_cli:owner', reason: null });
    const again = await h.engine.addTrustAllowRule({ sourceId: 'default', uriPrefix: 'https://feeds.example.com/', reasonFamily: null, createdBy: 'local_cli:owner', reason: null });
    const ruleId = String(added.row!.id);
    await h.engine.removeTrustAllowRule(Number(ruleId), 'local_cli:owner');
    const items = h.batches.flatMap((b) => b.items) as Invalidation[];
    expect([added.created, again.created]).toEqual([true, false]);
    expect(rows(items, 'trust_allow_rules').map((i) => i.selector)).toEqual([{ id: ruleId }, { id: ruleId }, { id: ruleId }]);
  });

  test('deleting pages also reports the owner marks and the slug stores it scrubs', async () => {
    await engine.putPage('people/sven', PAGE('Sven'));
    const h = followHarness(engine);
    await h.engine.deletePages(['people/sven'], { sourceId: 'default' });
    const items = h.batches.flatMap((b) => b.items) as Array<{ relation?: string }>;
    expect(relations(items)).toEqual(expect.arrayContaining(['pages', 'owner_only_marks', 'slug_aliases', 'page_aliases', 'slug_rename_history', 'open_loops']));
  });
});

describe('write map coverage', () => {
  const protoMembers = (proto: object = PGLiteEngine.prototype): string[] => {
    const names = new Set<string>();
    for (let p: object | null = proto; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) {
      for (const key of Object.getOwnPropertyNames(p)) {
        if (key === 'constructor') continue;
        const d = Object.getOwnPropertyDescriptor(p, key)!;
        if (typeof d.value === 'function') names.add(key);
      }
    }
    return [...names].sort();
  };

  test('every PGLite engine member is a mirrored read, a transaction, raw, ignored, read-named or mapped', () => {
    const tx = new Set<string>(SHADOW_TRANSACTION_MEMBERS);
    const unclassified = protoMembers().filter((name) => !isShadowReadMember(name) && !tx.has(name) && memberKind(name) === 'unmapped');
    // Typed writes the map does not cover are listed by name (UNMAPPED_WRITE_MEMBERS): the list is exact.
    expect(unclassified).toEqual([...UNMAPPED_WRITE_MEMBERS].sort());
  });

  test('C1a registers six read-only members and thirteen unmapped writers', async () => {
    const reads = ['probeTargetRows', 'projectionRebuildProgress', 'maxFenceRowNum', 'probeNoopEmbeddingSettle', 'selectClaimableEffect', 'lockNoopEmbeddingWindow'];
    let committedWrites = 0;
    const primary = Object.fromEntries(reads.map(name => [name, async () => []])) as unknown as BrainEngine;
    const wrapped = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, {
      sampleRate: 0, onCommittedWrite: () => { committedWrites++; },
    });
    for (const name of reads) await Reflect.apply(Reflect.get(wrapped, name), wrapped, []);
    expect(committedWrites).toBe(0);
    for (const name of reads) {
      expect(UNMAPPED_WRITE_MEMBERS.has(name)).toBe(false);
      expect(memberKind(name)).toBe('read_name');
    }
    for (const name of ['acquirePeoplePromotionLease', 'admitJob', 'advanceEffectRow', 'insertPeoplePromotionReceipt', 'parkEffectRow', 'patchPeoplePromotionReceipt', 'pruneSatisfiedWantedMarkers', 'recordNotifierSyncerHost', 'releasePeoplePromotionLease', 'requeueEffectRow', 'retryBusyEffectRow', 'retryEffectRow', 'settleNoopEmbeddingRows']) {
      expect(UNMAPPED_WRITE_MEMBERS.has(name)).toBe(true);
      expect(memberKind(name)).toBe('unmapped');
    }
  });

  test('the 12 members the N3 step added are classified: six writers mapped or ignored, six reads read-only', () => {
    for (const name of ['attachSourcePath', 'closeOpenLoop', 'upsertOpenLoop', 'deleteTimelineRows']) expect(memberKind(name)).toBe('mapped');
    for (const name of ['expireMemoryProposals', 'purgeMemoryProposals']) expect(memberKind(name)).toBe('ignored');
    for (const name of ['normalizeFenceLines', 'hasNotifierCoverage', 'sampleEffectiveDates', 'sampleEffectiveDateSources', 'sharedSkillPackTablePresent', 'storedTimelineRowsByPageIds']) {
      expect(memberKind(name)).toBe('read_name');
    }
  });

  test('the typed reads the doctor and the purge parity cases added are read-only (no write plan)', () => {
    for (const name of ['listPurgeTombstones', 'listHostRepositoryRoots', 'listPendingGitEffectPaths']) expect(memberKind(name)).toBe('read_name');
  });

  test('every mapped, ignored, raw, schema and read-named-write entry names a real engine member (of PGLite or Postgres)', () => {
    const real = new Set([...protoMembers(), ...protoMembers(PostgresEngine.prototype)]);
    const listed = [...Object.keys(WRITE_MAP), ...IGNORED_MEMBERS, ...RAW_MEMBERS, ...SCHEMA_MEMBERS, ...READ_ONLY_MEMBERS, ...UNMAPPED_WRITE_MEMBERS, 'withReservedConnection'];
    expect(listed.filter((name) => !real.has(name))).toEqual([]);
  });

  test('the stale-fact embedding install publishes a facts relation item, as its raw UPDATE did, never an invalid (unmapped) write', async () => {
    expect(memberKind('installFactEmbeddings')).toBe('mapped');
    const fake = { kind: 'pglite', installFactEmbeddings: async () => ({ status: 'installed', count: 1 }), registerBeforeDisconnect() {} };
    const h = followHarness(fake as never);
    await (h.engine as unknown as Record<string, () => Promise<unknown>>).installFactEmbeddings!();
    expect(h.batches.flatMap((b) => b.items).map((i) => (i.kind === 'relation' ? `relation:${i.relation}` : i.kind))).toEqual(['relation:facts']);
  });

  test('a mapped member is never also ignored, and a map entry with no plan says which tables it writes', () => {
    for (const name of Object.keys(WRITE_MAP)) {
      expect(IGNORED_MEMBERS.has(name)).toBe(false);
      expect(WRITE_MAP[name]!.tables.length).toBeGreaterThan(0);
    }
  });
});
