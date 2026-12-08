/**
 * The g2 rules of the served argument scope (multi-user lane L3, slice g2; coordinator rulings EMBER-L3-noclaim:1809-PST
 * item 1 and EMBER-L3-served-findings:1824-PST): a remote caller's member call is answered within the source grant of
 * its member claim, from the arguments it sent, under the brain's remote read policy, and a call that names no granted
 * source gets the closed answer (what a caller with no readable source gets).
 *
 * Mode: each block runs on one route that turns multi-user mode on: `env` sets GBRAIN_RUST_MULTIUSER=1 in-run (after the
 * preload), as the other served files do; `config` leaves it unset and writes the brain's own config row
 * engine.rust.multiuser = true before the owner opens.
 *
 * 1. Protects (both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - a call with no member claim reads nothing and says no more than a caller with no readable source learns: the
 *      unscoped-read probe answers "nothing readable" (true), and a page read answers no page;
 *    - a source argument is narrowed to the grant, never replaced by it: the unscoped-read probe judges the sources the
 *      caller named (a granted source with no page is not readable), an empty source list on an open loop list reads no
 *      loop, and a list left out reads the grant;
 *    - a page-id read refuses a page in a source outside the claim's grant even when the page policy lets the caller read
 *      it, except a default-source core page (always_load) for a caller with no allowlist (the core block a bound caller
 *      reads in process); any other default-source page stays refused; the core check reads the named pages only, so a
 *      readable core page after 200 private core pages still reads, and an ordinary page is refused without a core list;
 *    - the version history page rows (Ask B, served/remote-output-guard.ts) apply the same rule: for a caller with no
 *      allowlist the default core pages come back by id and by slug, an ordinary default page does not;
 *    - the private-slug probe takes at most 64 slugs of at most 4096 bytes each, and checks the (granted source, slug)
 *      pairs in batches of at most 1024 pairs and 1 MiB of slugs, so one call cannot make the owner build every pair of
 *      a long list and a wide grant at once, or copy one long slug across a whole batch; a source named twice is read
 *      once, a probe of more than 64 MiB of (source, slug) bytes is refused, and a cancelled call stops between batches,
 *      on an ordinary frame and in a transaction the caller holds; a private page in the trash answers as a missing slug;
 *    - a call in a transaction the caller holds keeps a deadline more than 2^31 ms away (it runs every batch), and a call
 *      cancelled, or past its deadline, while the server still resolves its store never runs; a call that reuses the id
 *      of a running held-transaction call (a held-transaction call, an ordinary call, a replay of a stored request, or a
 *      transaction frame) is refused (`duplicate_id`), and the running call still stops on a cancel frame or a closed
 *      connection; a call in a held transaction or a transaction frame that reuses the id of a running ordinary call,
 *      and a transaction frame that reuses the id of a held-transaction call sent before it in the same write, are
 *      refused the same way;
 *    - a client that reuses a live call id in every shape (a held-transaction call, an ordinary call, a replay, an attach,
 *      a transaction frame, frames in one write) changes no call, result or data of another client, and the server
 *      stays up (the class boundary of the id-reuse residuals);
 *    - the backlinks target check refuses a slug of more than 4096 bytes, reads a repeated source once, and reads its
 *      pages at most 1024 refs and 1 MiB of slugs at a time, stopping when the call is cancelled;
 *    - the page policy is the brain's remote read policy for the caller, or stricter when the client asks: on a brain
 *      whose operator relaxed privacy for remote reads (and holds no member-access restriction) a private page reads as
 *      it does in process; on a brain that hides private pages it never reads.
 * 2. Fails on: a server that answers a call with no claim as "your sources hold readable pages"; that reads the grant in
 *    place of the sources the caller named; that admits a page id outside the grant; that hides a private page from
 *    a remote caller of a relaxed brain while in process it reads; that admits a non-core default page by id to a caller
 *    bound to another source; that refuses a readable core page that sorts after the first page of the core list; that
 *    lists the whole core set to judge one page id; that builds the pairs of an unbounded slug list or batch; that reads
 *    a repeated source once per repeat; that keeps reading batches for a cancelled call, in a held transaction too; that
 *    answers a private page in the trash as a readable one; that sends a backlinks target check unbounded; that ends a
 *    held-transaction call with a far deadline at once; that runs a held-transaction call cancelled, or past its deadline,
 *    before it started; or that lets a reused call id (a call, a replay or a transaction frame) answer for a running
 *    held-transaction call or take its cancel (a transaction frame in the same write as the call too), or a
 *    held-transaction call reuse a running ordinary call's id; or that lets one client's reused id reach another
 *    client's calls, results or data, or stop the server.
 * 3. Seam: none below the engine (a real owner, a real v3 listener, a real served client, raw frames through the served
 *    client); the local answers are the owner's own calls.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { REMOTE_PRIVATE_PAGES_KEY, __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { remoteArgScope } from '../src/core/rust-engine/served/remote-arg-scope.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import { withStatementDeadline } from '../src/core/statement-deadline.ts';
import net, { type Socket } from 'node:net';
import { encodeLengthFrame, readLengthFrames, byteBudget } from '../src/core/rust-engine/served/framing.ts';
import { decodeError, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath, RUST_MULTIUSER_CONFIG_KEY } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'g2-rules-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
const ids: Record<string, number> = {};

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; reason?: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> =>
  p.then(value => ({ code: 'ok', value }), (e: { code?: string; reason?: string; message?: string }) => ({ code: e.code ?? String(e.message), reason: e.reason, value: null }));
/** A world-only remote caller: no identity, so a private page reads only where the brain's policy lets it. */
const WORLD = { identity: [], audience: null, audienceIdentities: [] };
const asCaller = <T,>(fn: () => Promise<T>, claim: MemberClaim | null) =>
  withRemoteCaller(true, () => withCallerAccess(WORLD as never, () => withMemberClaim(claim, fn)));

/** The member sent under `claim` on an ordinary frame and inside a transaction the caller holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null): Promise<{ frame: Outcome; txn: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const frame = await asCaller(() => settle(conn.request('call', member, args)), claim);
  const ref = await asCaller(() => conn.txn('begin', {}), claim) as string;
  try {
    return { frame, txn: await asCaller(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asCaller(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

type Row = Record<string, unknown>;
type Pick = (v: unknown) => unknown;
const same: Pick = v => v;
const field = (...keys: string[]): Pick => v => (Array.isArray(v) ? (v as Row[]).map(r => keys.map(k => String(r[k])).join(':')).sort() : v);
const sorted: Pick = v => (Array.isArray(v) ? [...(v as string[])].sort() : v);
const count: Pick = v => (Array.isArray(v) ? v.length : v);
const view = (out: Outcome, pick: Pick): unknown => (out.code === 'ok' ? pick(out.value) : `${out.code}:${out.reason}`);
const both = async (member: string, args: unknown[], claim: MemberClaim | null, pick: Pick) => {
  const { frame, txn } = await sendMember(member, args, claim);
  return { frame: view(frame, pick), txn: view(txn, pick) };
};
const twice = (answer: unknown) => ({ frame: answer, txn: answer });

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>> };
/** A raw v3 connection to the listener, for frames the served client never sends (a reused call id). */
function rawPeer(): Promise<Peer> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(f: Record<string, unknown>) => void> = [];
      readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
      resolve({ socket, send: f => socket.write(encodeLengthFrame(f)!), next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise(r => waiters.push(r)) });
    });
    socket.on('error', () => {});
  });
}
const withTimeout = <T,>(p: Promise<T>, ms: number) => Promise.race([p, Bun.sleep(ms).then(() => 'timed out' as const)]);
const errorOf = (frame: Record<string, unknown>) => decodeError(frame.error as Wire) as { code?: string; reason?: string };

const claim = (sourceId: string, allowedSources: string[] | null): MemberClaim => ({ clientId: 'g2-client', sourceId, allowedSources });
/** A caller granted three sources, one of them (`spare`) with no page. */
const WIDE = claim('default', ['default', 'team', 'spare']);
/** A caller bound to one source, with no allowlist. */
const BOUND_DEFAULT = claim('default', null);
const BOUND_TEAM = claim('team', null);
/** A caller whose allowlist leaves `default` out. */
const TEAM_LIST = claim('team', ['team', 'spare']);
const PROBE_OPTS = { facts: false, excludePrivate: true };
const VARIANTS = { types: ['note'], slugPatterns: [], probes: ['%open%', '%secret%'], limit: 20 };
const SLUGS = ['notes/open', 'notes/secret'];
/** Seventeen more granted sources (one page, in the last): 64 slugs then make more than one batch of 1024 pairs. */
const BULK = Array.from({ length: 17 }, (_, i) => `bulk-${i}`);
const BULK_CLAIM = claim('default', ['default', ...BULK]);

for (const route of ['env', 'config'] as const) describeAddon(`the g2 rules of the served argument scope (${route} route)`, () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), `gbrain-g2-rules-${route}-`));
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
    await createRustSource(owner, 'spare', {});
    await owner.putPage('notes/open', NOTE('Open', 'Open text.'), { sourceId: 'default' });
    await owner.putPage('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }), { sourceId: 'default' });
    await owner.putPage('notes/team', NOTE('Team', 'Team text.'), { sourceId: 'team' });
    // A core page: the default core block a caller bound to another source reads in process (core-memory.ts sessionCoreSources).
    await owner.putPage('notes/core', NOTE('Core', 'Core text.', { always_load: true }), { sourceId: 'default' });
    // 200 private core pages that sort first, then a readable core page after them (past the core list's first rows).
    for (let i = 0; i < 200; i++) {
      await owner.putPage(`notes/c-hidden-${String(i).padStart(3, '0')}`, NOTE('Hidden', 'Hidden text.', { always_load: true, visibility: 'private' }), { sourceId: 'default' });
    }
    await owner.putPage('notes/z-core', NOTE('Late core', 'Late core text.', { always_load: true }), { sourceId: 'default' });
    for (const id of BULK) await createRustSource(owner, id, {});
    // A page in the last granted source: its pair falls in the last batch of the private-slug probe.
    await owner.putPage('notes/bulk', NOTE('Bulk', 'Bulk text.'), { sourceId: BULK[BULK.length - 1]! });
    for (const [key, slug, sourceId] of [['open', 'notes/open', 'default'], ['team', 'notes/team', 'team'], ['core', 'notes/core', 'default'], ['late', 'notes/z-core', 'default']] as const) {
      ids[key] = Number((await owner.getPage(slug, { sourceId }))!.id);
    }
    // A private page in the trash: the guest marks read admits a deleted page only where the page policy reads it.
    await owner.putPage('notes/gone', NOTE('Gone', 'Gone text.', { visibility: 'private' }), { sourceId: 'default' });
    ids.gone = Number((await owner.getPage('notes/gone', { sourceId: 'default' }))!.id);
    await owner.softDeletePage('notes/gone', { sourceId: 'default' });
    for (const sourceId of ['default', 'team']) {
      await owner.upsertOpenLoop({ sourceId, dedupKey: `loop-${sourceId}`, loopType: 'unanswered_inbound', summary: `A ${sourceId} loop`, evidence: [], detector: 'manual' });
    }
    __resetPrivateVisibilityCacheForTests();
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
    client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: `gbrain+tcp://127.0.0.1:${listener.port}`, token: TOKEN } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    await client?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    __resetPrivateVisibilityCacheForTests();
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('a call with no member claim gets the closed answer: nothing readable, no page, on both routes', async () => {
    expect({
      probe: await both('readSourcesNotReadable', [['default'], PROBE_OPTS], null, same),
      page: await both('getPage', ['notes/open', { sourceId: 'default' }], null, same),
    }).toEqual({ probe: twice(true), page: twice(null) });
  });

  test('a source argument is narrowed to the grant, never replaced by it, on both routes', async () => {
    // The local answer the remote caller must match: a granted source with no page reads nothing while others hold pages.
    const local = { spare: await owner.readSourcesNotReadable(['spare'], PROBE_OPTS) };
    expect(local).toEqual({ spare: true });
    expect({
      'probe of a granted source with no page': await both('readSourcesNotReadable', [['spare'], PROBE_OPTS], WIDE, same),
      'probe of a source outside the grant': await both('readSourcesNotReadable', [['nowhere'], PROBE_OPTS], WIDE, same),
      'probe of a granted source with a page': await both('readSourcesNotReadable', [['default'], PROBE_OPTS], BOUND_DEFAULT, same),
      'loops of an empty source list': await both('listOpenLoops', [{ sourceIds: [] }], WIDE, field('source_id')),
      'loops of a list partly outside the grant': await both('listOpenLoops', [{ sourceIds: ['team', 'nowhere'] }], WIDE, field('source_id')),
      'loops with the list left out': await both('listOpenLoops', [{}], WIDE, field('source_id')),
      'loops of a list partly outside a bound grant': await both('listOpenLoops', [{ sourceIds: ['default', 'team'] }], BOUND_DEFAULT, field('source_id')),
      'page probe of a granted source list': await both('probeTargetRows', ['notes/open', { sourceIds: ['default'] }, false], WIDE, count),
      'page probe of a source list narrower than the grant': await both('probeTargetRows', ['notes/open', { sourceIds: ['team'] }, false], WIDE, count),
      'page probe of an empty source list': await both('probeTargetRows', ['notes/open', { sourceIds: [] }, false], WIDE, count),
    }).toEqual({
      'probe of a granted source with no page': twice(local.spare),
      'probe of a source outside the grant': twice(true),
      'probe of a granted source with a page': twice(false),
      // The closed answer. The store itself reads an empty list as every source (open-loops.ts); the open_loops op never
      // sends one, so a served caller that does reads no loop.
      'loops of an empty source list': twice([]),
      'loops of a list partly outside the grant': twice(['team']),
      'loops with the list left out': twice(['default', 'team']),
      'loops of a list partly outside a bound grant': twice(['default']),
      'page probe of a granted source list': twice(1),
      'page probe of a source list narrower than the grant': twice(0),
      'page probe of an empty source list': twice(0),
    });
  });

  test('the version history page rows (Ask B output guard) keep the default core block for a caller with no allowlist, and no other default page', async () => {
    const rows = (v: unknown) => (Array.isArray(v) ? (v as Array<{ id: unknown }>).map(r => Object.keys(ids).find(k => ids[k] === Number(r.id)) ?? `unknown:${String(r.id)}`).sort() : v);
    const spec = { ids: [ids.core, ids.late, ids.open, ids.team], slug: 'notes/zz-missing' };
    expect({
      'caller bound to team with no allowlist': await both('readVersionHistoryPageRows', [spec], BOUND_TEAM, rows),
      'caller whose allowlist leaves default out': await both('readVersionHistoryPageRows', [spec], TEAM_LIST, rows),
      'caller bound to default with no allowlist': await both('readVersionHistoryPageRows', [spec], BOUND_DEFAULT, rows),
      'a default core slug, caller bound to team with no allowlist': await both('readVersionHistoryPageRows', [{ ids: [], slug: 'notes/core' }], BOUND_TEAM, rows),
      'a default slug, caller bound to team with no allowlist': await both('readVersionHistoryPageRows', [{ ids: [], slug: 'notes/open' }], BOUND_TEAM, rows),
    }).toEqual({
      // The core pages of the default source cross for a caller with no allowlist, as in process; an ordinary default page does not.
      'caller bound to team with no allowlist': twice(['core', 'late', 'team']),
      'caller whose allowlist leaves default out': twice(['team']),
      'caller bound to default with no allowlist': twice(['core', 'late', 'open']),
      'a default core slug, caller bound to team with no allowlist': twice(['core']),
      'a default slug, caller bound to team with no allowlist': twice([]),
    });
  });

  test('a page-id read refuses a page outside the claim\'s grant, except the default core block of a caller with no allowlist', async () => {
    const REFUSED = 'permission_denied:read_out_of_scope';
    expect({
      'a default core page, caller bound to team with no allowlist': await both('readPageDateFieldsByIds', [[ids.core]], BOUND_TEAM, count),
      'a readable default core page after 200 private ones, caller bound to team': await both('readPageDateFieldsByIds', [[ids.late]], BOUND_TEAM, count),
      'a default core page, caller whose allowlist leaves default out': await both('readPageDateFieldsByIds', [[ids.core]], TEAM_LIST, count),
      'a default core page and a default page, caller bound to team': await both('readPageDateFieldsByIds', [[ids.core, ids.open]], BOUND_TEAM, count),
      'a team page, caller bound to default': await both('readPageDateFieldsByIds', [[ids.team]], BOUND_DEFAULT, count),
      'a default page, caller whose allowlist leaves default out': await both('readPageDateFieldsByIds', [[ids.open]], TEAM_LIST, count),
      'a default page, caller bound to team with no allowlist': await both('readPageDateFieldsByIds', [[ids.open]], BOUND_TEAM, count),
      'a team page, caller granted team': await both('readPageDateFieldsByIds', [[ids.team]], WIDE, count),
      'a team page, no claim': await both('readPageDateFieldsByIds', [[ids.team]], null, count),
      'a default page, no claim': await both('readPageDateFieldsByIds', [[ids.open]], null, count),
      'a default core page, no claim': await both('readPageDateFieldsByIds', [[ids.core]], null, count),
    }).toEqual({
      'a team page, caller bound to default': twice(REFUSED),
      'a default page, caller whose allowlist leaves default out': twice(REFUSED),
      'a default core page, caller bound to team with no allowlist': twice(1),
      'a readable default core page after 200 private ones, caller bound to team': twice(1),
      'a default core page, caller whose allowlist leaves default out': twice(REFUSED),
      'a default core page and a default page, caller bound to team': twice(REFUSED),
      // Only the core block crosses: an ordinary default page is outside a team-bound caller's sources, as in process.
      'a default page, caller bound to team with no allowlist': twice(REFUSED),
      'a team page, caller granted team': twice(1),
      'a team page, no claim': twice(REFUSED),
      'a default page, no claim': twice(REFUSED),
      'a default core page, no claim': twice(REFUSED),
    });
  });

  test('the core check of a page-id read reads only the named pages, never the core list', async () => {
    const lists: unknown[] = [];
    const orig = owner.listCorePageRows;
    const spy = spyOn(owner, 'listCorePageRows').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['listCorePageRows']>) {
      lists.push(args[0]);
      return orig.apply(this, args);
    }) as never);
    let ordinary: unknown;
    let core: unknown;
    try {
      ordinary = await both('readPageDateFieldsByIds', [[ids.open]], BOUND_TEAM, count);
      core = await both('readPageDateFieldsByIds', [[ids.core]], BOUND_TEAM, count);
    } finally { spy.mockRestore(); }
    expect({ ordinary, core, lists: lists.length }).toEqual({ ordinary: twice('permission_denied:read_out_of_scope'), core: twice(1), lists: 0 });
  });

  test('the private-slug probe bounds each slug, and its batches by bytes as well as pairs', async () => {
    const LONG = 4096;
    const long = (i: number) => `notes/${String(i).padStart(3, '0')}-`.padEnd(LONG, 'x');
    const bytes: number[] = [];
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      bytes.push(args[0].reduce((n, r) => n + Buffer.byteLength(r.slug, 'utf8'), 0));
      return orig.apply(this, args);
    }) as never);
    let tooLong: unknown;
    let full: unknown;
    const list = Array.from({ length: 64 }, (_, i) => long(i));
    try {
      tooLong = await both('readPrivateOnlySlugs', [['notes/open', `${long(0)}y`], { sourceIds: ['default', ...BULK] }], BULK_CLAIM, sorted);
      full = await both('readPrivateOnlySlugs', [list, { sourceIds: ['default', ...BULK] }], BULK_CLAIM, sorted);
    } finally { spy.mockRestore(); }
    // 64 slugs of 4 KiB in 18 sources fill a 1 MiB batch every 256 pairs: about 5 batches a call, on the frame and the txn.
    expect({ tooLong, full, batches: bytes.length > 0 && bytes.length <= 12 && bytes.every(n => n <= 1 << 20) }).toEqual({
      tooLong: twice('permission_denied:slug_too_long'),
      full: twice([...list].sort()),
      batches: true,
    });
  });

  test('the private-slug probe reads a repeated source once, and refuses more than 64 MiB of pairs in all', async () => {
    const pairs: number[] = [];
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      pairs.push(args[0].length);
      return orig.apply(this, args);
    }) as never);
    const absent = ['notes/none-a', 'notes/none-b', 'notes/none-c'];
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    // 257 granted sources (none need to exist): 64 slugs of 4 KiB each then make just over 64 MiB of pairs.
    const ghosts = Array.from({ length: 257 }, (_, i) => `ghost-${i}`);
    let repeated: unknown;
    let tooLarge: unknown;
    try {
      repeated = await both('readPrivateOnlySlugs', [absent, { sourceIds: Array(1024).fill('default') }], BOUND_DEFAULT, sorted);
      tooLarge = await both('readPrivateOnlySlugs', [long, { sourceIds: ghosts }], claim('default', ghosts), sorted);
    } finally { spy.mockRestore(); }
    expect({ repeated, tooLarge, pairs: pairs.reduce((n, k) => n + k, 0) }).toEqual({
      repeated: twice(absent),
      tooLarge: twice('permission_denied:probe_too_large'),
      // One pair per slug, on the frame and in the transaction.
      pairs: 6,
    });
  });

  test('a cancelled private-slug probe stops before its next batch', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    const ctrl = new AbortController();
    let calls = 0;
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      calls += 1;
      const answer = await orig.apply(this, args);
      ctrl.abort();
      return answer;
    }) as never);
    const scoped = remoteArgScope(owner, 'readPrivateOnlySlugs', (...args) => owner.readPrivateOnlySlugs(...(args as Parameters<RustEngine['readPrivateOnlySlugs']>)), () => true)!;
    let outcome: string;
    try {
      outcome = await withRequestSignal(ctrl.signal, () => asCaller(() => scoped(long, { sourceIds: ['default', ...BULK] }), BULK_CLAIM))
        .then(() => 'answered', (e: { name?: string }) => String(e.name));
    } finally { spy.mockRestore(); }
    expect({ outcome, calls }).toEqual({ outcome: 'AbortError', calls: 1 });
  });

  test('a cancelled private-slug probe in a transaction the caller holds stops before its next batch', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    const ctrl = new AbortController();
    let calls = 0;
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      calls += 1;
      const answer = await orig.apply(this, args);
      // The client cancels after the first batch; the cancel frame reaches the server before the next batch starts.
      if (calls === 1) { ctrl.abort(); await Bun.sleep(100); }
      return answer;
    }) as never);
    const conn = servedConnectionOf(client) as unknown as Conn;
    const ref = await asCaller(() => conn.txn('begin', {}), BULK_CLAIM) as string;
    let outcome: Outcome;
    try {
      outcome = await withRequestSignal(ctrl.signal, () => asCaller(() =>
        settle(conn.request('call', 'readPrivateOnlySlugs', [long, { sourceIds: ['default', ...BULK] }], { txn: ref })), BULK_CLAIM));
      // A server that keeps reading reaches the next batch at once; one that stopped stays at one call.
      const until = Date.now() + 1000;
      while (calls < 2 && Date.now() < until) await Bun.sleep(20);
    } finally {
      spy.mockRestore();
      await asCaller(() => conn.txn('rollback', { txn: ref }), BULK_CLAIM).catch(() => undefined);
    }
    expect({ cancelled: outcome.code !== 'ok', calls }).toEqual({ cancelled: true, calls: 1 });
  });

  test('a call in a transaction the caller holds with a deadline more than 2^31 ms away runs every batch', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    let calls = 0;
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      calls += 1;
      const answer = await orig.apply(this, args);
      // A deadline timer that overflowed fires within a millisecond: give it that time before the next batch.
      await Bun.sleep(5);
      return answer;
    }) as never);
    const conn = servedConnectionOf(client) as unknown as Conn;
    const ref = await asCaller(() => conn.txn('begin', {}), BULK_CLAIM) as string;
    let outcome: Outcome;
    try {
      const startedAt = Date.now();
      outcome = await withStatementDeadline({ startedAt, deadlineAt: startedAt + 2 ** 32, expired: false }, () => asCaller(() =>
        settle(conn.request('call', 'readPrivateOnlySlugs', [long, { sourceIds: ['default', ...BULK] }], { txn: ref })), BULK_CLAIM));
    } finally {
      spy.mockRestore();
      await asCaller(() => conn.txn('rollback', { txn: ref }), BULK_CLAIM).catch(() => undefined);
    }
    expect({ code: outcome.code, slugs: (outcome.value as string[] | null)?.length, many: calls > 1 }).toEqual({ code: 'ok', slugs: 64, many: true });
  });

  test('a call in a transaction the caller holds that is cancelled while its store opens never runs', async () => {
    const ctrl = new AbortController();
    let invoked = 0;
    const orig = owner.storeFor.bind(owner);
    const spy = spyOn(owner, 'storeFor').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['storeFor']>) {
      const store = await orig.apply(this, args);
      if (args[0] !== 'readSharedSkillRetention') return store;
      // The client cancels while the server still resolves the store; the cancel frame arrives before the call runs.
      ctrl.abort();
      await Bun.sleep(100);
      const brain = new Proxy(store.brain as object, { get: (target, key) => {
        const value = Reflect.get(target, key);
        return key === 'readSharedSkillRetention' && typeof value === 'function'
          ? (...a: unknown[]) => { invoked += 1; return (value as (...b: unknown[]) => unknown).apply(target, a); } : value;
      } });
      return { ...store, brain } as never;
    }) as never);
    // A store method reaches only a local caller of the server (a remote caller is refused it before it is sent).
    const conn = servedConnectionOf(client) as unknown as Conn;
    const ref = await conn.txn('begin', {}) as string;
    let outcome: Outcome;
    try {
      outcome = await withRequestSignal(ctrl.signal, () => settle(conn.request('call', 'brain.readSharedSkillRetention', [], { txn: ref })));
      await Bun.sleep(300);
    } finally {
      spy.mockRestore();
      await conn.txn('rollback', { txn: ref }).catch(() => undefined);
    }
    expect({ cancelled: outcome.code !== 'ok', invoked }).toEqual({ cancelled: true, invoked: 0 });
  });

  test('a call that reuses the id of a running held-transaction call is refused, and the running call still stops on a cancel or a close', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    const seen: Record<string, unknown> = {};
    for (const end of ['cancel', 'close'] as const) {
      let calls = 0;
      let armed = false;
      let release!: () => void;
      const gate = new Promise<void>(r => { release = r; });
      let entered!: () => void;
      const first = new Promise<void>(r => { entered = r; });
      const orig = owner.readCallerPageAccess;
      const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
        if (!armed) return orig.apply(this, args);
        calls += 1;
        const answer = await orig.apply(this, args);
        if (calls === 1) { entered(); await gate; }
        return answer;
      }) as never);
      const p = await rawPeer();
      try {
        p.send({ t: 'hello', v: 3, version: 3, caps: ['txn', 'request_ids'], auth: { scheme: 'bearer', token: TOKEN } });
        expect((await p.next()).t).toBe('hello');
        p.send({ t: 'txn', id: 1, op: 'begin' });
        const ref = (await p.next()).value as string;
        // An ordinary call with a request id, answered and stored, so a later frame with that request id is a replay.
        const req = crypto.randomUUID();
        const stored = { t: 'call', id: 3, member: 'readPrivateOnlySlugs', args: encodeValue([['notes/open'], { sourceIds: ['default'] }]),
          req, remote: true, access: encodeValue(WORLD), claim: BULK_CLAIM };
        p.send(stored);
        expect((await p.next()).id).toBe(3);
        const frame = { t: 'call', id: 7, member: 'readPrivateOnlySlugs', args: encodeValue([long, { sourceIds: ['default', ...BULK] }]),
          remote: true, txn: ref, access: encodeValue(WORLD), claim: BULK_CLAIM };
        armed = true;
        p.send(frame);
        await first;
        const answerTo = async (sent: object) => {
          p.send(sent);
          const got = await withTimeout(p.next(), 2000);
          const error: { code?: string; reason?: string } = typeof got === 'string' ? { code: got } : got.ok === false ? errorOf(got) : { code: 'ok' };
          return `${error.code}:${error.reason}`;
        };
        // A held-transaction call, an ordinary call, a replay of a stored request and a transaction frame that reuse the id.
        const reused = { dup: await answerTo(frame), plain: await answerTo({ ...frame, txn: undefined }), replay: await answerTo({ ...stored, id: 7 }),
          control: await answerTo({ t: 'txn', id: 7, op: 'rollback', txn: 'no-such-transaction' }) };
        if (end === 'cancel') p.send({ t: 'cancel', id: 7 }); else p.socket.destroy();
        await Bun.sleep(50);
        release();
        // A call that kept its controller stops before its next batch; one that lost it reads them all.
        await Bun.sleep(300);
        seen[end] = { ...reused, calls };
      } finally {
        release();
        spy.mockRestore();
        p.socket.destroy();
      }
    }
    const dup = 'owner_ipc_protocol:duplicate_id';
    const refused = { dup, plain: dup, replay: dup, control: dup, calls: 1 };
    expect(seen).toEqual({ cancel: refused, close: refused });
  });

  test('a transaction frame that reuses the id of a held-transaction call sent in the same write is refused', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    const p = await rawPeer();
    try {
      p.send({ t: 'hello', v: 3, version: 3, caps: ['txn'], auth: { scheme: 'bearer', token: TOKEN } });
      expect((await p.next()).t).toBe('hello');
      p.send({ t: 'txn', id: 1, op: 'begin' });
      const ref = (await p.next()).value as string;
      const call = { t: 'call', id: 7, member: 'readPrivateOnlySlugs', args: encodeValue([long, { sourceIds: ['default', ...BULK] }]),
        remote: true, txn: ref, access: encodeValue(WORLD), claim: BULK_CLAIM };
      // Both frames in one write: the reader hands them to the session in one synchronous loop.
      p.socket.write(Buffer.concat([encodeLengthFrame(call)!, encodeLengthFrame({ t: 'txn', id: 7, op: 'begin', txn: ref })!]));
      const answers: string[] = [];
      for (let i = 0; i < 2; i++) {
        const got = await withTimeout(p.next(), 5000);
        if (typeof got === 'string') { answers.push(got); continue; }
        if (got.ok === false) { const e = errorOf(got); answers.push(`${e.code}:${e.reason}`); continue; }
        answers.push(typeof got.value === 'string' ? 'begin:ok' : 'call:ok');
      }
      expect(answers.sort()).toEqual(['call:ok', 'owner_ipc_protocol:duplicate_id']);
    } finally {
      p.socket.destroy();
    }
  });

  test('a call in a held transaction or a transaction frame that reuses the id of a running ordinary call is refused', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let entered!: () => void;
    const first = new Promise<void>(r => { entered = r; });
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      calls += 1;
      const answer = await orig.apply(this, args);
      if (calls === 1) { entered(); await gate; }
      return answer;
    }) as never);
    const p = await rawPeer();
    try {
      p.send({ t: 'hello', v: 3, version: 3, caps: ['txn'], auth: { scheme: 'bearer', token: TOKEN } });
      expect((await p.next()).t).toBe('hello');
      p.send({ t: 'txn', id: 1, op: 'begin' });
      const ref = (await p.next()).value as string;
      const frame = { t: 'call', id: 9, member: 'readPrivateOnlySlugs', args: encodeValue([long, { sourceIds: ['default', ...BULK] }]),
        remote: true, access: encodeValue(WORLD), claim: BULK_CLAIM };
      p.send(frame);
      await first;
      const answerTo = async (sent: object) => {
        p.send(sent);
        const got = await withTimeout(p.next(), 2000);
        const error: { code?: string; reason?: string } = typeof got === 'string' ? { code: got } : got.ok === false ? errorOf(got) : { code: 'ok' };
        return `${error.code}:${error.reason}`;
      };
      const dup = 'owner_ipc_protocol:duplicate_id';
      expect({ call: await answerTo({ ...frame, txn: ref }), control: await answerTo({ t: 'txn', id: 9, op: 'begin', txn: ref }) })
        .toEqual({ call: dup, control: dup });
    } finally {
      release();
      spy.mockRestore();
      p.socket.destroy();
    }
  });

  test('a client that reuses a live call id in every shape changes nothing for another client, and the server stays up', async () => {
    const long = Array.from({ length: 64 }, (_, i) => `notes/${String(i).padStart(3, '0')}-`.padEnd(4096, 'x'));
    const yA = `notes/y-${route}-a`, yB = `notes/y-${route}-b`;
    // Client Y: the served client, its own writes and reads, before, while and after client X misbehaves.
    const yRead = async () => {
      const pages = await Promise.all([yA, yB].map(slug => client.getPage(slug, { sourceId: 'default' })));
      const inTxn = await client.transaction(async tx => (await tx.getPage(yA, { sourceId: 'default' }))?.compiled_truth ?? null);
      return { pages: pages.map(page => page ? `${page.slug}:${page.compiled_truth}` : null), inTxn };
    };
    await client.putPage(yA, NOTE('Y a', 'Y text a.'), { sourceId: 'default' });
    const before = await yRead();
    let armed = false;
    let release!: () => void;
    const gate = new Promise<void>(r => { release = r; });
    let held = 0;
    let entered!: () => void;
    const paused = new Promise<void>(r => { entered = r; });
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      const answer = await orig.apply(this, args);
      if (armed) { if (++held === 2) entered(); await gate; }
      return answer;
    }) as never);
    const x = await rawPeer();
    let during: unknown;
    let reused: Record<string, string> = {};
    let ended: string[] = [];
    try {
      x.send({ t: 'hello', v: 3, version: 3, caps: ['txn', 'request_ids'], auth: { scheme: 'bearer', token: TOKEN } });
      expect((await x.next()).t).toBe('hello');
      // A read-only transaction: client X holds no writer, so client Y's writes are not held back by design.
      x.send({ t: 'txn', id: 1, op: 'begin', read_only: true });
      const ref = (await x.next()).value as string;
      const req = crypto.randomUUID(), running = crypto.randomUUID();
      const small = encodeValue([['notes/open'], { sourceIds: ['default'] }]);
      const stored = { t: 'call', id: 3, member: 'readPrivateOnlySlugs', args: small, req, remote: true, access: encodeValue(WORLD), claim: BULK_CLAIM };
      x.send(stored);
      expect((await x.next()).id).toBe(3);
      const probe = { t: 'call', id: 7, member: 'readPrivateOnlySlugs', args: encodeValue([long, { sourceIds: ['default', ...BULK] }]),
        remote: true, txn: ref, access: encodeValue(WORLD), claim: BULK_CLAIM };
      // A held-transaction call (id 7) and an ordinary call with a request id (id 9), both paused in their first batch.
      armed = true;
      x.send(probe);
      x.send({ ...probe, id: 9, txn: undefined, req: running });
      await paused;
      const answerTo = async (sent: object) => {
        x.send(sent);
        const got = await withTimeout(x.next(), 2000);
        const error: { code?: string; reason?: string } = typeof got === 'string' ? { code: got } : got.ok === false ? errorOf(got) : { code: 'ok' };
        return `${error.code}:${error.reason}`;
      };
      reused = {
        heldTxnCall: await answerTo(probe),
        ordinaryCall: await answerTo({ ...probe, txn: undefined }),
        replay: await answerTo({ ...stored, id: 7 }),
        attach: await answerTo({ ...probe, id: 7, txn: undefined, req: running }),
        txnFrame: await answerTo({ t: 'txn', id: 7, op: 'rollback', txn: 'no-such-transaction' }),
        heldTxnOnOrdinary: await answerTo({ ...probe, id: 9 }),
        txnFrameOnOrdinary: await answerTo({ t: 'txn', id: 9, op: 'begin', txn: ref }),
      };
      // Frames in one write: a held-transaction call and a transaction frame with its id.
      x.socket.write(Buffer.concat([encodeLengthFrame({ ...probe, id: 21 })!, encodeLengthFrame({ t: 'txn', id: 21, op: 'begin', txn: ref })!]));
      reused.oneWrite = await withTimeout(x.next(), 2000).then(got => typeof got === 'string' ? got : got.ok === false ? `${errorOf(got).code}:${errorOf(got).reason}` : 'ok');
      // Client Y works while client X's calls are paused and its reused ids were refused.
      await client.putPage(yB, NOTE('Y b', 'Y text b.'), { sourceId: 'default' });
      during = await yRead();
      release();
      for (let i = 0; i < 3; i++) {
        const got = await withTimeout(x.next(), 10_000);
        ended.push(typeof got === 'string' ? got : `${got.id}:${got.ok === false ? errorOf(got).code : 'ok'}`);
      }
    } finally {
      release();
      spy.mockRestore();
      x.socket.destroy();
    }
    const after = await yRead();
    // The server stays up: a new connection is answered.
    const z = await rawPeer();
    let zHello: unknown;
    try {
      z.send({ t: 'hello', v: 3, version: 3, caps: [], auth: { scheme: 'bearer', token: TOKEN } });
      zHello = (await withTimeout(z.next(), 5000) as Record<string, unknown>).t;
    } finally { z.socket.destroy(); }
    const dup = 'owner_ipc_protocol:duplicate_id';
    const withB = { pages: [`${yA}:Y text a.`, `${yB}:Y text b.`], inTxn: 'Y text a.' };
    expect({ before, during, after, reused, ended: ended.sort(), zHello }).toEqual({
      before: { pages: [`${yA}:Y text a.`, null], inTxn: 'Y text a.' }, during: withB, after: withB,
      reused: { heldTxnCall: dup, ordinaryCall: dup, replay: dup, attach: dup, txnFrame: dup, heldTxnOnOrdinary: dup, txnFrameOnOrdinary: dup, oneWrite: dup },
      ended: ['21:ok', '7:ok', '9:ok'], zHello: 'hello',
    });
  });

  test('a call in a transaction the caller holds whose deadline passes while its store opens never runs', async () => {
    let invoked = 0;
    const realNow = Date.now.bind(Date);
    let clock: { mockRestore(): void } | null = null;
    const orig = owner.storeFor.bind(owner);
    const spy = spyOn(owner, 'storeFor').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['storeFor']>) {
      const store = await orig.apply(this, args);
      if (args[0] !== 'readSharedSkillRetention') return store;
      // The deadline passes while the store resolves, before its timer had a turn to fire.
      clock = spyOn(Date, 'now').mockImplementation(() => realNow() + 120_000);
      const brain = new Proxy(store.brain as object, { get: (target, key) => {
        const value = Reflect.get(target, key);
        return key === 'readSharedSkillRetention' && typeof value === 'function'
          ? (...a: unknown[]) => { invoked += 1; clock?.mockRestore(); clock = null; return (value as (...b: unknown[]) => unknown).apply(target, a); } : value;
      } });
      return { ...store, brain } as never;
    }) as never);
    const conn = servedConnectionOf(client) as unknown as Conn;
    const ref = await conn.txn('begin', {}) as string;
    let outcome: Outcome;
    try {
      const startedAt = realNow();
      outcome = await withStatementDeadline({ startedAt, deadlineAt: startedAt + 60_000, expired: false }, () =>
        settle(conn.request('call', 'brain.readSharedSkillRetention', [], { txn: ref })));
    } finally {
      (clock as { mockRestore(): void } | null)?.mockRestore();
      spy.mockRestore();
      await conn.txn('rollback', { txn: ref }).catch(() => undefined);
    }
    expect({ ended: outcome.code !== 'ok', invoked }).toEqual({ ended: true, invoked: 0 });
  });

  test('a private page in the trash answers the private-slug probe as a missing slug does', async () => {
    // notes/gone is a private page in the trash: with the trash left out it is not a page the caller may read.
    expect(await both('readPrivateOnlySlugs', [['notes/gone', 'notes/nothing', 'notes/open'], { sourceId: 'default' }], BOUND_DEFAULT, sorted))
      .toEqual(twice(['notes/gone', 'notes/nothing']));
  });

  test('the backlinks target check bounds its slug, reads a repeated source once, and batches its pages by bytes', async () => {
    const ghosts = Array.from({ length: 300 }, (_, i) => `ghost-${i}`);
    const sizes: number[][] = [];
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      sizes.push([args[0].length, args[0].reduce((n, r) => n + Buffer.byteLength(r.slug, 'utf8'), 0)]);
      return orig.apply(this, args);
    }) as never);
    let tooLong: unknown, repeated: unknown, wide: unknown;
    let repeatedSizes: number[][] = [];
    try {
      tooLong = await both('listReferrerTargetSources', ['notes/'.padEnd(4097, 'x'), ['default']], BOUND_DEFAULT, same);
      repeated = await both('listReferrerTargetSources', ['notes/open', Array(1024).fill('default')], BOUND_DEFAULT, same);
      repeatedSizes = sizes.splice(0);
      wide = await both('listReferrerTargetSources', ['notes/'.padEnd(4096, 'x'), ghosts], claim('default', ghosts), same);
    } finally { spy.mockRestore(); }
    expect({
      tooLong, repeated, repeatedSizes: repeatedSizes.map(([n]) => n),
      wide, batches: sizes.length >= 2 && sizes.every(([n, bytes]) => n <= 1024 && bytes <= 1 << 20),
    }).toEqual({
      tooLong: twice('permission_denied:slug_too_long'),
      repeated: twice(['default']), repeatedSizes: [1, 1],
      wide: twice([]), batches: true,
    });
  });

  test('the backlinks target check batches its pages by count and by bytes, and a cancelled check stops before its next batch', async () => {
    const many = Array.from({ length: 1100 }, (_, i) => `ghost-${i}`);
    const wide = Array.from({ length: 300 }, (_, i) => `ghost-${i}`);
    const sizes: number[] = [];
    const ctrl = new AbortController();
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      sizes.push(args[0].length);
      const answer = await orig.apply(this, args);
      if (args[0][0]?.slug === 'notes/cancel') ctrl.abort();
      return answer;
    }) as never);
    const scoped = remoteArgScope(owner, 'listReferrerTargetSources', (...args) => owner.listReferrerTargetSources(...(args as Parameters<RustEngine['listReferrerTargetSources']>)), () => true)!;
    let byCount: number[] = [], byBytes: number[] = [];
    let outcome: string;
    try {
      await both('listReferrerTargetSources', ['notes/open', many], claim('default', many), same);
      byCount = sizes.splice(0);
      await both('listReferrerTargetSources', ['notes/'.padEnd(4096, 'x'), wide], claim('default', wide), same);
      byBytes = sizes.splice(0);
      outcome = await withRequestSignal(ctrl.signal, () => asCaller(() => scoped('notes/cancel', many), claim('default', many)))
        .then(() => 'answered', (e: { name?: string }) => String(e.name));
    } finally { spy.mockRestore(); }
    // 1100 refs make a batch of 1024 and one of 76; 300 slugs of 4096 bytes make a batch of 1 MiB (256) and one of 44.
    expect({ byCount, byBytes, outcome, cancelled: sizes }).toEqual({
      byCount: [1024, 76, 1024, 76], byBytes: [256, 44, 256, 44], outcome: 'AbortError', cancelled: [1024],
    });
  });

  test('the private-slug probe takes at most 64 slugs and checks the pairs in batches of at most 1024', async () => {
    const slugs = (n: number) => ['notes/open', ...Array.from({ length: n - 2 }, (_, i) => `notes/none-${i}`), 'notes/bulk'];
    const sizes: number[] = [];
    const orig = owner.readCallerPageAccess;
    const spy = spyOn(owner, 'readCallerPageAccess').mockImplementation((async function (this: RustEngine, ...args: Parameters<RustEngine['readCallerPageAccess']>) {
      sizes.push(args[0].length);
      return orig.apply(this, args);
    }) as never);
    let longest: unknown;
    let full: unknown;
    try {
      longest = await both('readPrivateOnlySlugs', [slugs(65), { sourceIds: ['default', ...BULK] }], BULK_CLAIM, sorted);
      full = await both('readPrivateOnlySlugs', [slugs(64), { sourceIds: ['default', ...BULK] }], BULK_CLAIM, sorted);
    } finally { spy.mockRestore(); }
    expect({ longest, full, batches: sizes.length > 0 && sizes.every(n => n <= 1024) }).toEqual({
      longest: twice('permission_denied:too_many_slugs'),
      // Every slug with no page in a granted source is named; notes/open and notes/bulk have pages and are not private.
      full: twice(slugs(64).slice(1, -1).sort()),
      batches: true,
    });
  });

  test('the page policy is the brain\'s remote read policy: a relaxed brain reads a private page as in process, a strict one never', async () => {
    const reads = async () => ({
      variants: await both('listNameVariantCardCandidates', ['default', VARIANTS, { excludePrivate: false }], BOUND_DEFAULT, field('slug')),
      slugs: await both('listReadablePageSlugs', ['default', SLUGS, { sourceId: 'default', excludePrivate: false }, 10], BOUND_DEFAULT, sorted),
      asked: await both('listReadablePageSlugs', ['default', SLUGS, { sourceId: 'default', excludePrivate: true }, 10], BOUND_DEFAULT, sorted),
      trash: await both('readGuestMarks', [[ids.gone]], BOUND_DEFAULT, () => 'ok'),
    });
    const strict = await reads();
    await owner.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'visible');
    __resetPrivateVisibilityCacheForTests();
    let relaxed: unknown;
    try { relaxed = await reads(); } finally {
      await owner.setConfig(REMOTE_PRIVATE_PAGES_KEY, 'hidden');
      __resetPrivateVisibilityCacheForTests();
    }
    expect({ strict, relaxed }).toEqual({
      strict: { variants: twice(['notes/open']), slugs: twice(['notes/open']), asked: twice(['notes/open']), trash: twice('permission_denied:read_out_of_scope') },
      // A client that asks for the private floor still gets it.
      relaxed: { variants: twice(['notes/open', 'notes/secret']), slugs: twice(SLUGS), asked: twice(['notes/open']), trash: twice('ok') },
    });
  });
});
