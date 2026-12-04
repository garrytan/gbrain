/**
 * Served hand reads with hostile scope arguments (multi-user lane L3, slice h0; coordinator ruling EMBER-L3-a1-hand,
 * 2026-11-28). A remote caller may send the members of OWNER_IPC_REMOTE_HAND_READS (owner-ipc/routes.ts) with arguments
 * it chose. A hostile client that leaves out `excludePrivate`, or sends it false, must not read a private page or a page
 * whose readers leave the caller out; and a member that reads the whole brain with no scope is refused.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload), as the other served files do.
 *
 * 1. Protects (hostile client, both served routes: an ordinary call frame and a call in a transaction the caller holds):
 *    - getPage of a private page and of a page readable only by another member, with the flag missing and false, answers
 *      null for the caller; a page whose readers name the caller, and an open page, still answer their text (the caller
 *      is a plain member under the access record her bound credential gets, as in process);
 *    - getPage reads only the sources of the call's member claim (SOURCE_CASES): a scalar grant narrows like an
 *      allowlist, a scope outside the grant reads nothing, and a call with no claim reads nothing; a remote operation's
 *      engine calls carry the caller's read grant (its token grant, else its source and the federated or bound sources
 *      it may read in process), and a client on the local owner socket sends the claim too;
 *    - getAllConfig (the whole config table, across every caller) is refused for a remote caller;
 *    - the hand reads that read across every caller with no scope a server can narrow, and that no remote operation
 *      reaches, are refused for a remote caller (UNSCOPED_UNREACHED);
 *    - the hand reads no src file outside the engine implementations calls (getPageTimestamps, getTakeEmbeddings,
 *      resolveSlugWithAliasDetailed, searchKeywordChunks) are refused for a remote caller (EXCLUDED_UNREACHED);
 *    - a remote request's config snapshot on the served client never asks for the whole table (the client would refuse
 *      it), so the request reads config per key with no refusal on its way; a local caller's snapshot still takes it;
 *    - a remote request still reads the brain's decide settings (search mode and decide config), the same as a local one;
 *    - filterUnarchivedSourceIds, a member of neither remote list, sent as a raw call frame (a plain frame and a frame in a held
 *      transaction, from a frame that names dana-member's credential claim and from the owner's floor with no claim) naming real
 *      source ids, is refused engine_capability_missing (a held frame only by session.ts remoteCallRefusal; a plain frame by that and
 *      again by owner-ipc/remote-check.ts), and the owner engine never runs it; the same frame sent as a local owner call (not remote) does run it, so the run counter can see a call.
 * 2. Fails on: a session that lets filterUnarchivedSourceIds (or any member off the remote lists) cross from a remote caller, plain or
 *    in a held transaction; a server that runs getPage with the privacy flag or sources the client sent, that reads every source for
 *    a scalar grant or for a call with no claim, a client whose remote operation sends no claim or drops its federated
 *    sources, an owner-socket client that sends no claim, a remote request that drops the decide settings, or a server that serves getAllConfig or an
 *    UNSCOPED_UNREACHED or EXCLUDED_UNREACHED member to a remote caller; a config snapshot that sends getAllConfig for a remote caller.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, a real served client, a real owner-socket client,
 *    raw frames through the served client, and raw v3 peers with hand-built frames (the served client itself refuses a
 *    plain remote call to a member off the remote lists, so only a raw frame reaches the session's own check). The run
 *    counter is a test-local spy on the owner engine.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { servedConnectionOf } from '../src/core/rust-engine/served/store-returning.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { withRemoteCaller } from '../src/core/remote-caller.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { remoteCallerAccess } from '../src/core/access/caller.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { AuthInfo } from '../src/core/ops/contract.ts';
import { loadConfigSnapshot } from '../src/core/config-snapshot.ts';
import { loadSearchModeConfig } from '../src/core/search/mode.ts';
import { loadDecideConfig } from '../src/core/ai/decide/index.ts';
import { withMemberClaim, type MemberClaim } from '../src/core/member-claim.ts';
import { finalizeOperation } from '../src/core/operation-load.ts';
import type { Operation } from '../src/core/ops/contract.ts';
import { createRustSource, loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const TOKEN = 'hand-reads-owner-token';
const NOTE = (title: string, body: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note', title, compiled_truth: body, timeline: '', frontmatter }) as never;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
let client: RustEngine;
/** A client of the owner over its local owner socket (a raw opener of the same directory), the other remote transport. */
let socketClient: RustEngine;
let aliceAccess: unknown;

type Conn = {
  request(kind: 'call', member: string, args: unknown[], opts?: { txn?: string }): Promise<unknown>;
  txn(op: 'begin' | 'rollback', opts: { txn?: string }): Promise<unknown>;
};
type Outcome = { code: string; value: unknown };
const settle = (p: Promise<unknown>): Promise<Outcome> => p.then(value => ({ code: 'ok', value }), (e: { code?: string; message?: string }) => ({ code: e.code ?? String(e.message), value: null }));
/** alice-example's own claim: her credential's scalar grant, the source `default`. */
const ALICE_CLAIM: MemberClaim = { clientId: 'alice-client', sourceId: 'default', allowedSources: null };
/** A remote caller: the plain member alice-example, under the access record her bound credential gets, with `claim`. */
const asAlice = <T>(fn: () => Promise<T>, claim: MemberClaim | null = ALICE_CLAIM) =>
  withRemoteCaller(true, () => withCallerAccess(aliceAccess as never, () => withMemberClaim(claim, fn)));

/** The member sent as alice-example (with `claim`) on an ordinary frame and inside a transaction she holds. */
async function sendMember(member: string, args: unknown[], claim: MemberClaim | null = ALICE_CLAIM): Promise<{ plain: Outcome; held: Outcome }> {
  const conn = servedConnectionOf(client) as unknown as Conn;
  const plain = await asAlice(() => settle(conn.request('call', member, args)), claim);
  const ref = await asAlice(() => conn.txn('begin', {}), claim) as string;
  try {
    return { plain, held: await asAlice(() => settle(conn.request('call', member, args, { txn: ref })), claim) };
  } finally { await asAlice(() => conn.txn('rollback', { txn: ref }), claim).catch(() => undefined); }
}

/** The text a getPage outcome shows: its body, `null`, or the refusal code. */
const pageText = (out: Outcome): string => out.code !== 'ok' ? out.code : out.value === null ? 'null' : String((out.value as { compiled_truth?: unknown }).compiled_truth);

/**
 * getPage source cases: [label, slug, options the client sent, the claim the call carries, the text the caller must
 * get]. `notes/open` lives in `default`, `notes/team` in `team`. The server narrows the sources to the claim's grant as
 * in process (ops/context.ts sourceScopeOpts): a non-empty allowlist, else the claim's scalar source; a call with no
 * claim names no grant, so it reads nothing.
 */
const SOURCE_CASES: ReadonlyArray<[string, string, Record<string, unknown>, MemberClaim | null, string]> = [
  ['scalar grant, no scope, own source', 'notes/open', {}, ALICE_CLAIM, 'Open text.'],
  ['scalar grant, no scope, other source', 'notes/team', {}, ALICE_CLAIM, 'null'],
  ['scalar grant, sourceId outside it', 'notes/team', { sourceId: 'team' }, ALICE_CLAIM, 'null'],
  ['scalar grant, sourceIds outside it', 'notes/team', { sourceIds: ['team'] }, ALICE_CLAIM, 'null'],
  ['scalar grant on team, no scope', 'notes/team', {}, { ...ALICE_CLAIM, sourceId: 'team' }, 'Team text.'],
  ['no claim, no scope', 'notes/open', {}, null, 'null'],
  ['no claim, sourceId', 'notes/open', { sourceId: 'default' }, null, 'null'],
  ['allowlist, empty intersection', 'notes/team', { sourceIds: ['team'] }, { ...ALICE_CLAIM, allowedSources: ['default'] }, 'null'],
  ['allowlist wins over a conflicting scalar', 'notes/team', {}, { ...ALICE_CLAIM, sourceId: 'default', allowedSources: ['team'] }, 'Team text.'],
  ['allowlist, sourceId outside it', 'notes/open', { sourceId: 'default' }, { ...ALICE_CLAIM, allowedSources: ['team'] }, 'null'],
];

/**
 * Hand reads with no scope a server can narrow, which read across every caller, and which no remote operation reaches
 * (the h0 call graph from every remote-reachable operation, without name fallbacks, and the served flow trace): each is
 * sent with arguments a hostile client chose.
 */
const UNSCOPED_UNREACHED: ReadonlyArray<[string, unknown[]]> = [
  ['batchLoadEmotionalInputs', [['notes/secret']]],
  ['getChunkReuseRows', ['notes/secret', {}]],
  ['getContradictionCacheEntry', [{ chunk_a_hash: 'a', chunk_b_hash: 'b', model_id: 'm', prompt_version: 'p', truncation_policy: 't' }]],
  ['getDreamVerdict', ['notes/secret.md', 'hash']],
  ['getFile', ['default', 'notes/secret.md']],
  ['listEvalCandidates', [{}]],
  ['listStalePagesForExtraction', [{ batchSize: 10 }]],
  ['listStaleTakes', [{}]],
  ['sumStaleChunkChars', [{}]],
];

/**
 * Hand reads that no src file outside the engine implementations calls, so no remote operation reaches them (coordinator
 * ruling EMBER-L3-excl-candidates, 2026-11-29: the served proof inventory's exclusion candidates). Each is refused for a
 * remote caller by name instead of a guard.
 */
const EXCLUDED_UNREACHED: ReadonlyArray<[string, unknown[]]> = [
  ['getPageTimestamps', [['notes/secret']]],
  ['getTakeEmbeddings', [[1]]],
  ['resolveSlugWithAliasDetailed', ['notes/secret', 'default', { excludePrivate: false }]],
  ['searchKeywordChunks', ['Private', {}]],
];

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>> };
const rawPeers: Socket[] = [];
/** A raw v3 peer past its hello with the owner token, for call frames the served client never sends. */
function rawPeer(): Promise<Peer> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(f: Record<string, unknown>) => void> = [];
      readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
      const peer: Peer = { socket, send: f => { socket.write(encodeLengthFrame(f)!); },
        next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise((r, fail) => { waiters.push(r); setTimeout(() => fail(new Error('no frame within 8 s')), 8000).unref(); }) };
      peer.send({ t: 'hello', v: 3, version: 3, caps: ['txn', 'request_ids'], auth: { scheme: 'bearer', token: TOKEN } });
      void peer.next().then(() => { rawPeers.push(socket); resolve(peer); });
    });
    socket.on('error', () => {});
  });
}
/** The answer to a raw frame: its value, or the refusal code. */
const answerOf = (reply: Record<string, unknown>): string =>
  reply.ok === false ? String((decodeError(reply.error as Wire) as { code?: unknown }).code) : `ok ${JSON.stringify(decodeValue(reply.value as Wire))}`;

describeAddon('served hand reads with hostile scope arguments', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-hand-reads-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: {
      verify: {
        verify: async (_engine, t) => { if (t !== TOKEN) throw new Error('Invalid token'); return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null }; },
        ownerIds: async () => new Set(['owner']),
      },
    } });
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    await owner.putPage('notes/open', NOTE('Open', 'Open text.'));
    await owner.putPage('notes/secret', NOTE('Secret', 'Private text.', { visibility: 'private' }));
    await owner.putPage('notes/bob', NOTE('Bob', 'Bob text.', { readable_by: ['bob-example'] }));
    await owner.setConfig('h0.snapshot_key', 'snapshot-value');
    await owner.setConfig('decide.slots.intent.mode', 'shadow');
    await owner.setConfig('decide.timeout_ms', '900');
    await owner.putPage('notes/alice', NOTE('Alice', 'Alice text.', { readable_by: ['alice-example'] }));
    await createRustSource(owner, 'team', {});
    await owner.putPage('notes/team', NOTE('Team', 'Team text.'), { sourceId: 'team' });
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
    socketClient = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir });
    await socketClient.connect({ engine: 'rust', database_path: dir } as never);
  }, 120_000);

  afterAll(async () => {
    for (const socket of rawPeers) socket.destroy();
    await client?.disconnect().catch(() => undefined);
    await socketClient?.disconnect().catch(() => undefined);
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test('getPage with the privacy flag missing or false answers null for a private page and for a page the caller may not read', async () => {
    const got: Record<string, string> = {};
    for (const slug of ['notes/secret', 'notes/bob', 'notes/alice', 'notes/open']) {
      for (const [flag, opts] of [['missing', {}], ['false', { excludePrivate: false }]] as const) {
        const { plain, held } = await sendMember('getPage', [slug, opts]);
        for (const [route, out] of [['frame', plain], ['txn', held]] as const) {
          got[`${slug} ${flag} ${route}`] = pageText(out);
        }
      }
    }
    const want: Record<string, string> = {};
    for (const [slug, text] of [['notes/secret', 'null'], ['notes/bob', 'null'], ['notes/alice', 'Alice text.'], ['notes/open', 'Open text.']] as const) {
      for (const flag of ['missing', 'false']) for (const route of ['frame', 'txn']) want[`${slug} ${flag} ${route}`] = text;
    }
    expect(got).toEqual(want);
  });

  test('getPage reads only the sources of the call\'s claim, on both routes', async () => {
    const got: Record<string, string> = {};
    const want: Record<string, string> = {};
    for (const [label, slug, opts, claim, text] of SOURCE_CASES) {
      const { plain, held } = await sendMember('getPage', [slug, opts], claim);
      got[label] = `${pageText(plain)} | ${pageText(held)}`;
      want[label] = `${text} | ${text}`;
    }
    expect(got).toEqual(want);
  });

  test('a remote operation\'s engine calls carry the caller\'s read grant, so its getPage reads what it may read in process', async () => {
    const op = {
      name: 'h0_claim_probe', description: 'test op', params: {}, scope: 'read',
      handler: async (ctx: { engine: RustEngine }, p: { slug: string; opts: Record<string, unknown> }) => pageText(await settle(ctx.engine.getPage(p.slug, p.opts))),
    } as unknown as Operation;
    finalizeOperation(op);
    const AUTH = { token: 't', clientId: 'alice-client', scopes: ['read'] };
    const BOUND = { sourceId: 'default', via: 'GBRAIN_SOURCE', sourceIds: ['default', 'team'], optedOut: [] };
    const run = (ctx: Record<string, unknown>, slug: string, opts: Record<string, unknown> = {}) =>
      asAlice(() => op.handler({ engine: client, remote: true, auth: AUTH, ...ctx } as never, { slug, opts } as never) as Promise<string>, null);
    // [label, the operation context, slug, options, the text the caller must get]
    const cases: ReadonlyArray<[string, Record<string, unknown>, string, Record<string, unknown>, string]> = [
      ['own scalar source', { sourceId: 'team' }, 'notes/team', {}, 'Team text.'],
      ['other scalar source', { sourceId: 'default' }, 'notes/team', {}, 'null'],
      ['federated set of an unbound connection', { sourceId: 'default', localFederatedSourceIds: ['default', 'team'] }, 'notes/team', {}, 'Team text.'],
      ['named source inside a binding', { sourceId: 'default', explicitReadBinding: BOUND }, 'notes/team', { sourceId: 'team' }, 'Team text.'],
      ['a token grant governs over federation', { sourceId: 'default', localFederatedSourceIds: ['default', 'team'], auth: { ...AUTH, allowedSources: ['default'] } }, 'notes/team', {}, 'null'],
      ['an empty token grant never widens', { sourceId: 'default', localFederatedSourceIds: ['default', 'team'], auth: { ...AUTH, allowedSources: [] } }, 'notes/team', {}, 'null'],
    ];
    const got: Record<string, string> = {};
    for (const [label, ctx, slug, opts] of cases) got[label] = await run(ctx, slug, opts);
    expect(got).toEqual(Object.fromEntries(cases.map(([label, , , , text]) => [label, text])));
  });

  test('a remote getPage on the local owner socket carries the caller\'s claim, so an authorized read answers', async () => {
    const read = (slug: string, claim: MemberClaim) => asAlice(async () => pageText(await settle(socketClient.getPage(slug, {}))), claim);
    expect({
      own: await read('notes/open', ALICE_CLAIM),
      other: await read('notes/team', ALICE_CLAIM),
      team: await read('notes/team', { ...ALICE_CLAIM, sourceId: 'team' }),
    }).toEqual({ own: 'Open text.', other: 'null', team: 'Team text.' });
  });

  test('getAllConfig is refused for a remote caller on both routes', async () => {
    const { plain, held } = await sendMember('getAllConfig', []);
    expect([plain.code, held.code]).toEqual(['engine_capability_missing', 'engine_capability_missing']);
  });

  test('each unscoped hand read that no remote operation reaches is refused for a remote caller on both routes', async () => {
    const got: Record<string, string> = {};
    for (const [member, args] of UNSCOPED_UNREACHED) {
      const { plain, held } = await sendMember(member, args);
      got[member] = `${plain.code} ${held.code}`;
    }
    expect(got).toEqual(Object.fromEntries(UNSCOPED_UNREACHED.map(([m]) => [m, 'engine_capability_missing engine_capability_missing'])));
  });

  test('each hand read no remote operation reaches (the proof inventory\'s exclusion candidates) is refused for a remote caller on both routes', async () => {
    const got: Record<string, string> = {};
    for (const [member, args] of EXCLUDED_UNREACHED) {
      const { plain, held } = await sendMember(member, args);
      got[member] = `${plain.code} ${held.code}`;
    }
    expect(got).toEqual(Object.fromEntries(EXCLUDED_UNREACHED.map(([m]) => [m, 'engine_capability_missing engine_capability_missing'])));
  });

  test('filterUnarchivedSourceIds, a member of neither remote list, is refused on a raw call frame and in a held transaction, and the owner never runs it', async () => {
    const spy = spyOn(owner, 'filterUnarchivedSourceIds');
    try {
      const peer = await rawPeer();
      let id = 100;
      const answer = async (frame: object) => { peer.send({ ...frame, id: ++id }); return answerOf(await peer.next()); };
      const args = encodeValue([['default', 'team']]);
      const DANA_CLAIM = { clientId: 'dana-client', sourceId: 'default', allowedSources: null };
      peer.send({ t: 'txn', id: 1, op: 'begin' });
      const begin = await peer.next();
      // A failed begin would leave `txn` undefined, so the "held" frames would silently take the plain path.
      const ref = begin.ok !== false && typeof begin.value === 'string' && begin.value.length > 0 ? begin.value : null;
      expect(ref).not.toBeNull();
      const call = (extra: object) => ({ t: 'call', member: 'filterUnarchivedSourceIds', args, remote: true, ...extra });
      const got = {
        memberFrame: await answer(call({ claim: DANA_CLAIM })),
        memberHeld: await answer(call({ claim: DANA_CLAIM, txn: ref })),
        ownerFrame: await answer(call({})),
        ownerHeld: await answer(call({ txn: ref })),
        remoteRuns: spy.mock.calls.length,
        // The same member as a local owner call (not remote) does run: the counter sees a call.
        local: await answer({ ...call({}), remote: false }),
        localRuns: spy.mock.calls.length,
        // The same member as a local call inside the held transaction runs too: the counter sees the held dispatch path.
        localHeld: await answer({ ...call({ txn: ref }), remote: false }),
        localHeldRuns: spy.mock.calls.length,
      };
      peer.send({ t: 'txn', id: 2, op: 'rollback', txn: ref });
      const rollback = await peer.next();
      const refused = 'engine_capability_missing';
      expect({ ...got, rollbackOk: rollback.ok !== false }).toEqual({ memberFrame: refused, memberHeld: refused, ownerFrame: refused, ownerHeld: refused, remoteRuns: 0,
        local: 'ok ["default","team"]', localRuns: 1, localHeld: 'ok ["default","team"]', localHeldRuns: 2, rollbackOk: true });
    } finally { spy.mockRestore(); }
  });

  test('a remote config snapshot on the served client reads per key and never asks for the whole table', async () => {
    const asked: string[] = [];
    const watched = new Proxy(client, {
      get(target, prop) {
        const value = Reflect.get(target, prop, target) as unknown;
        if (prop === 'getAllConfig') return (...args: unknown[]) => { asked.push('getAllConfig'); return (value as (...a: unknown[]) => unknown).apply(target, args); };
        return typeof value === 'function' ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const remote = await asAlice(() => loadConfigSnapshot(watched as never));
    const remoteAsked = asked.splice(0);
    const local = await loadConfigSnapshot(watched as never);
    expect({ remote, remoteAsked, local: local?.['h0.snapshot_key'] ?? null, localAsked: asked })
      .toEqual({ remote: null, remoteAsked: [], local: 'snapshot-value', localAsked: ['getAllConfig'] });
  });

  test('a remote request on the served client reads the same decide settings as a local one', async () => {
    const read = async () => {
      const search = await loadSearchModeConfig(client);
      const cfg = await loadDecideConfig(client);
      return { search: search.decide ?? null, intent: cfg.slots.intent.mode, timeoutMs: cfg.timeoutMs };
    };
    const local = await read();
    expect(local).toEqual({ search: { 'decide.slots.intent.mode': 'shadow', 'decide.timeout_ms': '900' }, intent: 'shadow', timeoutMs: 900 });
    expect(await asAlice(read)).toEqual(local);
  });
});
