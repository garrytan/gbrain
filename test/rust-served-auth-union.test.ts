/**
 * The order of the served bearer check after the member-key lift met the probe token
 * (src/core/rust-engine/served/auth.ts `authenticateToken`, src/core/rust-engine/served/session.ts recheck timer).
 *
 * Authoring gate (docs/TESTING.md): (1) protects a brain server from a credential that gets a wider principal than it
 * has: the probe token, owner token and member key checks run in one order, and every other credential is refused.
 * (2) Fails when an id on both the probe and owner lists gets the owner principal; when a token that is not a legacy
 * token gets in, with multi-user off or on; when a member key gets past the closed member wire; when a probe-token
 * connection is not rechecked, so a revoked probe token keeps working; or when a token with no string id gets any
 * principal. (3) rust-served-probe-token and rust-served-member-token cover each kind alone; nothing covered the order
 * the merge of the two chose. (4) Seams: the bearer check, the owner and probe lists and the member wire are injected;
 * the recheck test uses a recording fake engine on a real owner server and a loopback listener, as
 * rust-served-probe-token.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import net, { type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { encodeLengthFrame, readLengthFrames, byteBudget } from '../src/core/rust-engine/served/framing.ts';
import {
  MEMBER_KEYS_ON_SERVED_WIRE, PROBE_TOKEN_IDS_CONFIG_KEY, authenticateToken, type VerifyDeps,
} from '../src/core/rust-engine/served/auth.ts';
import { decodeError, encodeValue, type Wire } from '../src/core/rust-engine/owner-ipc/codec.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';

const START = 1_800_000_000_000;
const grantFree = { sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };
const fullScopes = ['read', 'write', 'admin'];

/** A fake engine whose store answers `multiuser` as given (null: no open store). */
function engineWith(multiuser: boolean | null): BrainEngine {
  return {
    kind: 'rust',
    getConfig: async () => null,
    openStoreIfOpen: () => (multiuser === null ? null : { multiuser }),
  } as unknown as BrainEngine;
}

/** The bearer check answers `info` for every token; the owner and probe lists name `ids`. */
function depsFor(info: Record<string, unknown>, ids: { owners?: string[]; probes?: string[] }, extra: Partial<VerifyDeps> = {}): VerifyDeps {
  return {
    verify: async () => info as never,
    ownerIds: async () => new Set(ids.owners ?? []),
    ownerExpiries: async () => new Map(),
    probeExpiries: async () => new Map((ids.probes ?? []).map(id => [id, START + 60_000])),
    now: () => START,
    ...extra,
  };
}

/** The refusal reason `authenticateToken` throws, or the principal kind it returns. */
async function outcome(engine: BrainEngine, deps: VerifyDeps): Promise<string> {
  try {
    const p = await authenticateToken(engine, 'gbrain_union_test_token', deps);
    return `admitted:${p.kind}`;
  } catch (error) {
    const reason = (error as { reason?: unknown }).reason;
    return typeof reason === 'string' ? `refused:${reason}` : `threw:${String(error)}`;
  }
}

describe('the served bearer check after the member-key lift', () => {
  test('(i) an id on both the probe list and the owner list gets the probe principal, never the owner principal', async () => {
    const info = { principal: { kind: 'legacy_token', id: 'both-1' }, scopes: ['read'], ...grantFree };
    for (const multiuser of [false, true, null]) {
      const deps = depsFor(info, { owners: ['both-1'], probes: ['both-1'] });
      const p = await authenticateToken(engineWith(multiuser), 'gbrain_union_test_token', deps);
      expect(p.kind).toBe('probe_token');
      expect(p.key).toBe('probe_token:both-1');
      expect(p.floorRemote).toBe(false);
    }
    // With full scopes the id still never becomes an owner: a probe-listed token with more than read is refused.
    const wide = { ...info, scopes: fullScopes };
    expect(await outcome(engineWith(false), depsFor(wide, { owners: ['both-1'], probes: ['both-1'] }))).toBe('refused:token_not_owner');
  });

  test('(ii) a token that is not a legacy token is refused token_not_owner with multi-user off, even on both lists', async () => {
    for (const kind of ['oauth_client', 'oauth_token', undefined]) {
      const info = { principal: { kind, id: 'client-1' }, scopes: fullScopes, ...grantFree };
      const lists = { owners: ['client-1'], probes: ['client-1'] };
      for (const multiuser of [false, null]) {
        expect(await outcome(engineWith(multiuser), depsFor(info, lists))).toBe('refused:token_not_owner');
        // Read scope only, as a probe token has: the probe list never admits it either.
        expect(await outcome(engineWith(multiuser), depsFor({ ...info, scopes: ['read'] }, lists))).toBe('refused:token_not_owner');
        // Bound to a member and with the member wire open: multi-user off still refuses it.
        const bound = { ...info, member: { id: 'member-1', groups: [] } };
        expect(await outcome(engineWith(multiuser), depsFor(bound, lists, { memberWire: () => true }))).toBe('refused:token_not_owner');
      }
    }
  });

  test('(iii) a member key is refused member_wire_closed while MEMBER_KEYS_ON_SERVED_WIRE is false', async () => {
    expect(MEMBER_KEYS_ON_SERVED_WIRE).toBe(false);
    // A legacy token that is not an owner token, bound to an enabled member, on a multi-user store: the default wire.
    const member = { principal: { kind: 'legacy_token', id: 'member-key-1' }, scopes: fullScopes, ...grantFree,
      member: { id: 'member-1', groups: [] } };
    expect(await outcome(engineWith(true), depsFor(member, {}))).toBe('refused:member_wire_closed');
    // A token that is not a legacy token, bound to a member on the same store, is never a member key: refused
    // token_not_owner, with the wire closed and with it open.
    const client = { ...member, principal: { kind: 'oauth_client', id: 'client-2' } };
    expect(await outcome(engineWith(true), depsFor(client, {}))).toBe('refused:token_not_owner');
    expect(await outcome(engineWith(true), depsFor(client, {}, { memberWire: () => true }))).toBe('refused:token_not_owner');
  });

  test('(v) a token with no string id is refused token_not_owner, whatever the lists, store and wire say', async () => {
    const lists = { owners: ['7', 'undefined', 'null'], probes: ['7', 'undefined', 'null'] };
    const bound = { member: { id: 'member-1', groups: [] } };
    for (const principal of [undefined, null, { kind: 'legacy_token' }, { kind: 'legacy_token', id: 7 }, { kind: 'legacy_token', id: null }]) {
      for (const multiuser of [false, true]) {
        const info = { principal, scopes: fullScopes, ...grantFree, ...bound };
        expect(await outcome(engineWith(multiuser), depsFor(info, lists, { memberWire: () => true }))).toBe('refused:token_not_owner');
      }
    }
  });
});

// (iv): a probe-token connection is rechecked by the session's timer like any token connection.
const PROBE_TOKEN = 'gbrain_union_test_probe';
const probeInfo = { principal: { kind: 'legacy_token', id: 'probe-1' }, scopes: ['read'], ...grantFree };
let revoked = false;
let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;
const ran: string[] = [];
const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal']),
  getConfig: async (key: string) => key === PROBE_TOKEN_IDS_CONFIG_KEY ? JSON.stringify({ 'probe-1': Date.now() + 600_000 }) : null,
  readPersistenceBrainId: async () => { ran.push('readPersistenceBrainId'); return 'brain-1'; },
  disconnect: async () => {},
} as unknown as BrainEngine;
const servedOpts: ServedServerOptions = {
  verify: {
    verify: async (_engine, token) => {
      if (token === PROBE_TOKEN && !revoked) return { ...probeInfo } as never;
      throw new Error('Invalid token');
    },
  },
  positions: async () => ({ sequence: 5, index: 0, exact: true }),
  transactions: () => true,
  helloTimeoutMs: 2_000,
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-served-union-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

type Peer = { socket: Socket; send(frame: object): void; next(): Promise<Record<string, unknown>> };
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
const call = (id: number, member: string) => ({ t: 'call', id, member, args: encodeValue([]), req: Bun.randomUUIDv7() });

describe('a probe-token connection on a brain server', () => {
  test('(iv) is rechecked by the timer: a revoked probe token is refused on its next call', async () => {
    revoked = false;
    const p = await rawPeer();
    try {
      p.send({ t: 'hello', v: 3, version: 3, caps: ['request_ids', 'positions', 'txn', 'follower'], auth: { scheme: 'bearer', token: PROBE_TOKEN } });
      expect((await p.next()).t).toBe('hello');
      p.send(call(1, 'readPersistenceBrainId'));
      expect((await p.next()).ok).toBe(true);
      revoked = true; // the token row is revoked on the server: the bearer check now refuses it
      await Bun.sleep(2_600); // one recheck (RECHECK_MS) reads the revocation
      p.send(call(2, 'readPersistenceBrainId'));
      const reply = await p.next();
      expect(reply.ok).not.toBe(true);
      expect(decodeError(reply.error as Wire)).toMatchObject({ code: 'permission_denied', reason: 'token_expired' });
      expect(ran).toEqual(['readPersistenceBrainId']);
    } finally {
      revoked = false;
      p.socket.destroy();
    }
  }, 30_000);
});
