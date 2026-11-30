/**
 * Outside a transaction, a followed write whose target names a page by slug (a `PageRef`: addTag, addLink) reads the page id after its call
 * (test/shadow-follow-no-delay.test.ts). Two hazards of that read, held open here by patching the primary's executeRaw on its SQL mark:
 *
 * - A rename sent while the read is due can give the slug to another page first, so the read names the wrong page. The write's target is then
 *   relation-level (`page_renamed`), never a row item on the other page.
 * - The primary has changed before the write publishes. The follower must not look idle (or settle) until it has, or a stable rerun compares the
 *   new primary with the old copy and records a false mismatch, and a close seals over a write it never saw.
 *
 * Authoring gate (docs/TESTING.md): (1) protects "the shadow copy is rechecked for the page a write really changed" and "the follower is never
 * idle while a sent write waits to publish". (2) Fails when the read's answer is used after a rename ran beside it (the tags item names the new
 * page's id), or when `idle()` is true / `settle()` resolves while the read is held. (3) The no-delay scenarios cover call order and the copy,
 * not a rename beside the read or the follower's idle state. (4) No production seam: the read is held by patching executeRaw, as
 * test/shadow-follow-in-transaction.test.ts does. PGLite only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { followReservedTransaction, type FollowContext } from '../src/shadow/follow.ts';
import { ShadowFollower } from '../src/shadow/follower.ts';
import type { Invalidation, InvalidationSink } from '../src/shadow/invalidations.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { pendingSink } from './helpers/follow-producer.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';

const ALICE = 'people/alice-example';
const RENAMED = 'people/alice-renamed';
const NEW = { type: 'person' as const, title: 'Alice New', compiled_truth: 'Alice New works on widgets.', timeline: '' };
let primary: PGLiteEngine;
beforeAll(async () => { primary = new PGLiteEngine(); await primary.connect({}); await primary.initSchema(); });
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); await fillSeedFixture(primary); });

function wrapped(sink: InvalidationSink): BrainEngine {
  return wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink } }) as unknown as BrainEngine;
}

/** Holds the first page-id read after a call until `go()`; `at` resolves once it is held (the primary call has resolved by then). */
function holdPostRead() {
  let reached!: () => void; let go!: () => void; let hooked = false;
  const at = new Promise<void>((r) => { reached = r; }); const open = new Promise<void>((r) => { go = r; });
  const real = primary.executeRaw;
  (primary as unknown as { executeRaw: unknown }).executeRaw = async function held(this: unknown, sql: string, ...rest: unknown[]) {
    if (!hooked && typeof sql === 'string' && sql.includes('/* shadow-follow page-id read */')) { hooked = true; reached(); await open; }
    return (real as Function).call(this, sql, ...rest);
  };
  return { at, go, restore: () => { (primary as unknown as { executeRaw: unknown }).executeRaw = real; } };
}

const pageId = async (slug: string): Promise<string> => String((await primary.executeRaw<{ id: unknown }>(`SELECT id FROM pages WHERE source_id = 'default' AND slug = $1`, [slug]))[0]!.id);
const tagItems = (items: Invalidation[]): Invalidation[] => items.filter((i) => i.kind !== 'invalid' && i.relation === 'tags');

describe('a page ref read after its write', () => {
  test('without a rename beside it, names the page the write changed', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    const a = await pageId(ALICE);
    await engine.addTag(ALICE, 'post-read-tag');
    await sink.settled();
    expect(tagItems(items)).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: a, tag: 'post-read-tag' }, before_keys: null }]);
  });

  test('with a rename and a new page at the slug before the read, the tags target is relation-level, never the new page', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    const a = await pageId(ALICE);
    const h = holdPostRead();
    try {
      const tagged = engine.addTag(ALICE, 'post-read-tag');
      await h.at;
      await engine.updateSlug(ALICE, RENAMED);
      await engine.putPage(ALICE, NEW);
      const b = await pageId(ALICE);
      expect(b).not.toBe(a);
      h.go();
      await tagged;
      await sink.settled();
      // The write changed page a (now at the renamed slug); the read would name b.
      expect((await primary.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM tags WHERE page_id = $1 AND tag = 'post-read-tag'`, [a]))[0]!.n).toBe(1);
      expect(tagItems(items)).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'page_renamed' });
      expect(tagItems(items).some((i) => i.kind === 'rows' && i.selector.page_id === b)).toBe(false);
    } finally { h.go(); h.restore(); }
  });

  test('with a rename already running when the write is sent, the tags target is relation-level', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    const real = primary.updateSlug;
    let go!: () => void; const open = new Promise<void>((r) => { go = r; });
    (primary as unknown as { updateSlug: unknown }).updateSlug = async function held(this: unknown, ...args: unknown[]) { await open; return (real as Function).apply(this, args); };
    try {
      const renamed = engine.updateSlug(ALICE, RENAMED); // running (held before it reaches the database) when addTag is sent
      await engine.addTag(ALICE, 'post-read-tag');
      go();
      await renamed;
      await sink.settled();
      expect(tagItems(items)).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'page_renamed' });
      expect(tagItems(items).some((i) => i.kind === 'rows')).toBe(false);
    } finally { go(); (primary as unknown as { updateSlug: unknown }).updateSlug = real; }
  });

  test('a rename inside a transaction stops counting once the transaction ends, committed or rolled back', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    await engine.transaction(async (tx) => { await tx.updateSlug(ALICE, RENAMED); });
    await expect(engine.transaction(async (tx) => { await tx.updateSlug(RENAMED, ALICE); throw new Error('roll back'); })).rejects.toThrow('roll back');
    await engine.updateSlug(RENAMED, ALICE).catch(() => {}); // a rename outside one ends with its call
    items.length = 0;
    const a = await pageId(ALICE);
    await engine.addTag(ALICE, 'post-read-tag');
    await sink.settled();
    expect(tagItems(items)).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: a, tag: 'post-read-tag' }, before_keys: null }]);
  });
});

describe('a rename on a reserved connection', () => {
  test('counts as running until the connection is released, not only until its statement returns: the connection\'s own SQL may have opened a transaction', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    const a = await pageId(ALICE);
    // PGLite refuses an engine call inside its own reservation (pglite_reserved_reentry), so the reservation is a stand-in engine's, followed with
    // the same sink (one rename state); a second connection, as on Postgres, writes through the PGLite engine while it is held.
    const held = { withReservedConnection: (cb: (conn: unknown) => unknown) => cb({ executeRaw: async () => [] }) };
    const reserving = wrapShadowEngine(held as never, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, follow: { sink } }) as unknown as BrainEngine;
    await reserving.withReservedConnection(async (conn) => {
      await conn.executeRaw(`UPDATE pages SET slug = $1 WHERE source_id = 'default' AND slug = $2`, [RENAMED, ALICE]);
      await conn.executeRaw(`UPDATE pages SET slug = $1 WHERE source_id = 'default' AND slug = $2`, [ALICE, RENAMED]);
      await engine.addTag(ALICE, 'reserved-tag'); // a commit of the connection could still move the slug: its page-id read is not trusted
    });
    await sink.settled();
    expect(tagItems(items)).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'page_renamed' });
    expect(tagItems(items).some((i) => i.kind === 'rows')).toBe(false);
    items.length = 0;
    await engine.addTag(ALICE, 'after-release');
    await sink.settled();
    expect(tagItems(items)).toEqual([{ kind: 'rows', relation: 'tags', selector: { page_id: a, tag: 'after-release' }, before_keys: null }]);
  });
});

describe('a reserved connection\'s transaction under follow', () => {
  test('keeps the members of a callable handle on its transaction (the driver\'s `sql.unsafe`), and binds every call to the transaction', () => {
    const calls: string[] = [];
    const sql = Object.assign((strings: TemplateStringsArray) => { calls.push(`sql:${strings[0]}`); return 'ran'; }, { unsafe: (q: string) => { calls.push(`unsafe:${q}`); return 'unsafe-ran'; } });
    const tx = { get sql() { return sql; }, executeRaw(this: unknown, q: string) { calls.push(`raw:${q}`); return this === tx ? 'bound' : 'unbound'; } };
    const conn = { transaction: (cb: (t: unknown) => unknown) => cb(tx) };
    const ctx = { follow: { sink: pendingSink(() => {}) }, shadowActive: () => true, engine: conn, frame: null, inTransaction: false } as unknown as FollowContext;
    const out = followReservedTransaction(ctx, conn.transaction).call(conn, (t: any) => [typeof t.sql.unsafe, t.sql.unsafe('SELECT 1'), t.sql`SELECT 2`, t.executeRaw('SELECT 3')]);
    expect(out).toEqual(['function', 'unsafe-ran', 'ran', 'bound']);
    expect(calls).toEqual(['unsafe:SELECT 1', 'sql:SELECT 2', 'raw:SELECT 3']);
  });
});

describe('a rename through a callable handle\'s member on a reserved transaction', () => {
  test('counts as running while the transaction is open: a page ref read beside it is relation-level, never the page now at the slug (bundle p1 outside-voice#7)', async () => {
    const items: Invalidation[] = [];
    const sink = pendingSink((b) => { items.push(...b.items); });
    const engine = wrapped(sink);
    // A stand-in reserved connection (the driver's callable `sql` with its `unsafe`), followed with the same sink as the engine: one rename state.
    const sql = Object.assign(() => 'ran', { unsafe: (_q: string) => 'unsafe-ran' });
    const conn = { transaction: (cb: (t: unknown) => unknown) => cb({ get sql() { return sql; } }) };
    const ctx = { follow: { sink }, shadowActive: () => true, engine: conn, frame: null, inTransaction: false } as unknown as FollowContext;
    const release = Promise.withResolvers<void>();
    const open = followReservedTransaction(ctx, conn.transaction).call(conn, async (t: any) => {
      t.sql.unsafe(`UPDATE pages SET slug = 'x' WHERE slug = 'y'`); // may give a slug to another page until the transaction ends
      await release.promise;
    }) as Promise<void>;
    await engine.addTag(ALICE, 'beside-unsafe');
    await sink.settled();
    expect(tagItems(items)).toContainEqual({ kind: 'relation', relation: 'tags', reason: 'page_renamed' });
    expect(tagItems(items).some((i) => i.kind === 'rows')).toBe(false);
    release.resolve(); await open;
  });
});

describe('the follower while a write waits for its page-id read', () => {
  test('is not idle and does not settle until the write has published, yet the caller has its result while the read waits', async () => {
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
    const engine = wrapped(f);
    const h = holdPostRead();
    try {
      const tagged = engine.addTag(ALICE, 'post-read-tag');
      await h.at; // the primary has the tag now
      expect((await primary.getTags(ALICE)).includes('post-read-tag')).toBe(true);
      expect(f.published).toBe(1); // counted when it was sent: a stable rerun that read meanwhile sees it
      expect(f.idle()).toBe(false);
      expect(f.blocked()).toBeNull();
      await tagged; // never held for the read: a caller holding the only connection would wait on it
      let settled = false;
      const settling = f.settle().then(() => { settled = true; });
      await new Promise((r) => setTimeout(r, 50));
      expect(settled).toBe(false);
      expect(f.idle()).toBe(false);
      h.go();
      await settling;
      expect(settled).toBe(true);
    } finally { h.go(); h.restore(); }
  });

  test('a write that rejects ends its wait', async () => {
    const f = new ShadowFollower({ reads: { pauseMs: 0, read: async () => { throw new Error('no reads'); }, close: async () => {} } as never, send: () => true, rpc: async () => { throw new Error('no child'); } });
    const engine = wrapped(f);
    const real = primary.addTag;
    (primary as unknown as { addTag: unknown }).addTag = async () => { throw new Error('primary refused'); };
    try {
      await expect(engine.addTag(ALICE, 'post-read-tag')).rejects.toThrow('primary refused');
      await f.settle();
      expect(f.idle()).toBe(true);
    } finally { (primary as unknown as { addTag: unknown }).addTag = real; }
  });
});
