/**
 * The engine swap's probe token on a brain server (src/core/rust-engine/served/auth.ts `rust_server.probe_token_ids`,
 * src/core/rust-engine/served/session.ts).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a multi-user Rust brain from the swap run's probe credential: it reads
 * the brain id and does nothing else, and stops at its expiry. (2) Fails when a probe token is refused at its hello or
 * on its one call, when any other call, whole operation or transaction of a probe token runs, when a token call (mint,
 * list, revoke) runs for it, when an expired or write-scope probe token gets in, or when an owner server token loses
 * any right. (3) rust-served-wire/review cover the owner token; nothing covered a narrower principal. (4) Seams: a
 * recording fake engine on a real owner server and a loopback listener, as rust-served-review.test.ts; the bearer check
 * and the clock are injected.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import net, { type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { encodeLengthFrame, readLengthFrames, byteBudget } from '../src/core/rust-engine/served/framing.ts';
import {
  OWNER_TOKEN_IDS_CONFIG_KEY, PROBE_TOKEN_IDS_CONFIG_KEY, authenticateToken, probeTokenExpiries,
} from '../src/core/rust-engine/served/auth.ts';
import { OWNER_RUN_OPERATION } from '../src/core/rust-engine/owner-ipc/forwarded-names.ts';
import { decodeError, decodeValue, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';

const OWNER_TOKEN = 'gbrain_probe_test_owner';
const PROBE_TOKEN = 'gbrain_probe_test_probe';
const WIDE_PROBE_TOKEN = 'gbrain_probe_test_wide_probe';
const START = 1_800_000_000_000;
const grantFree = { sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };
const ownerInfo = { principal: { kind: 'legacy_token', id: 'owner-1' }, scopes: ['read', 'write', 'admin'], ...grantFree };
const probeInfo = { principal: { kind: 'legacy_token', id: 'probe-1' }, scopes: ['read'], ...grantFree };
const wideProbeInfo = { principal: { kind: 'legacy_token', id: 'probe-2' }, scopes: ['read', 'write', 'admin'], ...grantFree };

let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;
const ran: string[] = [];
let now = START;
const probeExpiry = () => START + 60_000;

const record = (name: string) => async (...args: unknown[]) => { ran.push(name); return name === 'listAccessTokens' ? [] : args.length ? String(args[0]) : null; };
const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal']),
  getConfig: async (key: string) => key === OWNER_TOKEN_IDS_CONFIG_KEY ? JSON.stringify(['owner-1'])
    : key === PROBE_TOKEN_IDS_CONFIG_KEY ? JSON.stringify({ 'probe-1': probeExpiry(), 'probe-2': probeExpiry() }) : null,
  readPersistenceBrainId: async () => { ran.push('readPersistenceBrainId'); return 'brain-1'; },
  getPage: record('getPage'),
  putPage: record('putPage'),
  setConfig: record('setConfig'),
  listAccessTokens: record('listAccessTokens'),
  insertAccessToken: record('insertAccessToken'),
  revokeAccessTokensNamed: record('revokeAccessTokensNamed'),
  disconnect: async () => {},
  transaction: async (fn: (tx: unknown) => Promise<unknown>) => { ran.push('transaction:begin'); return await fn(fake); },
} as unknown as BrainEngine;

const servedOpts: ServedServerOptions = {
  verify: {
    verify: async (_engine, token) => {
      if (token === OWNER_TOKEN) return { ...ownerInfo };
      if (token === PROBE_TOKEN) return { ...probeInfo };
      if (token === WIDE_PROBE_TOKEN) return { ...wideProbeInfo };
      throw new Error('Invalid token');
    },
    now: () => now,
  },
  positions: async () => ({ sequence: 5, index: 0, exact: true }),
  transactions: () => true,
  helloTimeoutMs: 2_000,
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-served-probe-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

afterEach(() => { ran.length = 0; now = START; });

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>>; closed: Promise<void> };
function rawPeer(): Promise<Peer> {
  return new Promise(resolve => {
    const socket = net.createConnection({ host: '127.0.0.1', port: listener.port }, () => {
      const queue: Record<string, unknown>[] = [];
      const waiters: Array<(f: Record<string, unknown>) => void> = [];
      readLengthFrames(socket, { maxFrameBytes: () => 1 << 26, budget: byteBudget(1 << 30), onFrame: f => { const w = waiters.shift(); if (w) w(f); else queue.push(f); }, onBad: () => {} });
      const closed = new Promise<void>(r => socket.once('close', () => r()));
      resolve({ socket, send: f => socket.write(encodeLengthFrame(f)!), next: () => queue.length ? Promise.resolve(queue.shift()!) : new Promise(r => waiters.push(r)), closed });
    });
    socket.on('error', () => {});
  });
}
async function hello(token: string): Promise<{ peer: Peer; answer: Record<string, unknown> }> {
  const peer = await rawPeer();
  peer.send({ t: 'hello', v: 3, version: 3, caps: ['request_ids', 'positions', 'txn', 'follower'], auth: { scheme: 'bearer', token } });
  return { peer, answer: await peer.next() };
}
async function helloed(token: string): Promise<Peer> {
  const { peer, answer } = await hello(token);
  expect(answer.t).toBe('hello');
  return peer;
}
const errorOf = (frame: Record<string, unknown>) => decodeError(frame.error as Wire) as { code?: string; reason?: string };
const call = (id: number, member: string, args: unknown[] = []) => ({ t: 'call', id, member, args: encodeValue(args), req: Bun.randomUUIDv7() });
const refusal = async (p: Peer) => { const f = await p.next(); return f.ok === true ? 'ran' : { code: errorOf(f).code, reason: errorOf(f).reason }; };
const PROBE_ONLY = { code: 'permission_denied', reason: 'probe_only' };

describe('a probe token on a brain server', () => {
  test('its hello is answered and its one call, readPersistenceBrainId, runs', async () => {
    const p = await helloed(PROBE_TOKEN);
    p.send(call(1, 'readPersistenceBrainId'));
    const reply = await p.next();
    expect(reply.ok).toBe(true);
    expect(decodeValue(reply.value as Wire)).toBe('brain-1');
    expect(ran).toEqual(['readPersistenceBrainId']);
    p.socket.destroy();
  });

  test('every other call, read or write, is refused permission_denied before it runs', async () => {
    const p = await helloed(PROBE_TOKEN);
    p.send(call(1, 'getPage', ['notes/a']));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send(call(2, 'putPage', ['notes/a', { type: 'note', title: 'a', compiled_truth: 'x', timeline: '' }]));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send(call(3, 'setConfig', ['k', 'v']));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    // The one call with a claimed access record, or inside a transaction, is refused too.
    p.send({ ...call(4, 'readPersistenceBrainId'), access: encodeValue({ identity: [] }) });
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send({ ...call(5, 'readPersistenceBrainId'), txn: 'some-txn' });
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    // A whole operation of any kind.
    p.send({ t: 'fn', id: 6, name: OWNER_RUN_OPERATION, args: encodeValue(['get_page', { slug: 'notes/a' }, { sourceId: 'default' }, { auth: null }]), req: Bun.randomUUIDv7() });
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    expect(ran).toEqual([]);
    p.socket.destroy();
  });

  test('a transaction never begins', async () => {
    const p = await helloed(PROBE_TOKEN);
    p.send({ t: 'txn', id: 1, op: 'begin' });
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send({ t: 'txn', id: 2, op: 'begin', read_only: true });
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    expect(ran).toEqual([]);
    p.socket.destroy();
  });

  test('a transaction frame from a probe token that stopped working is refused as probe-only before the transaction code reads it', async () => {
    const p = await helloed(PROBE_TOKEN);
    const original = fake.getConfig;
    (fake as unknown as { getConfig: unknown }).getConfig = async (key: string) => key === PROBE_TOKEN_IDS_CONFIG_KEY
      ? JSON.stringify({ 'probe-1': Date.now() - 1 }) : original(key);
    try {
      await Bun.sleep(2_600); // one recheck (RECHECK_MS) reads the past expiry: the credential is now stale
      // The transaction code would answer token_expired; the probe gate answers first, so nothing reaches it.
      p.send({ t: 'txn', id: 1, op: 'begin' });
      expect(await refusal(p)).toEqual(PROBE_ONLY);
    } finally {
      (fake as unknown as { getConfig: unknown }).getConfig = original;
      p.socket.destroy();
    }
    expect(ran).toEqual([]);
  });

  test('it cannot mint, list or revoke tokens', async () => {
    const p = await helloed(PROBE_TOKEN);
    p.send(call(1, 'listAccessTokens'));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send(call(2, 'insertAccessToken', [{ name: 'x', token_hash: 'h', scopes: ['read', 'write', 'admin'] }]));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    p.send(call(3, 'revokeAccessTokensNamed', ['owner']));
    expect(await refusal(p)).toEqual(PROBE_ONLY);
    for (const [id, op] of [[4, 'auth_create'], [5, 'auth_list'], [6, 'auth_revoke']] as const) {
      p.send({ t: 'fn', id, name: OWNER_RUN_OPERATION, args: encodeValue([op, { name: 'x' }, { sourceId: 'default' }, { auth: null }]), req: Bun.randomUUIDv7() });
      expect(await refusal(p)).toEqual(PROBE_ONLY);
    }
    expect(ran).toEqual([]);
    p.socket.destroy();
  });

  test('an expired probe token is refused at its hello, and a live one stops at its expiry', async () => {
    now = probeExpiry();
    const late = await hello(PROBE_TOKEN);
    expect(late.answer.t).toBe('refused');
    expect(errorOf(late.answer)).toMatchObject({ code: 'permission_denied', reason: 'token_expired' });
    await late.peer.closed;

    now = START;
    const p = await helloed(PROBE_TOKEN);
    // The session checks the principal's expiry against the wall clock; move the listed expiry into the past.
    const original = fake.getConfig;
    p.send(call(1, 'readPersistenceBrainId'));
    expect((await p.next()).ok).toBe(true);
    (fake as unknown as { getConfig: unknown }).getConfig = async (key: string) => key === PROBE_TOKEN_IDS_CONFIG_KEY
      ? JSON.stringify({ 'probe-1': Date.now() - 1 }) : original(key);
    try {
      await Bun.sleep(2_600); // one recheck (RECHECK_MS) reads the new expiry
      p.send(call(2, 'readPersistenceBrainId'));
      expect(await refusal(p)).toMatchObject({ code: 'permission_denied', reason: 'token_expired' });
    } finally {
      (fake as unknown as { getConfig: unknown }).getConfig = original;
      p.socket.destroy();
    }
    expect(ran).toEqual(['readPersistenceBrainId']);
  });

  test('a probe-listed token with more than the read scope is refused at its hello', async () => {
    const { peer, answer } = await hello(WIDE_PROBE_TOKEN);
    expect(answer.t).toBe('refused');
    expect(errorOf(answer)).toMatchObject({ code: 'permission_denied', reason: 'token_not_owner' });
    await peer.closed;
    expect(ran).toEqual([]);
  });

  test('an owner server token keeps every right it had', async () => {
    const p = await helloed(OWNER_TOKEN);
    p.send(call(1, 'putPage', ['notes/owner', { type: 'note', title: 'o', compiled_truth: 'x', timeline: '' }]));
    expect((await p.next()).ok).toBe(true);
    p.send(call(2, 'listAccessTokens'));
    expect((await p.next()).ok).toBe(true);
    p.send({ t: 'txn', id: 3, op: 'begin' });
    expect((await p.next()).ok).toBe(true);
    expect(ran).toEqual(['putPage', 'listAccessTokens', 'transaction:begin']);
    p.socket.destroy();
  });
});

describe('the probe token decision', () => {
  const deps = (probes: Map<string, number> | null, owners: string[] = []) => ({
    verify: async () => ({ ...probeInfo }), ownerIds: async () => new Set(owners), ownerExpiries: async () => new Map<string, number>(),
    probeExpiries: async () => probes, now: () => START,
  });
  const reasonOf = (p: Promise<unknown>) => p.then(() => 'accepted', (e: { reason?: string }) => e.reason);

  test('a listed probe token becomes a probe principal with its expiry, even when the owner list names it too', async () => {
    expect(await authenticateToken({} as BrainEngine, 'tok', deps(new Map([['probe-1', START + 5]])))).toEqual(
      { kind: 'probe_token', key: 'probe_token:probe-1', floorRemote: false, expiresAt: START + 5 });
    expect(await authenticateToken({} as BrainEngine, 'tok', deps(new Map([['probe-1', START + 5]]), ['probe-1']))).toMatchObject({ kind: 'probe_token' });
  });

  test('an unlisted or unreadable probe list admits no probe token', async () => {
    expect(await reasonOf(authenticateToken({} as BrainEngine, 'tok', deps(new Map())))).toBe('token_not_owner');
    expect(await reasonOf(authenticateToken({} as BrainEngine, 'tok', deps(null)))).toBe('token_not_owner');
  });

  test('the config reader: an entry without a finite expiry refuses every probe token', async () => {
    const reading = (raw: string | null) => probeTokenExpiries({ getConfig: async (key: string) => (key === PROBE_TOKEN_IDS_CONFIG_KEY ? raw : null) } as never);
    expect(await reading(null)).toEqual(new Map());
    expect(await reading('{"a":5}')).toEqual(new Map([['a', 5]]));
    expect(await reading('["a"]')).toBeNull();
    expect(await reading('{"a":null}')).toBeNull();
    expect(await reading('{"a":"soon"}')).toBeNull();
    expect(await reading('not json')).toBeNull();
  });
});
