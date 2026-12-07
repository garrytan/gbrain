/**
 * Served guest-note reads for a remote caller (multi-user lane L3, slice g1; coordinator rulings EMBER-L3:0912-PST red 2
 * and EMBER-L3-g1-cap:1313-PST note 3). A guest mark rides only on a page the caller may read (guests/stamp-readable.ts):
 * the reader asks `readGuestRefPages` which referenced pages it may read, live or soft-deleted, then `readGuestMarks`
 * for the marks of those pages. Over the served wire both members run on the brain server for a client that chose the
 * arguments, so the server must apply the caller's own rules, as in process.
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens.
 *
 * 1. Protects (both served call paths: an ordinary call frame and a call in a transaction the caller holds):
 *    - `readGuestRefPages` sent by a remote caller with the privacy flag off answers only the pages that caller may read:
 *      another member's private page, a page whose readers leave the caller out, their soft-deleted twins and a page in
 *      a source outside the caller's grant do not come back, by id or by key; the open page, the page whose readers
 *      name the caller and a soft-deleted open page do; a page a purge hid for re-derivation (soft-deleted and marked
 *      `needs_rederive`) and a live page marked for re-derivation do not come back either, as get_page answers each as
 *      missing even with include_deleted (ops/get-page-projection.ts pageTrustForRead);
 *    - `readGuestMarks` answers the marks of a soft-deleted page the caller may read (as get_page include_deleted reads
 *      it), and still refuses the whole read, by name, when one id names a page the caller may not read, live or
 *      soft-deleted, or a page a purge hid for re-derivation;
 *    - a page a purge hid for re-derivation and then hard-deleted (deletePage, or a concept rebuild) between the read and the
 *      re-derivation check does not come back either: a page that is gone at the check is left out, and the marks are
 *      read before the pages are read again, so a page deleted between the two is left out by its mark;
 *    - a local caller's call over the same served client runs with the arguments it sent.
 * 2. Fails on: a server that refuses `readGuestRefPages` to a remote caller (red 2: a remote get_page of a guest note
 *    fails with engine_capability_missing), that runs it with the privacy flag or sources the client sent, or that
 *    refuses the marks of a readable soft-deleted page.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client). Synthetic data only.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'guest-refs-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: `${e.code ?? String(e.message)}${e.reason ? `:${e.reason}` : ''}`, value: null }));
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };

/**
 * [source, slug, frontmatter, soft-deleted, re-derive]: each page carries a guest mark. `purged` is soft-deleted and
 * marked for re-derivation the way a purge hides a derived page; `marked` is a live page marked for re-derivation.
 */
const PAGES: ReadonlyArray<[string, string, Record<string, unknown>, boolean, ('purged' | 'marked')?]> = [
  ['default', 'notes/open', {}, false],
  ['default', 'notes/hush', { visibility: 'private' }, false],
  ['default', 'notes/bob', { readable_by: ['bob-example'] }, false],
  ['default', 'notes/alice', { readable_by: ['alice-example'] }, false],
  ['team', 'notes/team', {}, false],
  ['default', 'notes/gone-open', {}, true],
  ['default', 'notes/gone-hush', { visibility: 'private' }, true],
  ['default', 'notes/gone-bob', { readable_by: ['bob-example'] }, true],
  ['default', 'notes/purged', {}, false, 'purged'],
  ['default', 'notes/rederive-live', {}, false, 'marked'],
];

for (const route of ['env', 'config'] as const) describeAddon(`served guest-note reads for a remote caller (${route} route)`, () => {
  let dir = '';
  let owner: RustEngine;
  let listener: ServedListener;
  let client: RustEngine;
  let aliceAccess: unknown;
  const id: Record<string, number> = {};

  const asAlice = <T,>(fn: () => Promise<T>) => withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(ALICE_CLAIM, fn)));
  /** The member sent as alice-example on an ordinary frame and inside a transaction she holds. */
  async function sendMember(member: string, args: unknown[]): Promise<{ frame: Outcome; txn: Outcome }> {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const frame = await asAlice(() => settle(conn.request('call', member, args)));
    const ref = await asAlice(() => conn.txn('begin', {})) as string;
    try {
      return { frame, txn: await asAlice(() => settle(conn.request('call', member, args, { txn: ref }))) };
    } finally { await asAlice(() => conn.txn('rollback', { txn: ref })).catch(() => undefined); }
  }
  const slugsOf = (out: Outcome) => (out.code !== 'ok' ? out.code : (out.value as Array<{ source_id: string; slug: string }>).map(r => `${r.source_id}:${r.slug}`).sort());
  const markIdsOf = (out: Outcome) => (out.code !== 'ok' ? out.code : (out.value as Array<{ page_id: number }>).map(r => Number(r.page_id)).sort((a, b) => a - b));

  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-guest-refs-${route}-`));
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
    await createRustSource(owner, 'team', {});
    for (const [sourceId, slug, frontmatter] of PAGES) {
      await owner.putPage(slug, NOTE(slug, `Guest text of ${slug}.`, frontmatter), { sourceId });
      expect(await owner.insertGuestMark({ sourceId, slug, audienceMember: 'alice-example', groupSlug: 'guests', senderLabel: 'Eve',
        writerKind: 'token', writerId: 'guest-token', requestId: `req-${slug}` })).toBe(1);
      id[`${sourceId}:${slug}`] = Number((await owner.getPage(slug, { sourceId }) as { id: number }).id);
    }
    for (const [sourceId, slug, , gone] of PAGES) if (gone) expect(await owner.softDeletePage(slug, { sourceId })).not.toBeNull();
    for (const [sourceId, slug, , , rederive] of PAGES) {
      if (!rederive) continue;
      const pageId = id[`${sourceId}:${slug}`]!;
      if (rederive === 'purged') expect((await owner.softDeleteDerivedPages([pageId], sourceId)).length).toBe(1);
      await owner.markNeedsRederive('pages', [String(pageId)], sourceId, null, 'purge: synthetic', rederive === 'purged' ? [String(pageId)] : []);
      expect(await owner.pageAwaitsRederive(pageId)).toBe(true);
    }
    await owner.putPage('notes/race', NOTE('notes/race', 'Guest text of notes/race.', { topic: 'hidden-until-rederived' }), { sourceId: 'default' });
    id['default:notes/race'] = Number((await owner.getPage('notes/race', { sourceId: 'default' }) as { id: number }).id);
    expect((await owner.softDeleteDerivedPages([id['default:notes/race']!], 'default')).length).toBe(1);
    await owner.markNeedsRederive('pages', [String(id['default:notes/race'])], 'default', null, 'purge: synthetic', [String(id['default:notes/race'])]);
    expect(await owner.pageAwaitsRederive(id['default:notes/race']!)).toBe(true);
    await owner.putPage('notes/race-late', NOTE('notes/race-late', 'Guest text of notes/race-late.', { topic: 'hidden-until-rederived' }), { sourceId: 'default' });
    id['default:notes/race-late'] = Number((await owner.getPage('notes/race-late', { sourceId: 'default' }) as { id: number }).id);
    expect((await owner.softDeleteDerivedPages([id['default:notes/race-late']!], 'default')).length).toBe(1);
    await owner.markNeedsRederive('pages', [String(id['default:notes/race-late'])], 'default', null, 'purge: synthetic', [String(id['default:notes/race-late'])]);
    await addMember(owner, 'dana-member');
    await setOwner(owner, 'dana-member');
    await addMember(owner, 'alice-example');
    await addMember(owner, 'bob-example');
    const minted = await mintLegacyToken(owner, { name: 'alice-key', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(owner, { kind: 'token', id: minted.id }, { member: 'alice-example' });
    const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(owner), engine: owner }).verifyAccessToken(minted.token) as unknown as AuthInfo;
    aliceAccess = await remoteCallerAccess(owner, auth, undefined, 'http');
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

  const READABLE = ['default:notes/alice', 'default:notes/gone-open', 'default:notes/open'];

  test('the guest ref pages, by id and by key, sent with the privacy flag off, are only the pages the caller may read', async () => {
    const ids = PAGES.map(([s, g]) => id[`${s}:${g}`]!);
    const keys = PAGES.map(([source_id, slug]) => ({ source_id, slug }));
    const byId = await sendMember('readGuestRefPages', [ids, [], false]);
    const byKey = await sendMember('readGuestRefPages', [[], keys, false]);
    const outside = await sendMember('readGuestRefPages', [[id['team:notes/team']!], [{ source_id: 'team', slug: 'notes/team' }], false]);
    expect({
      byId: { frame: slugsOf(byId.frame), txn: slugsOf(byId.txn) },
      byKey: { frame: slugsOf(byKey.frame), txn: slugsOf(byKey.txn) },
      outside: { frame: slugsOf(outside.frame), txn: slugsOf(outside.txn) },
    }).toEqual({ byId: { frame: READABLE, txn: READABLE }, byKey: { frame: READABLE, txn: READABLE }, outside: { frame: [], txn: [] } });
  });

  test('the guest marks of a soft-deleted page the caller may read answer, and an unreadable id refuses the whole read', async () => {
    const readable = [id['default:notes/open']!, id['default:notes/gone-open']!];
    const got: Record<string, unknown> = {};
    const ask = async (label: string, ids: number[]) => {
      const out = await sendMember('readGuestMarks', [ids]);
      got[label] = { frame: markIdsOf(out.frame), txn: markIdsOf(out.txn) };
    };
    await ask('readable, one soft-deleted', readable);
    for (const slug of ['notes/hush', 'notes/bob', 'notes/gone-hush', 'notes/gone-bob', 'notes/purged']) await ask(slug, [...readable, id[`default:${slug}`]!]);
    const REFUSED = 'permission_denied:read_out_of_scope';
    const both = (answer: unknown) => ({ frame: answer, txn: answer });
    expect(got).toEqual({
      'readable, one soft-deleted': both([...readable].sort((a, b) => a - b)),
      'notes/hush': both(REFUSED), 'notes/bob': both(REFUSED), 'notes/gone-hush': both(REFUSED), 'notes/gone-bob': both(REFUSED),
      'notes/purged': both(REFUSED),
    });
  });

  const outsideSnapshot = AsyncLocalStorage.snapshot();

  test('a page hidden for re-derivation and hard-deleted between the read and the check does not come back', async () => {
    const raceId = id['default:notes/race']!;
    const read = owner.readGuestRefPages;
    let purged = 0;
    const spy = spyOn(owner, 'readGuestRefPages').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['readGuestRefPages']>) {
      const rows = await read.apply(this, args);
      if (purged === 0 && rows.some(row => Number(row.id) === raceId)) { await outsideSnapshot(async () => { await owner.deletePage('notes/race', { sourceId: 'default' }); purged = (await owner.listPageRefsByIds([raceId])).length === 0 ? 1 : -1; }); }
      return rows;
    });
    try {
      const conn = servedConnectionOf(client) as unknown as Conn;
      const out = await asAlice(() => settle(conn.request('call', 'readGuestRefPages', [[raceId, id['default:notes/open']!], [], false])));
      expect({ purged, answer: slugsOf(out) }).toEqual({ purged: 1, answer: ['default:notes/open'] });
    } finally { spy.mockRestore(); }
  });

  test('a page hidden for re-derivation and deleted after the read\'s own page check still does not come back', async () => {
    const raceId = id['default:notes/race-late']!;
    const read = owner.readGuestRefPages;
    const refs = owner.listPageRefsByIds;
    let afterRead = false;
    let deleted = 0;
    const readSpy = spyOn(owner, 'readGuestRefPages').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['readGuestRefPages']>) {
      const rows = await read.apply(this, args);
      afterRead = true;
      return rows;
    });
    // The page is deleted just after the check reads which pages are still there, so only its mark can leave it out.
    const refsSpy = spyOn(owner, 'listPageRefsByIds').mockImplementation(async function (this: RustEngine, ...args: Parameters<RustEngine['listPageRefsByIds']>) {
      const rows = await refs.apply(this, args);
      if (afterRead && deleted === 0 && rows.some(row => Number(row.id) === raceId)) {
        await outsideSnapshot(async () => {
          await owner.deletePage('notes/race-late', { sourceId: 'default' });
          deleted = (await refs.call(owner, [raceId])).length === 0 ? 1 : -1;
        });
      }
      return rows;
    });
    try {
      const conn = servedConnectionOf(client) as unknown as Conn;
      const out = await asAlice(() => settle(conn.request('call', 'readGuestRefPages', [[raceId, id['default:notes/open']!], [], false])));
      expect({ deleted, answer: slugsOf(out) }).toEqual({ deleted: 1, answer: ['default:notes/open'] });
    } finally { readSpy.mockRestore(); refsSpy.mockRestore(); }
  });

  test('a local caller\'s call over the served client runs with the arguments it sent', async () => {
    const conn = servedConnectionOf(client) as unknown as Conn;
    const all = await settle(conn.request('call', 'readGuestRefPages', [[], PAGES.map(([source_id, slug]) => ({ source_id, slug })), false]));
    expect(slugsOf(all)).toEqual(PAGES.map(([s, g]) => `${s}:${g}`).sort());
  });
});
