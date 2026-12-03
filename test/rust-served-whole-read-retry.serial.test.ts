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
 *    - (round 2) a resend that arrives while the original whole read is still RUNNING does not get the original's answer: it waits for the
 *      read to settle and runs again under the current authorization, so a revocation between the two is honoured; a running write still
 *      answers its attached resend and runs once.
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
const OWNER = 'alice-example';
const MEMBER = 'dana-member';
const OTHER = 'bob-example';
const CONTEXT = { sourceId: 'default', transport: 'http', admissionOrigin: 'interactive' };
const RECEIPT = (n: number) => `b0000000-0000-4000-8000-0000000000e${n}`;
let dir = '';
let owner: RustEngine;
let listener: ServedListener;
const peers: Socket[] = [];

type Claim = Record<string, unknown>;
type Who = { token: string; id: string; claim: Claim };
const people: Record<'dana' | 'danaRevoked' | 'danaPage' | 'danaSkills' | 'danaTag' | 'danaRace' | 'bob' | 'memberKey', Who> = {} as never;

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

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>> };
/** A raw protocol v3 peer past its hello with `token`, speaking request ids (the test sends frames by hand). */
function rawPeer(token: string): Promise<Peer> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(f: Record<string, unknown>) => void> = [];
      readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
      const peer: Peer = { socket, send: f => { socket.write(encodeLengthFrame(f)!); },
        next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise<Record<string, unknown>>(r => waiters.push(r)) };
      peer.send({ t: 'hello', v: 3, version: 3, caps: ['request_ids', 'positions'], auth: { scheme: 'bearer', token } });
      void peer.next().then(() => { peers.push(socket); resolve(peer); });
    });
    socket.on('error', () => {});
  });
}

type Outcome = { ok: true; value: unknown } | { ok: false; code: unknown; reason: unknown };
let frameId = 0;
/** One whole operation of `claim` under request id `req` (`retry` marks a resend after a lost answer). */
async function whole(peer: Peer, req: string, name: string, params: Record<string, unknown>, claim: Claim | null, retry = false): Promise<Outcome> {
  peer.send({ t: 'fn', id: ++frameId, name: OWNER_RUN_OPERATION, args: encodeValue([name, params, CONTEXT, { auth: claim }]), req, remote: true, ...(retry ? { retry: true } : {}) });
  const reply = await peer.next();
  if (reply.ok === true) return { ok: true, value: (decodeValue(reply.value as Wire) as { result: unknown }).result };
  const e = decodeError(reply.error as Wire) as { code?: unknown; reason?: unknown };
  return { ok: false, code: e.code, reason: e.reason };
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
        return await new GBrainOAuthProvider({ sql: sqlQueryForEngine(e), engine: e }).verifyAccessToken(t) as never;
      },
      ownerIds: async () => new Set(['owner']),
      memberWire: () => true,
    } } });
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
    people.bob = await mint('token-bob-example', OTHER, ['read', 'write']);
    people.memberKey = await mint('key-dana-member', MEMBER, ['read', 'write']);
    await owner.putPage('notes/dana-page', { type: 'note', title: 'Dana page', compiled_truth: 'A page dana-member writes.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/dana-race', { type: 'note', title: 'Dana race', compiled_truth: 'A page for the running-read race.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/key-page', { type: 'note', title: 'Key page', compiled_truth: 'A page a member key writes.', timeline: '', frontmatter: {} } as never);
    await owner.putPage('notes/tagged', { type: 'note', title: 'Tagged', compiled_truth: 'Tag me.', timeline: '', frontmatter: {} } as never);
    await receiptOf(people.danaRevoked, 'notes/dana-page', RECEIPT(1));
    await receiptOf(people.danaPage, 'notes/dana-page', RECEIPT(2));
    await receiptOf(people.danaRace, 'notes/dana-race', RECEIPT(5));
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

  // Value: protects=a resend that arrives while the original whole read is still running is re-authorized, not handed the original's answer; fails_when=the resend attaches to the running read and is answered after its credential was revoked; why_new=RequestTable.begin attached every resend of a running call, a read included, so a revocation between the original's authorization and its answer was never seen by the resend
  test('a whole read resent while the original is still running waits for it and then runs again: the resend is refused once the credential is revoked, the original is answered', async () => {
    const op = operationsByName.get_write_request!;
    const handler = op.handler;
    let entered!: () => void; const reached = new Promise<void>(r => { entered = r; });
    let release!: () => void; const gate = new Promise<void>(r => { release = r; });
    let runs = 0;
    // The read has passed every authorization check and holds its answer: it pauses before returning (the test-local wrapper, no product seam).
    op.handler = async (ctx, params) => { runs++; const result = await handler(ctx, params); if (runs === 1) { entered(); await gate; } return result; };
    try {
      const first = await rawPeer(OWNER_TOKEN);
      const second = await rawPeer(OWNER_TOKEN);
      const who = people.danaRace;
      const req = Bun.randomUUIDv7();
      const original = whole(first, req, 'get_write_request', { request_id: RECEIPT(5) }, who.claim);
      await reached;
      await owner.revokeAccessToken(who.id);
      const resend = whole(second, req, 'get_write_request', { request_id: RECEIPT(5) }, who.claim, true);
      await new Promise(r => setTimeout(r, 300)); // the resend has reached the server and found the read running
      release();
      expect({ original: stateOf(await original), resend: refusal(await resend), runs })
        .toEqual({ original: 'committed', resend: 'permission_denied/credential_revoked', runs: 1 });
    } finally { release(); op.handler = handler; }
  });

  // Value: protects=a write resent while the original is still running keeps the attach rule (answered with the original's outcome, run once); fails_when=the wait-and-rerun rule of reads is applied to a write; why_new=the running-read change must not touch the write dedup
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
