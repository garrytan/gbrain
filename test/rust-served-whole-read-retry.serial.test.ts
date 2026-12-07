/**
 * A retried remote whole read over the served wire, and a member key's whole read (multi-user lane L3, S5 review round 1).
 *
 * The brain server keeps each finished call's answer under its request id, so a client that lost an answer and resends the
 * same `req` gets the stored answer back (served/requests.ts). For a WRITE that is the rule (it never runs twice). For a whole
 * READ (remote-whole-ops.ts REPLAYABLE_WHOLE_READS) it was a hole: the stored answer was returned before the claimed credential
 * was checked again and before the page and source visibility checks ran, so a retry after a revocation or a visibility change
 * still got the old answer. A retry of such a read now runs again under what the store says now.
 *
 * Mode: the owner opens with GBRAIN_RUST_MULTIUSER=1 set in-run (after the preload); the owner floor token and member keys are
 * both admitted by an injected verifier (`memberWire` open), so the member key's admission is exercised here too.
 *
 * 1. Protects:
 *    - a get_write_request, list_write_requests, list_skills and get_skill_policy whose request record is finished, resent under
 *      the same request id (as a retry or not), is refused when the claimed credential has been revoked since, never answered
 *      from the stored record;
 *    - a receipt read resent after its page stopped being readable to the caller answers not_found / an empty list, never the stored receipt;
 *    - a write (add_tag) resent under its request id still answers its stored outcome and runs once (the dedup is unchanged);
 *    - a member key's get_write_request / list_write_requests run under the stored grant, never the grant the frame claims: a frame
 *      that claims another member's token principal reads none of that member's receipts, and the key's own receipt reads normally.
 *    - (round 4) a resend that arrives while the original whole read is still RUNNING is refused `owner_busy` at once: it never attaches,
 *      waits or gets the original's answer, and its retry after the original finished (and the credential was revoked) is refused; a resend
 *      that reuses the id of an ordinary call still running is refused as a duplicate id; a running write still answers its attached
 *      resend and runs once.
 * 2. Fails on: a retry answered from a stored record after a revocation or a visibility change, a write that runs twice, a member
 *    key that is answered as the principal its frame names.
 * 3. Seam: none below the engine: a real owner, a real v3 listener, raw peers sending hand-built frames. The handler counter is a
 *    test-local wrapper on the registered operation.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { operationsByName } from '../src/core/operations.ts';
import { openRustEngine, type RustEngine } from '../src/core/rust-engine.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { byteBudget, encodeLengthFrame, readLengthFrames } from '../src/core/rust-engine/served/framing.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { addMember, bindCredential } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { submissionAuthority } from '../src/core/persistence/authority.ts';
import { seedTypedRequest } from './helpers/persistence-typed-seed.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { loadRustArmAddon, rustArmAddonPath } from './engine-parity/rust-arm.ts';

const HAVE_ADDON = existsSync(rustArmAddonPath());
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${rustArmAddonPath()} does not exist`);
const describeAddon = HAVE_ADDON ? describe : describe.skip;

const saved = process.env.GBRAIN_RUST_MULTIUSER;
const OWNER_TOKEN = 'whole-read-retry-owner-token';
const PROBE_TOKEN = 'whole-read-retry-probe-token';
const OWNER = 'alice-example';
const MEMBER = 'dana-member';
const OTHER = 'bob-example';
const CONTEXT = { sourceId: 'default', transport: 'http', admissionOrigin: 'interactive' };
const RECEIPT = (n: number) => `b0000000-0000-4000-8000-0000000000e${n.toString(16)}`;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
const peers: Socket[] = [];

type Claim = Record<string, unknown>;
type Who = { token: string; id: string; claim: Claim };
const people: Record<'dana' | 'danaRevoked' | 'danaPage' | 'danaSkills' | 'danaTag' | 'danaRace' | 'danaCancel' | 'danaDup' | 'danaExtra' | 'danaExtraRun' | 'bob' | 'memberKey', Who> = {} as never;

const engineOf = () => owner as unknown as BrainEngine;
const ctxOf = (auth: Claim) => ({ engine: engineOf(), config: { engine: 'rust' }, remote: true, dryRun: false, sourceId: 'default', auth, logger: { info() {}, warn() {}, error() {} } }) as unknown as OperationContext;

/** The operations a shared-skills grant must list by name (get_skill_policy, list_skills): a token that names none of them is refused those reads in process too. */
const GRANTED = ['get_write_request', 'list_write_requests', 'list_skills', 'get_skill', 'get_skill_policy', 'add_tag', 'put_page'];

/** A token of `scopes` bound to `member`, and the grant the server's bearer check verifies for it (without the token: the claim a client sends). */
async function mint(name: string, member: string, scopes: string[]): Promise<Who> {
  const minted = await mintLegacyToken(engineOf(), { name, scopes, sourceGrant: ['default'], takesHolders: ['world'], allowedOperations: GRANTED });
  await bindCredential(engineOf(), { kind: 'token', id: minted.id }, { member });
  const verified = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engineOf()), engine: engineOf() }).verifyAccessToken(minted.token) as unknown as Claim;
  const { token: _token, ...claim } = verified;
  return { token: minted.token, id: minted.id, claim };
}

/** A put_page receipt of `who`'s principal on `slug`, with the authority its own admission would have stored. */
async function receiptOf(who: Who, slug: string, requestId: string): Promise<void> {
  const source = await owner.readSourceMembership('default');
  const authority = await submissionAuthority(ctxOf(who.claim), 'put_page', 'default', source!.incarnation, slug);
  const principal = who.claim.principal as { kind: 'legacy_token'; id: string };
  await seedTypedRequest(engineOf(), { source: 'default', slug, state: 'committed', requestId, principalKind: principal.kind, principalId: principal.id, authority, intent: { kind: 'put_page', slug } });
}

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>>; unread(): number };
/** A raw protocol v3 peer past its hello with `token`, speaking request ids (the test sends frames by hand). */
function rawPeer(token: string): Promise<Peer> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(f: Record<string, unknown>) => void> = [];
      readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
      const peer: Peer = { socket, send: f => { socket.write(encodeLengthFrame(f)!); },
        next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>((r, fail) => { waiters.push(r); setTimeout(() => fail(new Error('no frame within 8 s')), 8000).unref(); }), unread: () => queue.length };
      peer.send({ t: 'hello', v: 3, version: 3, caps: ['request_ids', 'positions'], auth: { scheme: 'bearer', token } });
      void peer.next().then(() => { peers.push(socket); resolve(peer); });
    });
    socket.on('error', () => {});
  });
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: unknown; reason: unknown };
let frameId = 0;
let positionRead: (() => void) | null = null; // resolved by the owner's first read of the published position after it is armed
/** Sends one whole operation of `claim` under request id `req` (`retry` marks a resend after a lost answer); returns the frame id. */
function sendWhole(peer: Peer, req: string, name: string, params: Record<string, unknown>, claim: Claim | null, retry = false, extra: Record<string, unknown> = {}): number {
  const id = ++frameId;
  peer.send({ t: 'fn', id, name: OWNER_RUN_OPERATION, args: encodeValue([name, params, CONTEXT, { auth: claim }]), req, remote: true, ...(retry ? { retry: true } : {}), ...extra });
  return id;
}
function outcomeOf(reply: Record<string, unknown>): Outcome {
  if (reply.ok === true) return { ok: true, value: (decodeValue(reply.value as Wire) as { result: unknown }).result };
  const e = decodeError(reply.error as Wire) as { code?: unknown; reason?: unknown };
  return { ok: false, code: e.code, reason: e.reason };
}
/** One whole operation of `claim` under request id `req`, answered. */
async function whole(peer: Peer, req: string, name: string, params: Record<string, unknown>, claim: Claim | null, retry = false): Promise<Outcome> {
  sendWhole(peer, req, name, params, claim, retry);
  return outcomeOf(await peer.next());
}
/**
 * Pauses the first run of get_write_request for `receipt` after it has passed every check and holds its answer (a test-local
 * wrapper on the registered operation, no product seam): `reached` resolves when it is paused, `release()` lets it return.
 */
function pauseRead(receipt: string) {
  const op = operationsByName.get_write_request!;
  const handler = op.handler;
  let entered!: () => void; const reached = new Promise<void>(r => { entered = r; });
  let release!: () => void; const gate = new Promise<void>(r => { release = r; });
  const ran: string[] = [];
  op.handler = async (ctx, params) => {
    const id = String((params as { request_id?: unknown }).request_id);
    ran.push(id);
    const result = await handler(ctx, params);
    if (id === receipt && ran.filter(r => r === receipt).length === 1) { entered(); await gate; }
    return result;
  };
  return { reached, release, runs: () => ran.filter(r => r === receipt).length, restore: () => { release(); op.handler = handler; } };
}
const refusal = (o: Outcome) => o.ok ? 'answered' : `${String(o.code)}/${String(o.reason)}`;
const stateOf = (o: Outcome) => o.ok ? (o.value as { state?: unknown }).state : refusal(o);

describeAddon('a retried remote whole read and a member key\'s whole read over the served wire', () => {
  beforeAll(async () => {
    process.env.GBRAIN_RUST_MULTIUSER = '1';
    dir = mkdtempSync(join(tmpdir(), 'gbrain-whole-read-retry-'));
    owner = openRustEngine({ addon: await loadRustArmAddon(), databasePath: dir, servedOptions: { verify: {
      verify: async (e, t) => {
        if (t === OWNER_TOKEN) return { principal: { kind: 'legacy_token', id: 'owner' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null } as never;
        if (t === PROBE_TOKEN) return { principal: { kind: 'legacy_token', id: 'probe-peer' }, scopes: ['read'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null } as never;
        return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken(t) as never;
      },
      probeExpiries: async () => new Map([['probe-peer', Date.now() + 3_600_000]]),
      ownerIds: async () => new Set(['owner']),
      memberWire: () => true,
    }, positions: async () => { const seen = positionRead; positionRead = null; seen?.(); return { sequence: 0, index: 0, exact: true }; } } }); // a published position no test token reaches: a read that names a later one holds the preparation queue
    await owner.connect({ engine: 'rust', database_path: dir } as never);
    for (const m of [OWNER, MEMBER, OTHER]) await addMember(engineOf(), m);
    await setOwner(engineOf(), OWNER);
    const publisher = ['read', 'write', 'admin', 'skill_publisher'];
    people.dana = await mint('token-dana-member', MEMBER, ['read', 'write']);
    people.danaRevoked = await mint('token-dana-revoked', MEMBER, publisher);
    people.danaPage = await mint('token-dana-page', MEMBER, ['read', 'write']);
    people.danaSkills = await mint('token-dana-skills', MEMBER, publisher);
    people.danaTag = await mint('token-dana-tag', MEMBER, ['read', 'write']);
    people.danaRace = await mint('token-dana-race', MEMBER, ['read', 'write']);
    people.danaCancel = await mint('token-dana-cancel', MEMBER, ['read', 'write']);
    people.danaDup = await mint('token-dana-dup', MEMBER, ['read', 'write']);
    people.danaExtra = await mint('token-dana-extra', MEMBER, ['read', 'write']);
    people.danaExtraRun = await mint('token-dana-extra-run', MEMBER, ['read', 'write']);
    people.bob = await mint('token-bob-example', OTHER, ['read', 'write']);
    people.memberKey = await mint('key-dana-member', MEMBER, ['read', 'write']);
    await owner.putPage('notes/dana-page', { type: 'note', title: 'Dana page', compiled_truth: 'A page dana-member writes.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/dana-race', { type: 'note', title: 'Dana race', compiled_truth: 'A page for the running-read race.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/key-page', { type: 'note', title: 'Key page', compiled_truth: 'A page a member key writes.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/tagged', { type: 'note', title: 'Tagged', compiled_truth: 'Tag me.', timeline: '', frontmatter: {} } as never);
    await receiptOf(people.danaRevoked, 'notes/dana-page', RECEIPT(1));
    await receiptOf(people.danaPage, 'notes/dana-page', RECEIPT(2));
    await receiptOf(people.danaRace, 'notes/dana-race', RECEIPT(5));
    await receiptOf(people.danaCancel, 'notes/dana-race', RECEIPT(6));
    await receiptOf(people.danaDup, 'notes/dana-race', RECEIPT(7));
    await receiptOf(people.danaExtra, 'notes/dana-race', RECEIPT(9));
    await receiptOf(people.danaExtraRun, 'notes/dana-race', RECEIPT(10));
    await receiptOf(people.bob, 'notes/key-page', RECEIPT(3));
    await receiptOf(people.memberKey, 'notes/key-page', RECEIPT(4));
    listener = await listenServed(owner.ownerServer()!, { host: '127.0.0.1', port: 0 });
  }, 120_000);

  afterAll(async () => {
    for (const s of peers.splice(0)) s.destroy();
    await listener?.close().catch(() => undefined);
    await owner?.disconnect().catch(() => undefined);
    if (dir) rmSync(dir, { recursive: true, force: true });
    if (saved === undefined) delete process.env.GBRAIN_RUST_MULTIUSER; else process.env.GBRAIN_RUST_MULTIUSER = saved;
  });

  test('the owner runs multi-user', () => {
    expect(owner.openStore('whole-read-retry').multiuser).toBe(true);
  });

  // Value: protects=a finished whole read is not answered again from its request record once the claimed credential is revoked; fails_when=the stored answer is returned before the claim is checked again; why_new=RequestTable.begin answered a finished record before verifyRemoteClaim and the visibility checks
  test('a finished whole read resent under its request id (retry or not) is refused once its credential is revoked, never answered from the record', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const who = people.danaRevoked;
    const reads: Array<[string, string, Record<string, unknown>]> = [
      ['receipt', 'get_write_request', { request_id: RECEIPT(1) }],
      ['list', 'list_write_requests', {}],
      ['catalog', 'list_skills', { schema_version: 2 }],
      ['policy', 'get_skill_policy', { source_id: 'default' }],
    ];
    const reqs = new Map(reads.map(([label]) => [label, Bun.randomUUIDv7()]));
    const before: Record<string, string> = {};
    for (const [label, name, params] of reads) before[label] = refusal(await whole(p, reqs.get(label)!, name, params, who.claim));
    await owner.revokeAccessToken(who.id);
    const retried: Record<string, string> = {};
    const resent: Record<string, string> = {};
    for (const [label, name, params] of reads) {
      retried[label] = refusal(await whole(p, reqs.get(label)!, name, params, who.claim, true));
      resent[label] = refusal(await whole(p, reqs.get(label)!, name, params, who.claim));
    }
    const revoked = 'permission_denied/credential_revoked';
    // The first run of each read answers, or refuses for its own grant (the policy needs the publisher's stored grant, the catalog needs a shared-skills grant):
    // `before` only has to differ from `revoked`, so the revocation is what the retry shows.
    expect(Object.values(before)).not.toContain(revoked);
    expect(before.receipt).toBe('answered');
    expect({ retried, resent }).toEqual({
      retried: { receipt: revoked, list: revoked, catalog: revoked, policy: revoked },
      resent: { receipt: revoked, list: revoked, catalog: revoked, policy: revoked },
    });
  });

  // Value: protects=a finished receipt read resent after its page stopped being readable to the caller is not answered from the record; fails_when=the stored receipt is returned after the page is made unreadable; why_new=the per-page fence ran only on the first run
  test('a finished receipt read resent after its page stopped being readable to the caller answers not_found and an empty list, never the stored receipt', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const who = people.danaPage;
    const getReq = Bun.randomUUIDv7();
    const listReq = Bun.randomUUIDv7();
    const firstList = await whole(p, listReq, 'list_write_requests', {}, who.claim);
    const first = { get: stateOf(await whole(p, getReq, 'get_write_request', { request_id: RECEIPT(2) }, who.claim)),
      list: (firstList as { value: { requests: Array<{ request_id: string }> } }).value.requests.map(r => r.request_id) };
    await owner.putPage('notes/dana-page', { type: 'note', title: 'Dana page', compiled_truth: 'A page dana-member writes.', timeline: '', frontmatter: { readable_by: [OWNER] } } as never);
    const again = await whole(p, getReq, 'get_write_request', { request_id: RECEIPT(2) }, who.claim, true);
    const listAgain = await whole(p, listReq, 'list_write_requests', {}, who.claim, true);
    expect({ first: { get: first.get, listed: first.list.includes(RECEIPT(2)) },
      get: refusal(again), listed: listAgain.ok ? (listAgain.value as { requests: unknown[] }).requests.length : refusal(listAgain) })
      .toEqual({ first: { get: 'committed', listed: true }, get: 'not_found/undefined', listed: 0 });
    await owner.putPage('notes/dana-page', { type: 'note', title: 'Dana page', compiled_truth: 'A page dana-member writes.', timeline: '', frontmatter: {} } as never);
  });

  // Value: protects=a write resent under its request id still answers its stored outcome and runs once; fails_when=the re-run on retry is applied to a write; why_new=the retry rule changed for reads and must not touch the write dedup
  test('a write resent under its request id still answers its stored outcome and runs once', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const op = operationsByName.add_tag!;
    const handler = op.handler;
    let runs = 0;
    op.handler = async (ctx, params) => { runs++; return handler(ctx, params); };
    try {
      const req = Bun.randomUUIDv7();
      const who = people.danaTag;
      const first = await whole(p, req, 'add_tag', { slug: 'notes/tagged', tag: 'retried' }, who.claim);
      const again = await whole(p, req, 'add_tag', { slug: 'notes/tagged', tag: 'retried' }, who.claim, true);
      const sameAgain = await whole(p, req, 'add_tag', { slug: 'notes/tagged', tag: 'retried' }, who.claim);
      expect({ first: refusal(first), again: refusal(again), sameAgain: refusal(sameAgain), runs, tags: (await owner.getTags('notes/tagged')).filter(t => t === 'retried').length })
        .toEqual({ first: 'answered', again: 'answered', sameAgain: 'answered', runs: 1, tags: 1 });
    } finally { op.handler = handler; }
  });

  // Value: protects=a resend that arrives while the original whole read is still running is refused busy at once (it never attaches, waits or gets the original's answer), and its retry after the revocation is refused; fails_when=the resend attaches to or waits on the running read; why_new=RequestTable.begin attached a resend to a running read
  test('a whole read resent while the original is still running is refused busy at once; once the credential is revoked and the original has finished, the retried resend is refused', async () => {
    const pause = pauseRead(RECEIPT(5));
    try {
      const first = await rawPeer(OWNER_TOKEN);
      const second = await rawPeer(OWNER_TOKEN);
      const who = people.danaRace;
      const req = Bun.randomUUIDv7();
      const original = whole(first, req, 'get_write_request', { request_id: RECEIPT(5) }, who.claim);
      await pause.reached;
      await owner.revokeAccessToken(who.id);
      // The original is paused, so this answer is the resend's own: it arrives with no wait (a hang here fails the test at the peer's 8 s bound).
      const busy = await whole(second, req, 'get_write_request', { request_id: RECEIPT(5) }, who.claim, true);
      pause.release();
      const finished = stateOf(await original);
      const retried = await whole(second, req, 'get_write_request', { request_id: RECEIPT(5) }, who.claim, true);
      expect({ busy: refusal(busy), original: finished, retried: refusal(retried), runs: pause.runs() })
        .toEqual({ busy: 'owner_busy/queue_full', original: 'committed', retried: 'permission_denied/credential_revoked', runs: 1 });
    } finally { pause.restore(); }
  });

  // Value: protects=a resend whose frame id is the id of a call still running is refused as a duplicate id before the request table sees it, and the running call replies once; fails_when=the resend takes the id of the dispatched call; why_new=review G10
  test('a resend that reuses the id of an ordinary call still running is refused as a duplicate id, and the running call still replies once', async () => {
    const pauseA = pauseRead(RECEIPT(6));
    try {
      const first = await rawPeer(OWNER_TOKEN);
      const second = await rawPeer(OWNER_TOKEN);
      const reqA = Bun.randomUUIDv7();
      const originalA = whole(first, reqA, 'get_write_request', { request_id: RECEIPT(6) }, people.danaCancel.claim);
      await pauseA.reached;
      const runningId = sendWhole(second, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(7) }, people.danaDup.claim);
      // Observed: with A paused this read does not run or answer, yet it is admitted, so it owns its id in the connection's call table; frames of a connection prepare in order, so it is admitted before the resend below.
      sendWhole(second, reqA, 'get_write_request', { request_id: RECEIPT(6) }, people.danaCancel.claim, true, { id: runningId });
      const duplicate = await second.next();
      pauseA.release();
      const running = await second.next();
      expect({ duplicateId: duplicate.id, duplicate: refusal(outcomeOf(duplicate)), runningId: running.id, running: stateOf(outcomeOf(running)), original: stateOf(await originalA), unread: second.unread() })
        .toEqual({ duplicateId: runningId, duplicate: 'owner_ipc_protocol/duplicate_id', runningId, running: 'committed', original: 'committed', unread: 0 });
    } finally { pauseA.restore(); }
  });

  /** Holds the connection's preparation FIFO: a read that waits for a commit position no commit reaches, until its deadline or its cancel. Resolves with its frame id once the owner is waiting on it. */
  const holdFifo = async (peer: Peer): Promise<number> => {
    const id = ++frameId;
    const held = new Promise<void>(resolve => { positionRead = resolve; });
    peer.send({ t: 'call', id, member: 'getPage', args: encodeValue(['notes/dana-race']), min_position: 'cp1:99999.0', deadline_at: Date.now() + 25_000 });
    await held;
    return id;
  };
  /** Two ordinary whole reads after the cancel of the holder: the frames that arrive before the second one's answer are every answer that was sent. */
  const drain = async (peer: Peer): Promise<unknown[]> => {
    const seen: unknown[] = [];
    for (const receipt of [RECEIPT(9), RECEIPT(10)]) {
      const id = sendWhole(peer, Bun.randomUUIDv7(), 'get_write_request', { request_id: receipt }, receipt === RECEIPT(9) ? people.danaExtra.claim : people.danaExtraRun.claim);
      for (;;) { const f = await peer.next(); seen.push(`${String(f.id)}:${refusal(outcomeOf(f))}`.replace(/answered/, 'ok')); if (f.id === id) break; }
    }
    return seen;
  };

  // Value: protects=a frame that reuses the id of a dispatched call is refused when it arrives, so it cannot run after that call replied and freed the id while an earlier call still holds the preparation queue; fails_when=ownership of the id is checked only when the frame is prepared; why_new=review G12
  test('a frame with the id of a dispatched call that arrives behind a held preparation queue is refused at once, and no second result carries that id', async () => {
    const pauseA = pauseRead(RECEIPT(6));
    try {
      const p = await rawPeer(OWNER_TOKEN);
      const originalA = sendWhole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(6) }, people.danaCancel.claim);
      await pauseA.reached;
      const holder = await holdFifo(p);
      sendWhole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(7) }, people.danaDup.claim, false, { id: originalA });
      const duplicate = await p.next(); // arrival check: the answer does not wait behind the held queue (a hang fails at the peer's 8 s bound)
      pauseA.release();
      const original = await p.next();
      p.send({ t: 'cancel', id: holder });
      const rest = await drain(p);
      expect({ duplicate: `${String(duplicate.id)}:${refusal(outcomeOf(duplicate))}`, original: `${String(original.id)}:${stateOf(outcomeOf(original))}`, rest: rest.length, unread: p.unread() })
        .toEqual({ duplicate: `${originalA}:owner_ipc_protocol/duplicate_id`, original: `${originalA}:committed`, rest: 2, unread: 0 });
      expect(rest.some(r => String(r).startsWith(`${originalA}:`))).toBe(false);
    } finally { pauseA.restore(); }
  });

  // Value: protects=a frame that reuses the id of a frame still waiting in the preparation queue is refused when it arrives, and the waiting frame still runs once; fails_when=a queued frame does not own its id; why_new=review G12
  test('a frame with the id of a frame still queued behind a held preparation queue is refused at once, and the queued frame still answers once', async () => {
    const pauseC = pauseRead(RECEIPT(7));
    pauseC.release(); // only counts the runs
    try {
      const p = await rawPeer(OWNER_TOKEN);
      const holder = await holdFifo(p);
      const queuedId = sendWhole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(7) }, people.danaDup.claim);
      sendWhole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(9) }, people.danaExtra.claim, false, { id: queuedId });
      const duplicate = await p.next(); // refused at arrival: it does not wait behind the held queue
      p.send({ t: 'cancel', id: holder });
      const queued = await p.next();
      expect({ duplicate: `${String(duplicate.id)}:${refusal(outcomeOf(duplicate))}`, queued: `${String(queued.id)}:${stateOf(outcomeOf(queued))}`, runs: pauseC.runs(), unread: p.unread() })
        .toEqual({ duplicate: `${queuedId}:owner_ipc_protocol/duplicate_id`, queued: `${queuedId}:committed`, runs: 1, unread: 0 });
    } finally { pauseC.restore(); }
  });

  // Value: protects=a call or fn frame whose member or name (or id) is not a primitive is answered frame_malformed on a connection that stays up, and nothing throws out of the socket reader; fails_when=the arrival check coerces the raw field with String() or Number(); why_new=review G14
  test('a call frame whose member, name or id cannot convert to a primitive is refused frame_malformed, and the connection still answers a valid call', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const unconvertible = { toString: 1, valueOf: 1 }; // a plain JSON object whose conversions are not functions: String() and Number() throw a TypeError
    const idMember = ++frameId, idName = ++frameId;
    p.send({ t: 'call', id: idMember, member: unconvertible, args: encodeValue([]) });
    p.send({ t: 'fn', id: idName, name: unconvertible, args: encodeValue([]) });
    p.send({ t: 'call', id: unconvertible, member: 'getPage', args: encodeValue(['notes/dana-race']) });
    const labelled = (f: Record<string, unknown>) => `${String(f.id)}:${refusal(outcomeOf(f))}`;
    const replies = [labelled(await p.next()), labelled(await p.next()), labelled(await p.next())];
    const after = await whole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(9) }, people.danaExtra.claim);
    expect({ replies, after: stateOf(after), unread: p.unread() })
      .toEqual({ replies: [`${idMember}:owner_ipc_protocol/frame_malformed`, `${idName}:owner_ipc_protocol/frame_malformed`, 'null:owner_ipc_protocol/frame_malformed'], after: 'committed', unread: 0 });
  });

  // Value: protects=a cancel frame, a txn control frame (begin, commit, rollback) or a call frame whose id or transaction reference cannot convert to a primitive is refused frame_malformed on a connection that stays up; fails_when=the cancel or txn path converts the raw field with Number() or String() in the socket reader; why_new=review round 6 follow-up
  test('a cancel or transaction control frame whose id or transaction reference cannot convert to a primitive is refused frame_malformed, and the connection still answers a valid call', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const unconvertible = { toString: 1, valueOf: 1 }; // String() and Number() throw a TypeError on it
    const ids = [++frameId, ++frameId, ++frameId, ++frameId, ++frameId];
    p.send({ t: 'cancel', id: unconvertible });
    for (const op of ['begin', 'commit', 'rollback']) p.send({ t: 'txn', op, id: unconvertible });
    p.send({ t: 'txn', op: 'begin', id: ids[0], txn: unconvertible });
    p.send({ t: 'txn', op: 'commit', id: ids[1], txn: unconvertible });
    p.send({ t: 'call', id: ids[2], member: 'getPage', args: encodeValue(['notes/dana-race']), txn: unconvertible });
    const labelled = (f: Record<string, unknown>) => `${String(f.id)}:${refusal(outcomeOf(f))}`;
    const replies: string[] = [];
    for (let n = 0; n < 7; n++) replies.push(labelled(await p.next()));
    const after = await whole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(9) }, people.danaExtra.claim);
    const malformed = 'owner_ipc_protocol/frame_malformed';
    expect({ replies, after: stateOf(after), unread: p.unread() })
      .toEqual({ replies: ['null', 'null', 'null', 'null', String(ids[0]), String(ids[1]), String(ids[2])].map(id => `${id}:${malformed}`), after: 'committed', unread: 0 });
  });

  // Value: protects=a frame without a usable id is never answered under an id, so its refusal cannot settle a live call whose id is 0 (an id the server accepts); fails_when=the refusal of a cancel, call, fn or txn frame carries id 0 (or any number) when the frame's own id is unusable; why_new=review G18
  test('a refusal of a frame without a usable id carries no id, so it cannot settle a pending call under id 0', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const unconvertible = { toString: 1, valueOf: 1 };
    const held = new Promise<void>(resolve => { positionRead = resolve; });
    p.send({ t: 'call', id: 0, member: 'getPage', args: encodeValue(['notes/dana-race']), min_position: 'cp1:99999.0', deadline_at: Date.now() + 25_000 }); // pending under id 0
    await held;
    p.send({ t: 'cancel', id: unconvertible });
    p.send({ t: 'cancel', id: 1.5 });
    p.send({ t: 'call', id: unconvertible, member: 'getPage', args: encodeValue([]) });
    p.send({ t: 'fn', id: 'not a number', name: 'x', args: encodeValue([]) });
    p.send({ t: 'txn', op: 'begin', id: unconvertible });
    p.send({ t: 'txn', op: 'commit', id: 2.5 });
    const seen: string[] = [];
    for (let n = 0; n < 6; n++) { const f = await p.next(); seen.push(`${String(f.t)}:${String(f.id)}:${refusal(outcomeOf(f))}`); }
    p.send({ t: 'cancel', id: 0 }); // the pending call is still there to cancel, and the queue frees
    const after = await whole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(9) }, people.danaExtra.claim);
    expect({ seen, after: stateOf(after), unread: p.unread() })
      .toEqual({ seen: Array(6).fill('result:null:owner_ipc_protocol/frame_malformed'), after: 'committed', unread: 0 });
  });

  // Value: protects=a probe-token peer's transaction frame is validated before the probe_only refusal, so a frame with an unusable id or transaction reference is frame_malformed and a fractional id is never echoed; fails_when=the probe refusal replies before the transaction fields are checked; why_new=review G19
  test('a probe-token peer\'s transaction frame with an unusable id or reference is refused frame_malformed, not probe_only', async () => {
    const p = await rawPeer(PROBE_TOKEN);
    const unconvertible = { toString: 1, valueOf: 1 };
    const good = ++frameId;
    p.send({ t: 'txn', op: 'begin', id: unconvertible });
    p.send({ t: 'txn', op: 'begin', id: 1.5 });
    p.send({ t: 'txn', op: 'commit', id: good, txn: unconvertible });
    p.send({ t: 'txn', op: 'begin', id: good + 1 });
    const labelled = (f: Record<string, unknown>) => `${String(f.id)}:${refusal(outcomeOf(f))}`;
    const replies: string[] = [];
    for (let n = 0; n < 4; n++) replies.push(labelled(await p.next()));
    expect(replies).toEqual(['null:owner_ipc_protocol/frame_malformed', 'null:owner_ipc_protocol/frame_malformed', `${good}:owner_ipc_protocol/frame_malformed`, `${good + 1}:permission_denied/probe_only`]);
  });

  // Value: protects=a call frame that is queued behind another call and is cancelled there never runs and never replies; fails_when=a queued frame has no cancel state, so a cancel that arrives while it waits is lost; why_new=review G13
  test('a frame cancelled while it waits behind a held preparation queue never runs and never replies', async () => {
    const pauseC = pauseRead(RECEIPT(7));
    pauseC.release(); // only counts the runs: a cancelled frame must make none
    try {
      const p = await rawPeer(OWNER_TOKEN);
      const holder = await holdFifo(p);
      const queuedId = sendWhole(p, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(7) }, people.danaDup.claim);
      p.send({ t: 'cancel', id: queuedId });
      p.send({ t: 'cancel', id: holder });
      const rest = await drain(p);
      expect({ runs: pauseC.runs(), rest: rest.length, queuedAnswered: rest.some(r => String(r).startsWith(`${queuedId}:`)), unread: p.unread() })
        .toEqual({ runs: 0, rest: 2, queuedAnswered: false, unread: 0 });
    } finally { pauseC.restore(); }
  });

  // Value: protects=a whole read with an extra parameter key its handler ignores is still re-authorized on every resend; fails_when=the re-run rule is decided by the parameter keys, so an accepted extra key falls back to the stored record; why_new=review G7
  test('a finished whole read that carried an extra, ignored parameter key is refused on a resend once its credential is revoked, never answered from the record', async () => {
    const p = await rawPeer(OWNER_TOKEN);
    const who = people.danaExtra;
    const params = { request_id: RECEIPT(9), ignored_extra_key: true };
    const req = Bun.randomUUIDv7();
    const before = stateOf(await whole(p, req, 'get_write_request', params, who.claim));
    await owner.revokeAccessToken(who.id);
    const retried = refusal(await whole(p, req, 'get_write_request', params, who.claim, true)); // the finished record is dropped, the read runs again
    const resent = refusal(await whole(p, req, 'get_write_request', params, who.claim));
    expect({ before, resent, retried }).toEqual({ before: 'committed', resent: 'permission_denied/credential_revoked', retried: 'permission_denied/credential_revoked' });
  });

  // Value: protects=a resend with an extra, ignored parameter key that arrives while the original runs is refused busy like any other, and its retry after the revocation is refused; fails_when=the extra key sends it down the attach path with the original's answer; why_new=review G7
  test('a whole read with an extra, ignored parameter key resent while the original is still running is refused busy, and its retry after the revocation is refused', async () => {
    const pause = pauseRead(RECEIPT(10));
    try {
      const first = await rawPeer(OWNER_TOKEN);
      const second = await rawPeer(OWNER_TOKEN);
      const who = people.danaExtraRun;
      const params = { request_id: RECEIPT(10), ignored_extra_key: true };
      const req = Bun.randomUUIDv7();
      const original = whole(first, req, 'get_write_request', params, who.claim);
      await pause.reached;
      await owner.revokeAccessToken(who.id);
      const busy = await whole(second, req, 'get_write_request', params, who.claim, true);
      pause.release();
      const finished = stateOf(await original);
      const retried = await whole(second, req, 'get_write_request', params, who.claim, true);
      expect({ busy: refusal(busy), original: finished, retried: refusal(retried), runs: pause.runs() })
        .toEqual({ busy: 'owner_busy/queue_full', original: 'committed', retried: 'permission_denied/credential_revoked', runs: 1 });
    } finally { pause.restore(); }
  });

  // Value: protects=a write resent while the original is still running keeps the attach rule (answered with the original's outcome, run once); fails_when=the busy rule of reads is applied to a write; why_new=the running-read change must not touch the write dedup
  test('a write resent while the original is still running still attaches: it answers the original outcome and the write runs once', async () => {
    const op = operationsByName.add_tag!;
    const handler = op.handler;
    let entered!: () => void; const reached = new Promise<void>(r => { entered = r; });
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let runs = 0;
    op.handler = async (ctx, params) => { runs++; entered(); await gate; return handler(ctx, params); };
    try {
      const first = await rawPeer(OWNER_TOKEN);
      const second = await rawPeer(OWNER_TOKEN);
      const who = people.danaTag;
      const req = Bun.randomUUIDv7();
      const params = { slug: 'notes/tagged', tag: 'attached' };
      const original = whole(first, req, 'add_tag', params, who.claim);
      await reached;
      const resend = whole(second, req, 'add_tag', params, who.claim, true);
      await new Promise(r => setTimeout(r, 300));
      release();
      expect({ original: refusal(await original), resend: refusal(await resend), runs, tags: (await owner.getTags('notes/tagged')).filter(t => t === 'attached').length })
        .toEqual({ original: 'answered', resend: 'answered', runs: 1, tags: 1 });
    } finally { release(); op.handler = handler; }
  });

  // Value: protects=a member key's whole read runs under the stored grant and never the grant its frame claims; fails_when=the frame's claimed principal (another member's token) or auth decides whose receipts are read; why_new=no test sent a member key's whole receipt read with a forged claim
  test('a member key\'s receipt reads run under its stored grant: a frame claiming another member\'s token principal reads none of that member\'s receipts, and the key\'s own receipt reads', async () => {
    const key = await rawPeer(people.memberKey.token);
    const forged = people.bob.claim;
    const plain = { ...people.memberKey.claim };
    const ownGet = await whole(key, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(4) }, plain);
    const ownWithForged = await whole(key, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(4) }, forged);
    const foreignGet = await whole(key, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(3) }, forged);
    const noClaimGet = await whole(key, Bun.randomUUIDv7(), 'get_write_request', { request_id: RECEIPT(4) }, null);
    const listed = async (claim: Claim | null) => {
      const out = await whole(key, Bun.randomUUIDv7(), 'list_write_requests', {}, claim);
      return out.ok ? (out.value as { requests: Array<{ request_id: string }> }).requests.map(r => r.request_id).sort() : refusal(out);
    };
    expect({
      ownGet: stateOf(ownGet), ownWithForged: stateOf(ownWithForged), foreignGet: refusal(foreignGet), noClaimGet: stateOf(noClaimGet),
      listedForged: await listed(forged), listedNone: await listed(null),
    }).toEqual({
      ownGet: 'committed', ownWithForged: 'committed', foreignGet: 'not_found/undefined', noClaimGet: 'committed',
      listedForged: [RECEIPT(4)], listedNone: [RECEIPT(4)],
    });
  });
});
