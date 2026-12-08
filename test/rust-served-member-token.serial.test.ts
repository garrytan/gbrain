/**
 * A member's own key on the protocol v3 wire (docs/designs/rust-engine/multi-user-server.md, "M2: per-user access",
 * served member admission). The brain server admits a live key bound to an enabled member of a multi-user brain as a
 * member principal whose every call is a remote caller's, and builds that principal's access record, member claim and
 * grant from the store; nothing the client sends for them is used. The server keeps member keys off the wire until the
 * server pins for the client-scoped reads land (test/fixtures/served-member-lists/a1-arg-guards.tsv): until then a member
 * key is refused with a message that names the host's `gbrain serve --http`, which already serves members.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the test asserts its store reports
 * `multiuser: true`. The member wire switch is injected (`memberWire`) so the admission itself is tested before it opens.
 *
 * 1. Protects:
 *    - with the wire closed, a member key is refused (member_wire_closed) and names `gbrain serve --http`; an unbound key
 *      (token_not_owner) and a removed member's key (token_invalid) are refused whether the wire is open or closed;
 *    - the hello answer tells the client its connection is remote, so a local caller's call runs as a remote caller's
 *      instead of refusing remote_mismatch; a raw frame that claims local trust still refuses remote_mismatch;
 *    - a member's call runs under the store's record: the owner's private page and another member's page read null; the
 *      client sends no record, and a raw frame that carries another record is refused access_mismatch;
 *    - a member's call runs under the store's member claim: a frame that claims another source reads nothing there;
 *    - a member's whole operation runs under the stored grant: a claimed admin scope or another member's binding never
 *      applies;
 *    - a member's CLI (a trusted local caller of a served client) sends its writes whole, under the stored grant;
 *    - a revoked member key stops new work within the recheck interval.
 * 2. Fails on: a server that admits a member key before the pins land, trusts a client's record, claim or grant for a
 *    member, or never tells the client its connection is remote.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, real served connections and raw frames.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import * as net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { authenticateToken } from '../src/core/rust-engine/served/auth.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { serveOwnerEngine } from '../src/core/rust-engine/owner-ipc/server.ts';
import { ownerWholeOperations } from '../src/core/rust-engine/owner-ipc/owner-ops.ts';
import { ownerRunOperations } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { servedServerOptionsFor } from '../src/core/rust-engine/served/serve-listen.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { withCallerAccess, type CallerAccess } from '../src/core/search/private-visibility.ts';
import { withMemberClaim } from '../src/core/member-claim.ts';
import { addMember, bindCredential, removeMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { parseRescopeTokenArgs, rescopeLegacyToken } from '../src/core/grants/legacy-token.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const savedLog = process.env.GBRAIN_RUST_COMMIT_LOG;
const OWNER = 'alice-example';
const MEMBER = 'bob-example';
const GONE = 'carol-example';
const NOTE = (body: string, frontmatter: Record<string, unknown>) => ({ type: 'note', title: 'Note', compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let wireOpen = false;
const keys = { bob: '', bobLater: '', bobLaterId: '', stray: '', carol: '', putOnly: '', fenced: '', adminPutOnly: '' };
// The bearer check the served wire runs; a test narrows what it returns to prove a grant field the wire must honor.
let verifyAs: ((token: string, info: Record<string, unknown>) => Record<string, unknown>) | null = null;
const open: ServedConnection[] = [];

type Failure = { code?: string; reason?: string; message?: string };
const failure = (p: Promise<unknown>) => p.then(() => null, (e: Failure) => ({ code: e.code, reason: e.reason, message: e.message }));
const url = () => `gbrain+tcp://127.0.0.1:${listener.port}`;
async function connect(token: string): Promise<ServedConnection> { const c = await connectServed(url(), { token }); open.push(c); return c; }
const bodyOf = async (slug: string) => (await owner.getPage(slug))?.compiled_truth ?? null;
const textOf = (page: unknown) => (page as { compiled_truth?: string } | null)?.compiled_truth ?? 'null';

/** A raw v3 peer that says hello with `token` and sends frames as given. */
async function rawPeer(token: string, caps: string[] = []) {
  const socket = await new Promise<net.Socket>(resolve => { const s = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => resolve(s)); s.on('error', () => {}); });
  const queue: Record<string, unknown>[] = [];
  const waiters: Array<(f: Record<string, unknown>) => void> = [];
  readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
  const next = () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>(r => waiters.push(r));
  socket.write(encodeLengthFrame({ t: 'hello', v: 3, version: 3, caps, auth: { scheme: 'bearer', token } })!);
  const hello = await next();
  let id = 0;
  const call = async (member: string, args: unknown[], extra: Record<string, unknown> = {}) => {
    socket.write(encodeLengthFrame({ t: 'call', id: ++id, member, args: encodeValue(args), remote: true, ...extra })!);
    const result = await next();
    if (result.ok === true) return { ok: true as const, value: decodeValue(result.value as Wire) };
    const error = decodeError(result.error as never) as Failure;
    return { ok: false as const, code: error.code, reason: error.reason };
  };
  const send = async (frame: Record<string, unknown>) => {
    socket.write(encodeLengthFrame({ id: ++id, remote: true, ...frame })!);
    return next();
  };
  return { hello, call, send, close: () => socket.destroy() };
}

describeAddon('a member key on the protocol v3 wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    process.env.GBRAIN_RUST_COMMIT_LOG = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-member-token-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: { memberWire: () => wireOpen, verify: async (e: BrainEngine, token: string) => {
      const info = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken(token) as unknown as Record<string, unknown>;
      return (verifyAs ? verifyAs(token, info) : info) as never;
    } }, transactions: () => true } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    const e = owner as unknown as BrainEngine;
    await addMember(e, OWNER, { email: 'alice@example.invalid' });
    await setOwner(e, OWNER);
    await addMember(e, MEMBER);
    await addMember(e, GONE);
    const mint = async (name: string, member: string | null, allowedOperations?: string[], scopes = ['read', 'write']) => {
      const minted = await mintLegacyToken(e, { name, scopes, takesHolders: ['world'], sourceGrant: ['default'], ...(allowedOperations ? { allowedOperations } : {}) });
      if (member) await bindCredential(e, { kind: 'token', id: minted.id }, { member });
      return minted;
    };
    keys.bob = (await mint('bob-key', MEMBER)).token;
    const later = await mint('bob-later', MEMBER);
    keys.bobLater = later.token;
    keys.bobLaterId = later.id;
    keys.stray = (await mint('stray-key', null)).token;
    keys.carol = (await mint('carol-key', GONE)).token;
    keys.putOnly = (await mint('put-only-key', MEMBER, ['put_page'])).token;
    keys.fenced = (await mint('fenced-key', MEMBER)).token;
    keys.adminPutOnly = (await mint('admin-put-only-key', MEMBER, ['put_page'], ['read', 'write', 'admin'])).token;
    await removeMember(e, GONE);
    await createRustSource(owner, 'team', {});
    await owner.putPage('notes/bob-shared', NOTE('Shared.', { readable_by: [MEMBER] }));
    await owner.putPage('notes/diary', NOTE('Diary.', { visibility: 'private' }));
    await owner.putPage('notes/alice-only', NOTE('Alice.', { readable_by: [OWNER] }));
    await owner.putPage('notes/team', NOTE('Team.', {}), { sourceId: 'team' } as never);
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    for (const c of open.splice(0)) c.close();
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (savedLog === undefined) delete process.env.GBRAIN_RUST_COMMIT_LOG; else process.env.GBRAIN_RUST_COMMIT_LOG = savedLog;
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner runs multi-user', () => {
    expect(owner.openStore('member-token').multiuser).toBe(true);
  });

  test('until the server pins land a member key is refused, naming the host\'s serve --http; an unbound or removed member\'s key never gets in', async () => {
    wireOpen = false;
    const closed = await failure(connect(keys.bob));
    expect({ code: closed?.code, reason: closed?.reason }).toEqual({ code: 'permission_denied', reason: 'member_wire_closed' });
    expect(closed?.message).toContain('gbrain serve --http');
    expect(closed?.message).not.toContain(keys.bob);
    for (const open of [false, true]) {
      wireOpen = open;
      const stray = await failure(connect(keys.stray));
      const carol = await failure(connect(keys.carol));
      // The bearer check itself refuses a removed member's binding, so that key is not a valid token at all.
      expect({ open, stray: stray?.reason, carol: carol?.reason }).toEqual({ open, stray: 'token_not_owner', carol: 'token_invalid' });
    }
  });

  test('only an access-token key is a member key: the same bound grant presented as an OAuth client refuses token_not_owner', async () => {
    const e = owner as unknown as BrainEngine;
    const real = async (_engine: BrainEngine, token: string) => await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken(token) as never;
    const asClient = async (engine: BrainEngine, token: string) => ({ ...(await real(engine, token)) as object, principal: { kind: 'oauth_client', id: 'client-bob-example' } }) as never;
    const asToken = await authenticateToken(e, keys.bob, { verify: real, memberWire: () => true }); // positive control: the access-token key is admitted
    expect(asToken.kind).toBe('member_token');
    const client = await failure(authenticateToken(e, keys.bob, { verify: asClient, memberWire: () => true }));
    expect({ code: client?.code, reason: client?.reason }).toEqual({ code: 'permission_denied', reason: 'token_not_owner' });
  });

  test('the hello tells the client its connection is remote, so a local caller\'s call runs as remote; a frame claiming local trust still refuses', async () => {
    wireOpen = true;
    const c = await connect(keys.bob);
    expect((c.hello as { floor?: unknown }).floor).toBe('remote');
    expect(textOf(await c.request('call', 'getPage', ['notes/bob-shared', {}]))).toBe('Shared.');
    const raw = await rawPeer(keys.bob);
    expect(raw.hello.floor).toBe('remote');
    expect(await raw.call('getPage', ['notes/bob-shared', {}], { remote: false })).toEqual({ ok: false, code: 'permission_denied', reason: 'remote_mismatch' });
    raw.close();
  });

  test('a member\'s call runs under the store\'s record: the client sends none, and a frame carrying another is refused', async () => {
    wireOpen = true;
    const c = await connect(keys.bob);
    const ownerView = { identity: [`member:${OWNER}`], owner: true, hidePrivate: false } as unknown as Partial<CallerAccess>;
    const got = await withCallerAccess(ownerView, async () => ({
      diary: textOf(await c.request('call', 'getPage', ['notes/diary', {}])),
      alice: textOf(await c.request('call', 'getPage', ['notes/alice-only', {}])),
      shared: textOf(await c.request('call', 'getPage', ['notes/bob-shared', {}])),
    }));
    expect(got).toEqual({ diary: 'null', alice: 'null', shared: 'Shared.' });
    const raw = await rawPeer(keys.bob);
    const claimed = await raw.call('getPage', ['notes/alice-only', {}], { access: encodeValue({ identity: [`member:${OWNER}`], owner: true, hidePrivate: false }) });
    expect(claimed).toEqual({ ok: false, code: 'permission_denied', reason: 'access_mismatch' });
    raw.close();
  });

  test('a member\'s call runs under the store\'s member claim: a frame claiming another source reads nothing there', async () => {
    wireOpen = true;
    const teamClaim = { clientId: 'bob-key', sourceId: 'team', allowedSources: ['default', 'team'] };
    const c = await connect(keys.bob);
    expect(textOf(await withMemberClaim(teamClaim, () => c.request('call', 'getPage', ['notes/team', { sourceId: 'team' }])))).toBe('null');
    const raw = await rawPeer(keys.bob);
    const got = await raw.call('getPage', ['notes/team', { sourceId: 'team' }], { claim: teamClaim });
    expect({ ok: got.ok, text: got.ok ? textOf(got.value) : got.reason }).toEqual({ ok: true, text: 'null' });
    raw.close();
  });

  test('a member\'s whole operation runs under the stored grant, never the claimed one', async () => {
    wireOpen = true;
    const c = await connect(keys.bob);
    const asOwner = { clientId: 'bob-key', principal: { kind: 'legacy_token', id: 'forged' }, scopes: ['read', 'write', 'admin'], member: { id: OWNER, groups: [] }, sourceId: 'default' };
    const run = (name: string, params: Record<string, unknown>) => failure(c.request('fn', OWNER_RUN_OPERATION, [name, params, { transport: 'http', sourceId: 'team' }, { auth: asOwner }]));
    const own = await run('put_page', { slug: 'notes/bob-new', content: `---\ntitle: Note\nreadable_by: [${MEMBER}]\n---\nFresh.` });
    const taken = await run('put_page', { slug: 'notes/alice-only', content: `---\ntitle: Note\nreadable_by: [${OWNER}]\n---\nTaken.` });
    const doctor = await run('run_doctor', {});
    expect({ own, takenRan: taken === null, doctor: doctor?.reason }).toEqual({ own: null, takenRan: false, doctor: 'scope_missing' });
    expect({ fresh: await bodyOf('notes/bob-new'), alice: await bodyOf('notes/alice-only'), team: (await owner.getPage('notes/bob-new', { sourceId: 'team' } as never)) === null })
      .toEqual({ fresh: 'Fresh.', alice: 'Alice.', team: true });
  });

  test('a member key\'s whole operation is refused when its grant does not allow that operation, or the slug is outside its prefixes; an allowed one still runs', async () => {
    wireOpen = true;
    const c = await connect(keys.putOnly);
    const run = (name: string, params: Record<string, unknown>) => failure(c.request('fn', OWNER_RUN_OPERATION, [name, params, { transport: 'http' }, { auth: { clientId: 'put-only-key' } }]));
    const page = (slug: string, body: string) => ({ slug, content: `---\ntitle: Note\nreadable_by: [${MEMBER}]\n---\n${body}` });
    const tagged = async () => (await owner.getTags('notes/bob-shared')).includes('sneaked');
    const denied = await run('add_tag', { slug: 'notes/bob-shared', tag: 'sneaked' });
    const a = await connect(keys.adminPutOnly);
    const doctor = await failure(a.request('fn', OWNER_RUN_OPERATION, ['run_doctor', {}, { transport: 'http' }, { auth: { clientId: 'admin-put-only-key' } }]));
    const allowed = await run('put_page', page('notes/bob-allowed', 'Allowed.'));
    // An admin-scope key whose snapshot lists put_page alone is not run_doctor's caller: the scope holds, the grant does not.
    expect({ denied: denied?.code, tagged: await tagged(), doctor: doctor?.code, allowed, body: await bodyOf('notes/bob-allowed') })
      .toEqual({ denied: 'permission_denied', tagged: false, doctor: 'permission_denied', allowed: null, body: 'Allowed.' });
    // A grant that holds slug prefixes: a write outside them is refused and nothing lands (the grant carries them as the HTTP server's does).
    verifyAs = (token, info) => (token === keys.fenced ? { ...info, boundSlugPrefixes: ['notes/bob/'] } : info);
    try {
      const f = await connect(keys.fenced);
      const put = (slug: string, body: string) => failure(f.request('fn', OWNER_RUN_OPERATION, ['put_page', page(slug, body), { transport: 'http' }, { auth: { clientId: 'fenced-key' } }]));
      const outside = await put('notes/elsewhere', 'Outside.');
      const inside = await put('notes/bob/inside', 'Inside.');
      expect({ outside: outside?.code, written: await bodyOf('notes/elsewhere'), inside, body: await bodyOf('notes/bob/inside') })
        .toEqual({ outside: 'permission_denied', written: null, inside: null, body: 'Inside.' });
    } finally { verifyAs = null; }
  });

  // A member call that waited behind the owner was prepared under the grant its key had when it was sent; it must not
  // run under one the key no longer has. A second server over the same brain has one permit, which a blocked read holds.
  describe('a member call that waited behind a busy owner', () => {
    let small: Awaited<ReturnType<typeof serveOwnerEngine>> = null;
    let smallListener: ServedListener;
    let gate: Promise<void> = Promise.resolve();
    let free: () => void = () => {};
    const realGetPage = (slug: string) => owner.getPage(slug);
    beforeAll(async () => {
      const store = (owner as unknown as { openStoreIfOpen(m: string): object | null }).openStoreIfOpen('queued')!;
      const verify = { memberWire: () => true, verify: async (e: BrainEngine, token: string) => await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken(token) as never };
      small = await serveOwnerEngine(owner as unknown as BrainEngine, join(dir, 'small-owner.sock'), {
        permits: 1, wholeOperations: ownerWholeOperations(), forwardedOperations: ownerRunOperations(true),
        served: { ...servedServerOptionsFor(owner as never, store), verify },
      });
      smallListener = await listenServed(small!, { host: '127.0.0.1', port: 0 });
      (owner as unknown as { getPage: unknown }).getPage = async (slug: string, ...rest: unknown[]) => {
        if (slug === 'notes/block') await gate;
        return (Object.getPrototypeOf(owner) as { getPage(...a: unknown[]): Promise<unknown> }).getPage.call(owner, slug, ...rest);
      };
    }, 60_000);
    afterAll(async () => {
      delete (owner as unknown as { getPage?: unknown }).getPage;
      await smallListener?.close().catch(() => undefined);
      await small?.close().catch(() => undefined);
    });

    for (const change of ['revoked', 'sources moved', 'takes holders moved', 'private pages granted'] as const) {
      test(`is refused, and writes nothing, when its key's grant moved while it waited (${change})`, async () => {
        const e = owner as unknown as BrainEngine;
        const name = `queued-${change.replaceAll(' ', '-')}`;
        const minted = await mintLegacyToken(e, { name, scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default', 'team'] });
        await bindCredential(e, { kind: 'token', id: minted.id }, { member: MEMBER });
        const connectSmall = async (token: string) => { const c = await connectServed(`gbrain+tcp://127.0.0.1:${smallListener.port}`, { token }); open.push(c); return c; };
        const blocker = await connectSmall(keys.bob);
        const queued = await connectSmall(minted.token);
        const slug = `notes/${name}`;
        gate = new Promise<void>(resolve => { free = resolve; });
        const holding = failure(blocker.request('call', 'getPage', ['notes/block', {}])); // takes the one permit
        await Bun.sleep(300);
        const pending = failure(queued.request('fn', OWNER_RUN_OPERATION, ['put_page', { slug, content: `---\ntitle: Note\nreadable_by: [${MEMBER}]\n---\nQueued.` }, { transport: 'http' }, { auth: { clientId: name } }]));
        await Bun.sleep(400); // the write is admitted and waits for the permit
        expect({ answered: await Promise.race([pending.then(() => true), Bun.sleep(1).then(() => false)]), written: await realGetPage(slug) }).toEqual({ answered: false, written: null });
        if (change === 'revoked') await owner.revokeAccessToken(minted.id);
        else await rescopeLegacyToken(e, parseRescopeTokenArgs([name, ...(change === 'sources moved' ? ['--sources', 'team'] : change === 'takes holders moved' ? ['--takes-holders', 'none'] : ['--private-pages', 'granted-sources'])]));
        free();
        await holding;
        const refused = await pending;
        // A revoked key and a moved source were already refused when the call ran (credential_revoked, the write authority);
        // a moved takes-holder list or private-pages grant was not: the call ran under the grant it was sent with.
        const stale = change === 'takes holders moved' || change === 'private pages granted';
        expect({ code: refused?.code, written: textOf(await realGetPage(slug)), ...(stale ? { reason: refused?.reason } : {}) })
          .toEqual({ code: 'permission_denied', written: 'null', ...(stale ? { reason: 'grant_moved' } : {}) });
      }, 30_000);
    }
  });

  // T-C1: the grant-held recheck compared only the grant revision, so a rebind to another member kept serving the
  // stale record at once and inside an open transaction (Scope::revalidate, rust scope.rs:208-219).
  test('a rebind or revoke takes effect at once, also inside an open transaction', async () => {
    wireOpen = true;
    const e = owner as unknown as BrainEngine;
    const minted = await mintLegacyToken(e, { name: 'tc1-owner-key', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(e, { kind: 'token', id: minted.id }, { member: OWNER });
    const c = await connect(minted.token);
    expect(textOf(await c.request('call', 'getPage', ['notes/alice-only', {}]))).toBe('Alice.');
    const peer = await rawPeer(minted.token, ['txn']);
    const begin = await peer.send({ t: 'txn', op: 'begin' });
    const ref = typeof (begin as { value?: unknown }).value === 'string' ? (begin as { value: string }).value : null;
    expect(ref).not.toBeNull();
    const heldRead = () => peer.call('getPage', ['notes/alice-only', {}], { txn: ref });
    expect(textOf((await heldRead()).value)).toBe('Alice.');
    await bindCredential(e, { kind: 'token', id: minted.id }, { member: MEMBER });
    const after = await failure(c.request('call', 'getPage', ['notes/alice-only', {}]));
    const held = await heldRead();
    expect({ after: after?.code, heldOk: held.ok, heldCode: held.ok ? null : held.code, body: await bodyOf('notes/alice-only') })
      .toEqual({ after: 'permission_denied', heldOk: false, heldCode: 'permission_denied', body: 'Alice.' });
    const second = await mintLegacyToken(e, { name: 'tc1-revoke-key', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(e, { kind: 'token', id: second.id }, { member: OWNER });
    const rc = await connect(second.token);
    expect(textOf(await rc.request('call', 'getPage', ['notes/alice-only', {}]))).toBe('Alice.');
    await owner.revokeAccessToken(second.id);
    const revoked = await failure(rc.request('call', 'getPage', ['notes/alice-only', {}]));
    expect(revoked?.code).toBe('permission_denied');
    peer.close();
  }, 30_000);

  test('a member\'s CLI on a served client sends its write whole, and it lands under the stored grant', async () => {
    wireOpen = true;
    const client = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, served: { url: url(), token: keys.bob } });
    await client.connect({ engine: 'rust', database_path: dir } as never);
    try {
      const ctx = { engine: client, config: { engine: 'rust' }, remote: false, dryRun: false, logger: { info() {}, warn() {}, error() {} } };
      const put = (slug: string, body: string) => failure(Promise.resolve(operationsByName.put_page!.handler(ctx as never,
        { slug, content: `---\ntitle: Note\nreadable_by: [${MEMBER}]\n---\n${body}` } as never)));
      expect(await put('notes/bob-cli', 'From the CLI.')).toBeNull();
      expect(await bodyOf('notes/bob-cli')).toBe('From the CLI.');
    } finally { await client.disconnect().catch(() => undefined); }
  });

  test('M13: a member gets no positions capability or write position', async () => {
    wireOpen = true;
    const raw = await rawPeer(keys.bob, ['positions', 'txn']);
    try {
      const write = await raw.send({ t: 'fn', name: OWNER_RUN_OPERATION, args: encodeValue([
        'put_page', { slug: 'notes/bob-position', content: `---\ntitle: Note\nreadable_by: [${MEMBER}]\n---\nWritten.` },
        { transport: 'http', sourceId: 'default' }, {},
      ]) });
      expect(write.ok).toBe(true);
      expect(await bodyOf('notes/bob-position')).toBe('Written.');
      expect({ caps: raw.hello.caps, position: write.position }).toEqual({ caps: ['txn'], position: undefined });
    } finally { raw.close(); }
  });

  test('M13: a member transaction commit returns no position', async () => {
    wireOpen = true;
    const raw = await rawPeer(keys.bob, ['positions', 'txn']);
    try {
      const begin = await raw.send({ t: 'txn', op: 'begin' });
      expect(begin.ok).toBe(true);
      const txn = decodeValue(begin.value as Wire) as string;
      const commit = await raw.send({ t: 'txn', op: 'commit', txn });
      expect({ ok: commit.ok, value: decodeValue(commit.value as Wire) }).toEqual({ ok: true, value: null });
    } finally { raw.close(); }
  });

  test('M13: a member cannot send min_position', async () => {
    wireOpen = true;
    const raw = await rawPeer(keys.bob, ['positions']);
    try {
      const read = await raw.send({ t: 'call', member: 'getPage', args: encodeValue(['notes/bob-shared', {}]), min_position: 'cp1:0.0' });
      expect(read.ok).toBe(false);
      expect((decodeError(read.error as never) as Failure).reason).toBe('frame_malformed');
    } finally { raw.close(); }
  });

  test('a legacy token named as the owner OAuth client never inherits owner identity', async () => {
    wireOpen = true;
    const engine = owner as unknown as BrainEngine;
    expect((await engine.readAccessMembers({ id: OWNER }))[0]?.email).toBe('alice@example.invalid');
    await engine.insertOauthClient({ client_id: 'owner-client', client_name: 'owner-client', grant_types: ['client_credentials'], member_id: OWNER, scope: 'read write' });
    const minted = await mintLegacyToken(engine, { name: 'owner-client', scopes: ['read', 'write'], takesHolders: ['world'], sourceGrant: ['default'] });
    await bindCredential(engine, { kind: 'token', id: minted.id }, { member: MEMBER });
    const peer = await rawPeer(minted.token, ['txn']);
    try {
      expect(peer.hello.t).toBe('hello');
      const rows = await peer.call('readAccessMembers', [{ id: OWNER }]);
      const folders = await peer.call('readFolderAccess', [{ sourceIds: ['default'] }]);
      expect(folders.ok).toBe(true);
      const names = await peer.call('readWriteAttributionNames', [{ requestIds: [], oauthClientIds: ['owner-client'], legacyTokenIds: [], localWriterIds: [] }]);
      expect({ members: rows.ok ? rows.value : rows, folders: folders.ok, names }).toMatchObject({ members: [], folders: true, names: { ok: false, code: 'permission_denied' } });
    } finally { peer.close(); }
  });

  test('a revoked member key stops new work within the recheck interval', async () => {
    wireOpen = true;
    const c = await connect(keys.bobLater);
    expect(textOf(await c.request('call', 'getPage', ['notes/bob-shared', {}]))).toBe('Shared.');
    await owner.revokeAccessToken(keys.bobLaterId);
    await Bun.sleep(2_600);
    const after = await failure(c.request('call', 'getPage', ['notes/bob-shared', {}]));
    expect({ code: after?.code, reason: after?.reason }).toEqual({ code: 'permission_denied', reason: 'token_expired' });
  }, 15_000);
});
