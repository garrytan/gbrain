/**
 * Module-singleton lifecycle races in `src/core/db.ts` and
 * `src/core/postgres-engine.ts` (#1471, #1745), driven DB-free: the pools
 * dial a local TCP endpoint that accepts connections and never answers the
 * Postgres handshake, so each `SELECT 1` stays pending until the test makes
 * the endpoint answer with a FATAL error. That holds a connect "in flight"
 * for as long as a case needs.
 *
 * The live owner/borrower lifecycle against real Postgres is owned by
 * test/e2e/postgres-engine-disconnect-idempotency.test.ts,
 * test/e2e/db-singleton-shared-recovery.test.ts and
 * test/e2e/postgres-reconnect-singleton.test.ts.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Socket } from 'net';
import * as db from '../src/core/db.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { GBrainError } from '../src/core/types.ts';
import { toAgentError } from '../src/core/agent-output.ts';

function fatal(): Buffer {
  const body = Buffer.from('SFATAL\0C57P01\0Mtest endpoint refused\0\0');
  const head = Buffer.alloc(5);
  head.write('E', 0);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
}

async function openEndpoint() {
  const held: Socket[] = [];
  const dialWaiters: Array<() => void> = [];
  let refusing = false;
  let dials = 0;
  const server = createServer(socket => {
    dials++;
    held.push(socket);
    for (const wake of dialWaiters.splice(0)) wake();
    socket.on('data', () => { if (refusing && !socket.writableEnded) socket.end(fatal()); });
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `postgres://user@127.0.0.1:${(server.address() as AddressInfo).port}/gbrain`,
    dials: () => dials,
    waitForDial: (target = 1, ms = 2_000) => {
      if (dials >= target) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timed out waiting for ${target} dial(s), saw ${dials}`)), ms);
        const check = () => {
          if (dials >= target) { clearTimeout(timer); resolve(); }
          else dialWaiters.push(check);
        };
        dialWaiters.push(check);
      });
    },
    refuse() { refusing = true; for (const socket of held.splice(0)) socket.end(fatal()); },
    hold() { refusing = false; },
    close() { server.close(); },
  };
}

let endpoint: Awaited<ReturnType<typeof openEndpoint>>;
let url: string;
let pending: Promise<unknown>[] = [];

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const settle = <T>(p: Promise<T>) => { const s = p.catch(e => e); pending.push(s); return s; };
const within = <T>(p: Promise<T>, ms = 500) => Promise.race([p.then(() => 'resolved'), sleep(ms).then(() => 'pending')]);

async function dialedAfterSettling(): Promise<number> {
  await sleep(150);
  return endpoint.dials();
}

beforeEach(async () => {
  endpoint = await openEndpoint();
  url = endpoint.url;
});

afterEach(async () => {
  endpoint.refuse();
  await Promise.all(pending);
  pending = [];
  await db.disconnect();
  endpoint.close();
});

describe('module-singleton ownership under concurrent connects', () => {
  test('an engine that joins an in-flight create is a borrower: one pool is dialed and its disconnect leaves it', async () => {
    const owner = new PostgresEngine();
    const borrower = new PostgresEngine();

    settle(owner.connect({ database_url: url }));
    const borrowerConnect = settle(borrower.connect({ database_url: url }));

    expect(await within(borrowerConnect)).toBe('resolved');
    const pool = db.getConnection();
    await borrower.disconnect();

    expect(db.getConnection()).toBe(pool);
    expect(await dialedAfterSettling()).toBe(1);
  });

  test('db.connect() and PostgresEngine.connect() fail closed on a different database_url without silent reuse or secret leaks', async () => {
    const secondEndpoint = await openEndpoint();
    const secretA = 'pw_alpha_secret_12953';
    const secretB = 'pw_beta_secret_12953';
    const urlA = url.replace('postgres://user@', `postgres://alice:${secretA}@`);
    const urlB = secondEndpoint.url.replace('postgres://user@', `postgres://bob:${secretB}@`).replace('/gbrain', '/before_db');
    const warns: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => { warns.push(args.map(String).join(' ')); };
    try {
      const owner = new PostgresEngine();
      settle(owner.connect({ database_url: urlA }));
      const livePool = db.getConnection();

      // Direct db.connect() with a different URL while the singleton connect is in flight must reject fail-closed.
      const dbErr = await db.connect({ database_url: urlB }).then(() => null, (e: unknown) => e);
      expect(dbErr).toBeInstanceOf(GBrainError);
      expect((dbErr as GBrainError).reason).toBe('database_url_mismatch');
      expect((dbErr as Error).message).not.toContain(secretA);
      expect((dbErr as Error).message).not.toContain(secretB);

      // PostgresEngine.connect() without poolSize must also reject fail-closed without corrupting _savedConfig or clobbering the live singleton.
      const stray = new PostgresEngine();
      const engErr = await stray.connect({ database_url: urlB }).then(() => null, (e: unknown) => e);
      expect(engErr).toBeInstanceOf(GBrainError);
      expect((engErr as GBrainError).reason).toBe('database_url_mismatch');
      expect(stray.connectedDatabaseUrl).toBeUndefined();
      await stray.disconnect();
      expect(db.getConnection()).toBe(livePool);

      // connectWithRetry must treat database_url_mismatch as permanent (fail in 1 attempt, never retry).
      let retryLogs = 0;
      const retryErr = await db.connectWithRetry(
        new PostgresEngine(),
        { database_url: urlB },
        { attempts: 3, baseDelayMs: 10, log: () => { retryLogs++; } },
      ).then(() => null, (e: unknown) => e);
      expect(retryErr).toBeInstanceOf(GBrainError);
      expect((retryErr as GBrainError).reason).toBe('database_url_mismatch');
      expect(retryLogs).toBe(0);

      // Zero silent-reuse warnings emitted and second endpoint was never dialed by the refused singleton connects.
      expect(warns.filter(w => w.includes('different database_url') || w.includes('Using existing connection'))).toEqual([]);
      expect(secondEndpoint.dials()).toBe(0);

      // Adversarial credential shapes in database_url_mismatch must never leak into Error.message, cause_description, or CLI/MCP/HTTP envelopes.
      const secretCases: Array<{ candidate: string; secret: string }> = [
        { candidate: `${urlB}?token=tok_secret_12953&apikey=key_secret_12953`, secret: 'tok_secret_12953' },
        { candidate: `${urlB}?password=first second_secret_12953`, secret: 'second_secret_12953' },
        { candidate: `${urlB}#frag_secret_12953`, secret: 'frag_secret_12953' },
        { candidate: 'postgresql://postgres:trunc_secret_12953', secret: 'trunc_secret_12953' },
        { candidate: 'postgresql://postgres:my /slash_secret_12953@127.0.0.1:5432/other_db', secret: 'slash_secret_12953' },
        { candidate: 'postgresql://postgres:my ?q_secret_12953@127.0.0.1:5432/other_db', secret: 'q_secret_12953' },
        { candidate: 'host=127.0.0.1 password=libpq_secret_12953 dbname=other_db', secret: 'libpq_secret_12953' },
        { candidate: 'raw_non_url_secret_12953', secret: 'raw_non_url_secret_12953' },
      ];
      for (const { candidate, secret } of secretCases) {
        const err = await db.connect({ database_url: candidate }).then(() => null, (e: unknown) => e);
        expect(err).toBeInstanceOf(GBrainError);
        const gErr = err as GBrainError;
        expect(gErr.reason).toBe('database_url_mismatch');
        expect(gErr.message).not.toContain(secret);
        expect(gErr.cause_description).not.toContain(secret);
        expect(gErr.message).not.toContain(secretA);
        for (const transport of ['cli', 'stdio', 'http'] as const) {
          const serialized = JSON.stringify(toAgentError(gErr, { transport, render: { transport, isCallable: () => false, preapproved: () => false } }));
          expect(serialized).not.toContain(secret);
          expect(serialized).not.toContain(secretA);
        }
      }

      // Passing poolSize opens an isolated pool to the second endpoint instead of colliding with the singleton.
      const isolated = new PostgresEngine();
      settle(isolated.connect({ database_url: urlB, poolSize: 1 }));
      await secondEndpoint.waitForDial(1);
      expect(secondEndpoint.dials()).toBe(1);
      expect(db.getConnection()).toBe(livePool);
      secondEndpoint.refuse();
      await isolated.disconnect().catch(() => undefined);
    } finally {
      console.warn = origWarn;
      secondEndpoint.refuse();
      secondEndpoint.close();
    }
  });
});

describe('db.disconnect()', () => {
  test('detaches the singleton before awaiting end(), so a concurrent connect builds a fresh pool', async () => {
    settle(db.connect({ database_url: url }));
    const closing = db.getConnection();
    let endStarted!: () => void;
    const started = new Promise<void>(resolve => { endStarted = resolve; });
    let finishEnd!: () => void;
    Object.assign(closing, { end: () => { endStarted(); return new Promise<void>(resolve => { finishEnd = resolve; }); } });

    const disconnecting = db.disconnect();
    try {
      await started;
      const reconnect = settle(db.connect({ database_url: url }));

      expect(db.getConnection()).not.toBe(closing);
      expect(await within(reconnect, 50)).toBe('pending');
    } finally {
      finishEnd();
      await disconnecting;
    }
  });
});

describe('instance-pool reconnect()', () => {
  test('a reconnect during a running rebuild returns at once, and the next one after it settles rebuilds again', async () => {
    const engine = new PostgresEngine();
    const livePool = { end: async () => {} };
    Object.assign(engine as unknown as Record<string, unknown>, {
      _savedConfig: { database_url: url, poolSize: 1 },
      _connectionStyle: 'instance',
      _sql: livePool,
    });

    const first = settle(engine.reconnect());
    expect(await within(engine.reconnect())).toBe('resolved');
    expect(await dialedAfterSettling()).toBe(1);

    endpoint.refuse();
    expect(await first).toBeInstanceOf(Error);
    endpoint.hold();

    settle(engine.reconnect());
    expect(await dialedAfterSettling()).toBe(2);
  });
});
