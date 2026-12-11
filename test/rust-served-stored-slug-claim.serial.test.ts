/**
 * The stored-slug claim a served client sends with a write (multi-user Rust, ruling EMBER-mu-r9-item1-A). A page a
 * brain swapped from PGLite or Postgres can keep a slug that is not in normal form (a capital). The SQL engines keep that
 * spelling only for a write running under the `withStoredSlug` scope (an existing-page write the journal replays), and
 * store every other slug in its normal form. On a served brain the scope is an in-process store on the client, so the
 * client sends it on the frame as `stored_slug`, and the brain server treats it as a claim.
 *
 * 1. Protects (both served routes, inside a transaction the client holds):
 *    - a claim that names the put's target slug and a live page stored under that exact spelling, which the caller may
 *      read, in the source the put writes, keeps the spelling: the put changes that row in place;
 *    - a claim that is not byte-equal to the target, that names a page the caller's access record hides, a page of
 *      another source, a deleted page, or no page, is ignored: the put stores the normal form, as with no claim;
 *    - a frame with no claim takes the old path: the put stores the normal form, even when the transaction holds a lock on
 *      the exact capital key (a lock is not a claim, so a client cannot create a capital row by locking its key first);
 *    - the claim reads the put's source from its options (args[2]), never from a source a hostile PageInput carries;
 *    - a callback the owner calls back on the client carries the scope only when the claim held;
 *    - a remote caller's claim reads no page (no existence oracle): a read never consults it, and a source outside the
 *      caller's member claim is not checked, so the reply is the same whether or not the page lives there.
 * 2. Fails on: a server that drops the claim (the scoped write lands on a lowercase twin), one that trusts it unchecked
 *    (a hostile client creates or moves capital rows it may not address), one that reads a held lock as a claim, one
 *    that takes the source from the first object argument, or one that reads a page for a claim outside the caller's grant.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, frames through the served
 *    client's own request path).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { currentStoredSlug, withStoredSlug } from '../src/core/utils.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'stored-slug-claim-owner-token';
/** A world-only caller: no identity, so a private page never reads. */
const WORLD = { identity: [], audience: null, audienceIdentities: [] };
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};

const row = (id: string, slug: string, extra: Record<string, unknown> = {}) => {
  const now = new Date().toISOString();
  return { id, source_id: 'default', slug, type: 'note', title: slug, compiled_truth: 'Old.', timeline: '', frontmatter: '{}',
    knowledge_revision: randomUUID(), created_at: now, updated_at: now, ...extra };
};

/**
 * One put inside a transaction the client holds, rolled back after, so every case starts from the seeded rows. `claim`
 * is the stored-slug scope the client's request path sends on the put's frame; `lock` takes that exact key first, its
 * frame sent under the stored-slug scope of the same slug (so the owner's lockPageKeys keeps the capital key), and the
 * put after it runs with no scope unless `claim` names one.
 */
async function putInTxn(slug: string, opts: { claim?: string; sourceId?: string; access?: unknown; lock?: boolean; pageSourceId?: string } = {}): Promise<string> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const ref = await conn.txn('begin', {}) as string;
  try {
    const sourceId = opts.sourceId ?? 'default';
    if (opts.lock) await withStoredSlug(slug, () => conn.request('call', 'lockPageKeys', [[{ sourceId, slug }]], { txn: ref }));
    // `pageSourceId` puts a source in the PageInput (args[1]), where a hostile client would; the put's own is args[2].
    const input = { type: 'note', title: 'New', compiled_truth: 'New.', timeline: '', ...(opts.pageSourceId ? { sourceId: opts.pageSourceId } : {}) };
    const send = () => conn.request('call', 'putPage', [slug, input, { sourceId }], { txn: ref });
    const scoped = opts.claim === undefined ? send : () => withStoredSlug(opts.claim!, send);
    const page = await (opts.access ? withCallerAccess(opts.access as never, scoped) : scoped()) as { slug: string };
    return page.slug;
  } finally { await conn.txn('rollback', { txn: ref }).catch(() => undefined); }
}

for (const route of ['env', 'config'] as const) describeAddon(`a served write's stored-slug claim (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-stored-slug-claim-${route}-`));
    if (route === 'env') process.env.GBRAIN_RUST_MULTIUSER = '1';
    else {
      delete process.env.GBRAIN_RUST_MULTIUSER;
      const seed = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
      await seed.connect({ engine: 'rust', database_path: dir } as never);
      await seed.setConfig(RUST_MULTIUSER_CONFIG_KEY, 'true');
      await seed.disconnect();
    }
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    expect(owner.multiuser).toBe(true);
    // Capital rows go in the way a shadow seed stores a primary's spelling (a Rust put never stores one), before any
    // write, since a seed needs a store that has committed nothing.
    const store = await (owner as unknown as { storeFor(member: string): Promise<{ brain: { importRelation(...args: unknown[]): Promise<unknown> } }> }).storeFor('getPage');
    await store.brain.importRelation('seed-stored-slug-claim', 'pages', [
      row('91001', 'Notes/Cap'),
      row('91002', 'Notes/Gone', { deleted_at: new Date().toISOString() }),
      row('91003', 'Notes/Secret', { frontmatter: '{"visibility":"private"}' }),
    ], null);
    await createRustSource(owner, 'team', {});
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('a claim naming the target and a live page the caller may read keeps the stored spelling', async () => {
    expect({
      entitled: await putInTxn('Notes/Cap', { claim: 'Notes/Cap' }),
      world: await putInTxn('Notes/Cap', { claim: 'Notes/Cap', access: WORLD }),
    }).toEqual({ entitled: 'Notes/Cap', world: 'Notes/Cap' });
  });

  test('a hostile claim is ignored: the put stores the normal form, as with no claim', async () => {
    expect({
      'not byte-equal to the target': await putInTxn('NOTES/CAP', { claim: 'Notes/Cap' }),
      'a page the caller may not read': await putInTxn('Notes/Secret', { claim: 'Notes/Secret', access: WORLD }),
      'a page of another source': await putInTxn('Notes/Cap', { claim: 'Notes/Cap', sourceId: 'team' }),
      'a deleted page': await putInTxn('Notes/Gone', { claim: 'Notes/Gone' }),
      'no page': await putInTxn('Notes/None', { claim: 'Notes/None' }),
    }).toEqual({
      'not byte-equal to the target': 'notes/cap',
      'a page the caller may not read': 'notes/secret',
      'a page of another source': 'notes/cap',
      'a deleted page': 'notes/gone',
      'no page': 'notes/none',
    });
  });

  test('a claim reads the put\'s source from its options, never from a source a hostile PageInput carries', async () => {
    // The PageInput names default, where Notes/Cap lives; the put writes team, where no Notes/Cap lives.
    expect(await putInTxn('Notes/Cap', { claim: 'Notes/Cap', sourceId: 'team', pageSourceId: 'default' })).toBe('notes/cap');
  });

  test('a remote caller\'s claim reads no page: the same reply whether or not the page lives in a source it is not granted', async () => {
    // A member claim that grants team only; Notes/Cap lives in default, Notes/Absent nowhere. Neither call reads a
    // page to check the claim (a read never consults it; a write outside the grant is not checked): the owner reads no
    // page at all during these frames.
    const team = { clientId: 'stored-slug-claim-member', sourceId: 'team', allowedSources: ['team'] };
    const probes: string[] = [];
    const proto = Object.getPrototypeOf(owner) as { readPageSnapshot: (...a: unknown[]) => unknown };
    const real = proto.readPageSnapshot;
    proto.readPageSnapshot = function (this: unknown, ...a: unknown[]) {
      probes.push(`${String(a[0])} in ${(a[1] as { sourceId?: string } | undefined)?.sourceId}`);
      return real.apply(this, a);
    };
    const reply = async (slug: string, member: string, args: unknown[]) => {
      const conn = servedConnectionOf(client) as unknown as Conn;
      const ref = await conn.txn('begin', {}) as string;
      try {
        const send = () => withStoredSlug(slug, () => conn.request('call', member, args, { txn: ref }));
        return await withRemoteCaller(true, () => withMemberClaim(team, send)).then(v => ({ ok: v }), (e: Error) => ({ error: e.message.replaceAll(slug, '<slug>') }));
      } finally { await conn.txn('rollback', { txn: ref }).catch(() => undefined); }
    };
    try {
      const answers = async (slug: string) => ({
        getTags: await reply(slug, 'getTags', [slug, { sourceId: 'default' }]),
        getVersions: await reply(slug, 'getVersions', [slug, { sourceId: 'default' }]),
        putPage: await reply(slug, 'putPage', [slug, { type: 'note', title: 'T', compiled_truth: 'B.', timeline: '' }, { sourceId: 'default' }]),
      });
      const live = await answers('Notes/Cap');
      expect(await answers('Notes/Absent')).toEqual(live);
      expect(probes).toEqual([]);
    } finally { proto.readPageSnapshot = real; }
  });

  test('a callback carries the stored-slug scope back to the client only when the owner\'s claim held', async () => {
    // The owner's putPage is replaced, for this test, by one that calls a function the PageInput carries: the served
    // wire sends it back to the client as a cbcall, and the function reports the scope it runs under there.
    const proto = Object.getPrototypeOf(owner) as { putPage: (...a: unknown[]) => unknown };
    const real = proto.putPage;
    proto.putPage = function (this: unknown, ...a: unknown[]) {
      const probe = (a[1] as { probe?: unknown } | undefined)?.probe;
      return typeof probe === 'function' ? (probe as () => Promise<string>)().then(seen => ({ slug: seen })) : real.apply(this, a);
    };
    const seen = async (slug: string, claim: string) => {
      const conn = servedConnectionOf(client) as unknown as Conn;
      const ref = await conn.txn('begin', {}) as string;
      try {
        const input = { type: 'note', title: 'T', compiled_truth: 'B.', timeline: '', probe: async () => currentStoredSlug() ?? 'no scope' };
        return (await withStoredSlug(claim, () => conn.request('call', 'putPage', [slug, input, { sourceId: 'default' }], { txn: ref })) as { slug: string }).slug;
      } finally { await conn.txn('rollback', { txn: ref }).catch(() => undefined); }
    };
    try {
      expect({
        held: await seen('Notes/Cap', 'Notes/Cap'),
        'no page': await seen('Notes/None', 'Notes/None'),
        'a deleted page': await seen('Notes/Gone', 'Notes/Gone'),
      }).toEqual({ held: 'Notes/Cap', 'no page': 'no scope', 'a deleted page': 'no scope' });
    } finally { proto.putPage = real; }
  });

  test('outside a transaction, a write under a stored-slug scope is refused and a read sends no scope', async () => {
    // EMBER-mu-1c N7: the owner checks a claim only on a transaction the client holds, so a scoped write outside one is
    // refused (nothing is written), and the client sends the scope only on a listed write it reaches.
    const conn = servedConnectionOf(client) as unknown as Conn;
    const code = (p: Promise<unknown>) => p.then(() => 'ran', (e: { code?: string }) => e?.code ?? String(e));
    const input = { type: 'note', title: 'New', compiled_truth: 'New.', timeline: '' };
    expect({
      put: await withStoredSlug('Notes/Cap', () => code(conn.request('call', 'putPage', ['Notes/Cap', input, { sourceId: 'default' }]))),
      read: await withStoredSlug('Notes/Cap', () => conn.request('call', 'getTags', ['Notes/Cap'])),
      'put of another slug': await withStoredSlug('Notes/Cap', () => code(conn.request('call', 'putPage', ['Notes/Other', input, { sourceId: 'default' }]))),
      page: ((await owner.getPage('Notes/Cap')) as { compiled_truth?: string } | null)?.compiled_truth,
    }).toEqual({ put: 'engine_capability_missing', read: [], 'put of another slug': 'ran', page: 'Old.' });
    await owner.deletePage('notes/other').catch(() => undefined);
  });

  test('a frame with no claim takes the old path, even when the transaction holds the exact capital key', async () => {
    expect({
      plain: await putInTxn('Notes/Cap'),
      'locked existing key': await putInTxn('Notes/Cap', { lock: true }),
      'locked new key': await putInTxn('Notes/None', { lock: true }),
    }).toEqual({ plain: 'notes/cap', 'locked existing key': 'notes/cap', 'locked new key': 'notes/none' });
  });
});
