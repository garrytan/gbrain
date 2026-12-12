/**
 * An explicit close of a protocol v3 client while its replacement connection is still being made
 * (src/core/rust-engine/served/client.ts; Astra 6.3 round 18 finding M14).
 *
 * 1. Protects: `close()` ends the connection for good. A call waiting for the reconnect ends `owner_unavailable`
 *    `not_sent` at once (nothing is left pending), the replacement connection that was mid-handshake is disposed of
 *    when it arrives instead of being installed, and no waiting call is sent to the server after the close.
 * 2. Fails on: a call left pending until the replacement handshake finishes (or the reconnect budget ends) after the
 *    close; the replacement connection installed and the call dispatched to the server after the caller closed.
 * 3. Existing coverage: rust-served-reconnect.test.ts drives the reconnect itself; rust-served-wire.test.ts closes an
 *    established connection with a transaction open. Neither closes during a reconnect.
 * 4. Seam: a loopback TCP relay whose replacement connections can be held before they reach the real listener; the
 *    owner is a recording fake engine.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import net, { type Server, type Socket } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { serveOwnerEngine, type OwnerEngineServer } from '../src/core/rust-engine/owner-ipc/server.ts';
import { listenServed, type ServedListener } from '../src/core/rust-engine/served/listener.ts';
import { connectServed, type ServedConnection } from '../src/core/rust-engine/served/client.ts';
import { OWNER_TOKEN_IDS_CONFIG_KEY } from '../src/core/rust-engine/served/auth.ts';
import type { ServedServerOptions } from '../src/core/rust-engine/served/session.ts';

const TOKEN = 'gbrain_close_reconnect_owner_token';
const ownerInfo = { principal: { kind: 'legacy_token', id: 'tok-1' }, scopes: ['read', 'write', 'admin'], sourceId: 'default', hasSourceGrant: false, member: null, mayActFor: null, attest: null };

let dir: string;
let server: OwnerEngineServer;
let listener: ServedListener;
const ran: string[] = [];

const fake = {
  kind: 'rust', capabilities: new Set<string>(['persistence_journal']),
  getConfig: async (key: string) => key === OWNER_TOKEN_IDS_CONFIG_KEY ? JSON.stringify(['tok-1']) : null,
  getPage: async (slug: unknown) => { ran.push(`getPage:${String(slug)}`); return { slug }; },
  putPage: async (slug: unknown) => { ran.push(`putPage:${String(slug)}`); return { slug }; },
} as unknown as BrainEngine;

const servedOpts: ServedServerOptions = {
  verify: { verify: async (_engine, token) => { if (token === TOKEN) return { ...ownerInfo }; throw new Error('Invalid token'); } },
  log: () => {},
};

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'gbrain-served-close-reconnect-'));
  server = (await serveOwnerEngine(fake, join(dir, 'owner.sock'), { served: servedOpts, permits: 4, maxQueued: 4 }))!;
  listener = await listenServed(server, { host: '127.0.0.1', port: 0 });
});

afterAll(async () => {
  await listener?.close();
  await server?.close();
  rmSync(dir, { recursive: true, force: true });
});

const open: Array<{ close(): void }> = [];
afterEach(() => { for (const c of open.splice(0)) c.close(); ran.length = 0; });

interface Relay {
  port: number;
  cut(): void;
  /** From now on a new connection waits here, not yet piped to the listener, until `release()`. */
  hold(): void;
  release(): void;
  held(): number;
  heldClosedByClient(): number;
  stop(): Promise<void>;
}

async function relay(): Promise<Relay> {
  const sockets = new Set<Socket>();
  const waiting: Socket[] = [];
  let holding = false;
  let closedByClient = 0;
  const buffered = new Map<Socket, Buffer[]>();
  const pipe = (client: Socket) => {
    const upstream = net.createConnection({ host: '127.0.0.1', port: listener.port });
    sockets.add(upstream);
    upstream.on('error', () => {});
    for (const chunk of buffered.get(client) ?? []) upstream.write(chunk);
    buffered.delete(client);
    client.removeAllListeners('data');
    client.pipe(upstream);
    upstream.pipe(client);
    client.once('close', () => upstream.destroy());
    upstream.once('close', () => client.destroy());
  };
  const relayServer: Server = net.createServer(client => {
    sockets.add(client);
    client.on('error', () => {});
    if (holding) {
      waiting.push(client);
      // Read what the client sends (its hello) so that it sees the client closing, and replay it on release.
      const chunks: Buffer[] = [];
      buffered.set(client, chunks);
      client.on('data', (chunk: Buffer) => chunks.push(chunk));
      client.once('close', () => { if (waiting.includes(client)) closedByClient++; });
      return;
    }
    pipe(client);
  });
  await new Promise<void>(resolve => relayServer.listen(0, '127.0.0.1', () => resolve()));
  const port = (relayServer.address() as net.AddressInfo).port;
  const cut = () => { for (const s of sockets) s.destroy(); sockets.clear(); };
  return {
    port, cut,
    hold: () => { holding = true; },
    release: () => { holding = false; for (const client of waiting.splice(0)) if (!client.destroyed) pipe(client); },
    held: () => waiting.length,
    heldClosedByClient: () => closedByClient,
    stop: () => new Promise<void>(resolve => { cut(); relayServer.close(() => resolve()); }),
  };
}

async function client(port: number, extra: Record<string, unknown> = {}): Promise<ServedConnection> {
  const c = await connectServed(`gbrain+tcp://127.0.0.1:${port}`, { token: TOKEN, ...extra });
  open.push(c);
  return c;
}

type Outcome = { state: 'pending' } | { state: 'ok'; value: unknown } | { state: 'error'; code?: string; reason?: string };
const settle = (p: Promise<unknown>, ms: number): Promise<Outcome> => Promise.race([
  p.then((value): Outcome => ({ state: 'ok', value }), (e: unknown): Outcome => ({ state: 'error', code: (e as { code?: string }).code, reason: (e as { reason?: string }).reason })),
  Bun.sleep(ms).then((): Outcome => ({ state: 'pending' })),
]);

describe('close while the replacement connection is still being made', () => {
  test('a waiting call ends not_sent at once and the replacement is never installed or used', async () => {
    const r = await relay();
    try {
      const c = await client(r.port, { reconnectMs: 5_000 });
      expect(await c.request('call', 'getPage', ['before'])).toEqual({ slug: 'before' });
      r.hold();
      r.cut();
      await Bun.sleep(50);
      // The connection is gone and the replacement waits at the relay: this call waits for the reconnect.
      const waiting = c.request('call', 'getPage', ['waits-for-reconnect']);
      await Bun.sleep(200);
      expect(r.held()).toBeGreaterThan(0);
      expect(c.pending()).toBe(1);
      c.close();
      // Closed: the call ends now, with nothing left pending, before the replacement handshake can finish.
      const ended = await settle(waiting, 300);
      expect(ended).toEqual({ state: 'error', code: 'owner_unavailable', reason: 'not_sent' });
      expect(c.pending()).toBe(0);
      expect(c.closed).toBe(true);
      // The replacement now reaches the server: it must be disposed of, and nothing may be dispatched.
      r.release();
      await Bun.sleep(400);
      expect(ran).toEqual(['getPage:before']);
      expect(c.pending()).toBe(0);
      // The call that arrives after the close is refused without reaching the server.
      const late = await settle(c.request('call', 'getPage', ['late']), 300);
      expect(late).toMatchObject({ state: 'error', code: 'owner_unavailable' });
      expect(ran).toEqual(['getPage:before']);
    } finally { await r.stop(); }
  });

  test('a close during the hello wait closes the replacement connection itself', async () => {
    const r = await relay();
    try {
      const c = await client(r.port, { reconnectMs: 5_000 });
      expect(await c.request('call', 'getPage', ['before'])).toEqual({ slug: 'before' });
      r.hold();
      r.cut();
      await Bun.sleep(50);
      const waiting = c.request('call', 'getPage', ['waits-for-reconnect']);
      await Bun.sleep(200);
      expect(r.held()).toBeGreaterThan(0);
      c.close();
      expect(await settle(waiting, 300)).toMatchObject({ state: 'error', code: 'owner_unavailable' });
      // The replacement the client had opened (and is waiting on a hello from) is closed by the client.
      await Bun.sleep(100);
      expect(r.heldClosedByClient()).toBe(r.held());
      expect(ran).toEqual(['getPage:before']);
    } finally { await r.stop(); }
  });
});
