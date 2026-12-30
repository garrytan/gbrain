/**
 * Supavisor transaction-mode pooler exhaustion ("(EMAXCONN) max client connections reached")
 * must be classified as pool_exhausted (not config_error), retried with bounded jittered
 * backoff in connectWithRetry, and failed connect pools must be closed immediately so leaked
 * sockets do not compound exhaustion.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { toAgentError } from '../src/core/agent-output.ts';
import { ofDatabase } from '../src/core/call-reach.ts';
import * as db from '../src/core/db.ts';
import { connectWithRetry, isRetryableDbConnectError } from '../src/core/db.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { opError } from '../src/core/ops/contract.ts';
import { markOneShotCommand } from '../src/core/persistence/claim-phase.ts';
import { connectionCapFailure, transientDatabaseFailure } from '../src/core/persistence/transient-retry.ts';
import { classifyPgAccessError } from '../src/core/pg-access-classify.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isRetryableConnError } from '../src/core/retry-matcher.ts';
import { GBrainError } from '../src/core/types.ts';
import { withEnv } from './helpers/with-env.ts';

const SUPAVISOR_EMAXCONN = '(EMAXCONN) max client connections reached, limit: 200';
const pgFailure = (code: string, message: string) => Object.assign(new Error(message), { code });

function pgMsg(type: string, payload: Buffer): Buffer {
  const buf = Buffer.alloc(1 + 4 + payload.length);
  buf[0] = type.charCodeAt(0);
  buf.writeInt32BE(4 + payload.length, 1);
  payload.copy(buf, 5);
  return buf;
}

function authOkAndReady(): Buffer {
  const authOk = Buffer.alloc(4);
  authOk.writeInt32BE(0, 0);
  return Buffer.concat([pgMsg('R', authOk), pgMsg('Z', Buffer.from('I'))]);
}

function errorResponse(code: string, message: string, severity = 'FATAL'): Buffer {
  const field = (tag: string, value: string) => Buffer.concat([Buffer.from(tag), Buffer.from(value), Buffer.from([0])]);
  return pgMsg('E', Buffer.concat([
    field('S', severity),
    field('V', severity),
    field('C', code),
    field('M', message),
    Buffer.from([0]),
  ]));
}

describe('pooler client cap: transaction-mode EMAXCONN matching and classification', () => {
  test('retry matcher treats Supavisor EMAXCONN as a transient connection error', () => {
    expect(isRetryableConnError(pgFailure('XX000', SUPAVISOR_EMAXCONN))).toBe(true);
    expect(isRetryableConnError(new Error('Cannot connect to database: ' + SUPAVISOR_EMAXCONN))).toBe(true);
    expect(isRetryableConnError(new Error('emaxconn: client cap reached'))).toBe(true);
    expect(isRetryableDbConnectError(pgFailure('XX000', SUPAVISOR_EMAXCONN))).toBe(true);
  });

  test('session-mode and Postgres wordings still match, while unrelated tokens and path-quoting errors stay false', () => {
    expect(isRetryableConnError(new Error('(EMAXCONNSESSION) max clients reached in session mode'))).toBe(true);
    expect(isRetryableConnError(pgFailure('53300', 'sorry, too many clients already'))).toBe(true);
    expect(isRetryableConnError(new Error('remaining connection slots are reserved'))).toBe(true);
    expect(isRetryableConnError(new Error('EMAXCONNECTIONS_TABLE is not a pooler error'))).toBe(false);
    expect(isRetryableConnError(new Error('notes/EMAXCONN.md failed to parse'))).toBe(false);
  });

  test('wrapped pool-exhausted GBrainError citing docs/ENGINES.md stays retryable across both matchers', () => {
    const diagnosis = classifyPgAccessError(pgFailure('XX000', SUPAVISOR_EMAXCONN));
    const wrapped = new GBrainError('Cannot connect to database (pool exhausted)', SUPAVISOR_EMAXCONN, diagnosis.remediation);
    expect(isRetryableConnError(wrapped)).toBe(true);
    expect(isRetryableDbConnectError(wrapped)).toBe(true);
  });

  test('classifier marks EMAXCONN as transient pool_exhausted naming both pool env vars', () => {
    const d = classifyPgAccessError(pgFailure('XX000', SUPAVISOR_EMAXCONN));
    expect(d.reason).toBe('pool_exhausted');
    expect(d.transient).toBe(true);
    expect(d.remediation).toContain('GBRAIN_POOL_SIZE');
    expect(d.remediation).toContain('GBRAIN_DIRECT_POOL_SIZE');
  });

  test('toAgentError maps wrapped EMAXCONN connect errors to database_error/unavailable pool_exhausted, never config_error', () => {
    const diagnosis = classifyPgAccessError(pgFailure('XX000', SUPAVISOR_EMAXCONN));
    const wrapped = ofDatabase(new GBrainError('Cannot connect to database (pool exhausted)', SUPAVISOR_EMAXCONN, diagnosis.remediation));
    const render = { transport: 'stdio' as const, surface: 'full' as const, isCallable: () => true, preapproved: () => false };
    const mcpEnv = toAgentError(wrapped, { transport: 'stdio', op: 'query', render });
    expect(mcpEnv.code).toBe('database_error');
    expect(mcpEnv.code).not.toBe('config_error');
    expect(mcpEnv.reason).toBe('pool_exhausted');
    expect(mcpEnv.suggestion).toContain('GBRAIN_POOL_SIZE');
    expect(mcpEnv.suggestion).toContain('GBRAIN_DIRECT_POOL_SIZE');

    const verbEnv = toAgentError(wrapped, { transport: 'stdio', op: 'recall', render: { ...render, surface: 'verbs' as const } });
    expect(verbEnv.code).toBe('unavailable');
    expect(verbEnv.reason).toBe('pool_exhausted');
  });

  test('filesystem ENOENT naming EMAXCONN (with or without slash) is never classified as pool_exhausted, retried, or treated as contention', async () => {
    for (const fsErr of [
      Object.assign(new Error("ENOENT: no such file or directory, open 'notes/EMAXCONN.md'"), { code: 'ENOENT', syscall: 'open', path: 'notes/EMAXCONN.md' }),
      Object.assign(new Error("ENOENT: no such file or directory, open 'EMAXCONN.md'"), { code: 'ENOENT', syscall: 'open', path: 'EMAXCONN.md' }),
      Object.assign(new Error("ENOENT: no such file or directory, open 'EMAXCONN.pem'"), { code: 'ENOENT', syscall: 'open', path: 'EMAXCONN.pem' }),
    ]) {
      expect(isRetryableConnError(fsErr)).toBe(false);
      expect(classifyPgAccessError(fsErr).reason).toBe('unknown');
      expect(connectionCapFailure(fsErr)).toBe(false);

      await withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, async () => {
        const { engine, calls } = scriptedEngine([fsErr, undefined]);
        await expect(connectWithRetry(engine, CFG, { baseDelayMs: 1, log: () => {}, random: () => 0 })).rejects.toBe(fsErr);
        expect(calls.n).toBe(1);
      });
    }
  });

  test('permanent SQL errors quoting EMAXCONN or pool wording are never classified as pool_exhausted, retried, or released as contention', () => {
    for (const sqlErr of [
      pgFailure('22P02', 'invalid input syntax for type integer: "EMAXCONN"'),
      pgFailure('22P02', 'invalid input syntax for type integer: "(EMAXCONN)"'),
      pgFailure('22P02', 'invalid input syntax for type integer: "max client connections reached"'),
      pgFailure('23505', 'duplicate key value violates unique constraint "pages_pkey": Key (slug)=(EMAXCONN) already exists.'),
      new Error('invalid input syntax for type integer: "EMAXCONN"'),
    ]) {
      expect(isRetryableConnError(sqlErr)).toBe(false);
      expect(classifyPgAccessError(sqlErr).reason).toBe('unknown');
      expect(connectionCapFailure(sqlErr)).toBe(false);
      expect(transientDatabaseFailure(sqlErr)).toBe(false);
    }
  });

  test('missing bare sslrootcert=EMAXCONN.pem through real db.connect() fails in 1 attempt and maps to config_error, never pool_exhausted', async () => {
    const missingCertUrl = 'postgresql://gbrain@127.0.0.1:5432/postgres?sslmode=verify-full&sslrootcert=EMAXCONN.pem';
    let attempts = 0;
    const engine = {
      async connect(cfg: { database_url?: string }) {
        attempts++;
        await db.connect(cfg);
      },
    } as unknown as BrainEngine;

    let caught: unknown;
    await withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, async () => {
      try {
        await connectWithRetry(engine, { database_url: missingCertUrl }, { attempts: 3, baseDelayMs: 1, log: () => {}, random: () => 0 });
      } catch (e) {
        caught = e;
      }
    });

    expect(attempts).toBe(1);
    expect(caught).toBeInstanceOf(GBrainError);
    expect((caught as { code?: string }).code).toBe('ENOENT');
    expect(isRetryableConnError(caught)).toBe(false);
    expect(classifyPgAccessError(caught).reason).toBe('unknown');

    const render = { transport: 'stdio' as const, surface: 'full' as const, isCallable: () => true, preapproved: () => false };
    const env = toAgentError(caught, { transport: 'stdio', op: 'query', render });
    expect(env.code).toBe('config_error');
    expect(env.reason).toBeUndefined();
  });
});

function scriptedEngine(script: Array<Error | undefined>) {
  const calls = { n: 0 };
  const engine = {
    async connect() {
      const step = script[calls.n++];
      if (step) throw step;
    },
  } as unknown as BrainEngine;
  return { engine, calls };
}

const CFG = { database_url: 'postgresql://pooler.example.invalid:6543/postgres', poolSize: 2 };

describe('connectWithRetry: bounded jittered backoff on EMAXCONN', () => {
  const retryOn = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, fn);

  test('retries two EMAXCONN refusals and succeeds on the third attempt', () => retryOn(async () => {
    const log: string[] = [];
    const { engine, calls } = scriptedEngine([
      pgFailure('XX000', SUPAVISOR_EMAXCONN),
      pgFailure('XX000', SUPAVISOR_EMAXCONN),
    ]);
    await connectWithRetry(engine, CFG, { baseDelayMs: 4, log: line => log.push(line), random: () => 0 });
    expect(calls.n).toBe(3);
    expect(log).toHaveLength(2);
    expect(log[0]).toContain('EMAXCONN');
  }));

  test('jitter bounds stay within [0.5x, 1.0x] of the exponential step and clamp invalid random values', () => retryOn(async () => {
    const delays = async (random: () => number) => {
      const log: string[] = [];
      const { engine } = scriptedEngine([
        pgFailure('XX000', SUPAVISOR_EMAXCONN),
        pgFailure('XX000', SUPAVISOR_EMAXCONN),
      ]);
      await connectWithRetry(engine, CFG, { baseDelayMs: 20, log: line => log.push(line), random });
      return log.map(line => Number(/retrying in (\d+)ms/.exec(line)?.[1]));
    };
    expect(await delays(() => 0)).toEqual([10, 20]);
    expect(await delays(() => 0.5)).toEqual([15, 30]);
    expect(await delays(() => 0.999)).toEqual([20, 40]);
    expect(await delays(() => -5)).toEqual([10, 20]);
    expect(await delays(() => 5)).toEqual([20, 40]);
    expect(await delays(() => Number.NaN)).toEqual([15, 30]);
  }));

  test('exhausting all attempts rethrows after attempts tries', () => retryOn(async () => {
    const refusal = pgFailure('XX000', SUPAVISOR_EMAXCONN);
    const { engine, calls } = scriptedEngine([refusal, refusal, refusal, refusal]);
    await expect(connectWithRetry(engine, CFG, { baseDelayMs: 1, log: () => {}, random: () => 0 })).rejects.toBe(refusal);
    expect(calls.n).toBe(3);
  }));

  test('Postgres TLS/MD5 security refusals fail fast without retry', () => retryOn(async () => {
    for (const code of ['postgres_tls13_unsupported', 'postgres_md5_auth_refused'] as const) {
      const refusal = opError(code, 'refused', 'fix security setting');
      const { engine, calls } = scriptedEngine([refusal, undefined]);
      await expect(connectWithRetry(engine, CFG, { baseDelayMs: 1, log: () => {}, random: () => 0 })).rejects.toBe(refusal);
      expect(calls.n).toBe(1);
    }
  }));
});

function refusingPooler(): Promise<{ server: Server; port: number; startups: () => number; close: () => Promise<void> }> {
  let startups = 0;
  const sockets = new Set<Socket>();
  const refusal = errorResponse('XX000', SUPAVISOR_EMAXCONN, 'FATAL');
  const server = createServer((socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', () => { startups++; socket.end(refusal); });
    socket.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    server,
    port: (server.address() as AddressInfo).port,
    startups: () => startups,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(r => server.close(() => r()));
    },
  })));
}

/**
 * Accepts Postgres startups cleanly and keeps sockets open until the client terminates them,
 * but rejects the health-check query (server_version_num) with Supavisor EMAXCONN.
 * Used to prove that failed connect() paths immediately close any opened sockets instead of
 * leaving them alive until idle_timeout.
 */
function probeRefusingPooler(): Promise<{
  port: number;
  accepted: () => number;
  openCount: () => number;
  close: () => Promise<void>;
}> {
  let accepted = 0;
  const sockets = new Set<Socket>();
  const probeRefusal = Buffer.concat([
    errorResponse('XX000', SUPAVISOR_EMAXCONN, 'ERROR'),
    pgMsg('Z', Buffer.from('I')),
  ]);
  const server = createServer((socket: Socket) => {
    accepted++;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => {});
    let started = false;
    let buf = Buffer.alloc(0);

    socket.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length > 0) {
        if (!started) {
          if (buf.length < 8) return;
          const len = buf.readInt32BE(0);
          if (buf.length < len) return;
          const code = buf.readInt32BE(4);
          buf = buf.subarray(len);
          if (code === 80877103) {
            socket.write(Buffer.from('N'));
            continue;
          }
          started = true;
          socket.write(authOkAndReady());
          continue;
        }
        if (buf.length < 5) return;
        const msgType = String.fromCharCode(buf[0]!);
        const msgLen = buf.readInt32BE(1);
        if (buf.length < 1 + msgLen) return;
        const payload = buf.subarray(5, 1 + msgLen);
        buf = buf.subarray(1 + msgLen);
        if (msgType === 'Q') {
          const text = payload.toString('utf8');
          if (text.includes('server_version_num')) {
            socket.write(probeRefusal);
          } else {
            socket.write(Buffer.concat([pgMsg('C', Buffer.from('SELECT 0\0')), pgMsg('Z', Buffer.from('I'))]));
          }
        } else if (msgType === 'S') {
          // Extended query sync (e.g. one-shot warm-up SELECT 1)
          socket.write(Buffer.concat([
            pgMsg('1', Buffer.alloc(0)),
            pgMsg('2', Buffer.alloc(0)),
            pgMsg('C', Buffer.from('SELECT 1\0')),
            pgMsg('Z', Buffer.from('I')),
          ]));
        } else if (msgType === 'X') {
          socket.end();
        }
      }
    });
  });

  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve({
    port: (server.address() as AddressInfo).port,
    accepted: () => accepted,
    openCount: () => sockets.size,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>(r => server.close(() => r()));
    },
  })));
}

async function waitUntilZero(fn: () => number, timeoutMs = 1500): Promise<number> {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (fn() === 0) return 0;
    await Bun.sleep(20);
  }
  return fn();
}

describe('real PostgresEngine against a pooler at its client cap', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    markOneShotCommand(false);
    await db.disconnect().catch(() => {});
    while (closers.length) await closers.pop()!().catch(() => {});
  });

  test('module connect retries 3 times, names pool exhaustion and both env vars, and never reports config_error', () =>
    withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, async () => {
      const pooler = await refusingPooler();
      closers.push(pooler.close);
      const engine = new PostgresEngine();
      const config = { database_url: `postgresql://gbrain@127.0.0.1:${pooler.port}/postgres?sslmode=disable` };
      let caught: unknown;
      try {
        await connectWithRetry(engine, config, { baseDelayMs: 1, log: () => {}, random: () => 0 });
      } catch (e) {
        caught = e;
      }
      await engine.disconnect().catch(() => {});

      expect(pooler.startups()).toBe(3);
      const message = String((caught as Error)?.message);
      expect(message).toContain('pool exhausted');
      expect(message).toContain('EMAXCONN');
      expect(message).toContain('GBRAIN_POOL_SIZE');
      expect(message).toContain('GBRAIN_DIRECT_POOL_SIZE');
      expect(message).not.toContain('Check the database URL');

      const envelope = toAgentError(caught, { transport: 'stdio', op: 'query', render: { transport: 'stdio', surface: 'full', isCallable: () => true, preapproved: () => false } });
      expect(envelope.code).toBe('database_error');
      expect(envelope.reason).toBe('pool_exhausted');
    }), 30_000);

  test('failed module connect immediately closes sockets opened by the failed pool (no 20s idle leak)', () =>
    withEnv({ GBRAIN_NO_RETRY_CONNECT: '1' }, async () => {
      const pooler = await probeRefusingPooler();
      closers.push(pooler.close);
      markOneShotCommand(true);
      const url = `postgresql://gbrain@127.0.0.1:${pooler.port}/postgres?sslmode=disable`;

      let caught: unknown;
      try {
        await db.connect({ database_url: url, pool_max: 3 });
      } catch (e) {
        caught = e;
      }

      expect(String((caught as Error)?.message)).toContain('pool exhausted');
      expect(pooler.accepted()).toBeGreaterThanOrEqual(1);
      expect(await waitUntilZero(pooler.openCount)).toBe(0);
    }), 15_000);

  test('failed instance-pool connect (poolSize) immediately closes opened sockets and does not leak across retries', () =>
    withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, async () => {
      const pooler = await probeRefusingPooler();
      closers.push(pooler.close);
      const engine = new PostgresEngine();
      const url = `postgresql://gbrain@127.0.0.1:${pooler.port}/postgres?sslmode=disable`;

      let caught: unknown;
      try {
        await connectWithRetry(engine, { database_url: url, poolSize: 2 }, { baseDelayMs: 1, log: () => {}, random: () => 0 });
      } catch (e) {
        caught = e;
      }

      expect(String((caught as Error)?.message)).toContain('EMAXCONN');
      expect(pooler.accepted()).toBeGreaterThanOrEqual(3);
      // Every failed attempt must have terminated its pool rather than leaving sockets open until idle_timeout.
      expect(await waitUntilZero(pooler.openCount)).toBe(0);
    }), 15_000);

  function startHoldablePgServer(onHealthProbe?: (socket: Socket) => void) {
    const sockets = new Set<Socket>();
    const okSimple = Buffer.concat([pgMsg('C', Buffer.from('SELECT 0\0')), pgMsg('Z', Buffer.from('I'))]);
    const okExtended = Buffer.concat([
      pgMsg('1', Buffer.alloc(0)),
      pgMsg('2', Buffer.alloc(0)),
      pgMsg('C', Buffer.from('SELECT 0\0')),
      pgMsg('Z', Buffer.from('I')),
    ]);
    const server = createServer((socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => {});
      let started = false;
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length > 0) {
          if (!started) {
            if (buf.length < 8) return;
            const len = buf.readInt32BE(0);
            if (buf.length < len) return;
            const code = buf.readInt32BE(4);
            buf = buf.subarray(len);
            if (code === 80877103) { socket.write(Buffer.from('N')); continue; }
            started = true;
            socket.write(authOkAndReady());
            continue;
          }
          if (buf.length < 5) return;
          const msgType = String.fromCharCode(buf[0]!);
          const msgLen = buf.readInt32BE(1);
          if (buf.length < 1 + msgLen) return;
          const payload = buf.subarray(5, 1 + msgLen);
          buf = buf.subarray(1 + msgLen);
          if (msgType === 'Q' && payload.toString('utf8').includes('server_version_num') && onHealthProbe) {
            onHealthProbe(socket);
          } else if (msgType === 'Q') {
            socket.write(okSimple);
          } else if (msgType === 'S') {
            socket.write(okExtended);
          } else if (msgType === 'X') {
            socket.end();
          }
        }
      });
    });
    return new Promise<{ port: number; sockets: Set<Socket>; close: () => Promise<void> }>(resolve =>
      server.listen(0, '127.0.0.1', () => resolve({
        port: (server.address() as AddressInfo).port,
        sockets,
        close: async () => { for (const s of sockets) s.destroy(); await new Promise<void>(r => server.close(() => r())); },
      })));
  }

  test('module connect failure after concurrent disconnect + replacement never tears down the replacement singleton', async () => {
    const gateA = { release: null as (() => void) | null };
    let probeASeen!: () => void;
    const probeAPromise = new Promise<void>(r => { probeASeen = r; });
    const serverA = await startHoldablePgServer((socket) => {
      gateA.release = () => {
        if (!socket.destroyed) socket.write(Buffer.concat([errorResponse('XX000', SUPAVISOR_EMAXCONN, 'ERROR'), pgMsg('Z', Buffer.from('I'))]));
      };
      probeASeen();
    });
    closers.push(serverA.close);
    const serverB = await startHoldablePgServer();
    closers.push(serverB.close);

    // Start connect A and pause while its health probe is in flight.
    const connectA = db.connect({ database_url: `postgresql://gbrain@127.0.0.1:${serverA.port}/postgres?sslmode=disable`, pool_max: 2 }).catch(e => e);
    await probeAPromise;

    // Detach A via disconnect(), wait until the singleton slot is cleared, then connect replacement B.
    const discA = db.disconnect();
    const waitClearDeadline = performance.now() + 2000;
    while (performance.now() < waitClearDeadline) {
      try { db.getConnection(); } catch { break; }
      await new Promise(r => setImmediate(r));
    }
    await db.connect({ database_url: `postgresql://gbrain@127.0.0.1:${serverB.port}/postgres?sslmode=disable`, pool_max: 2 });
    const liveB = db.getConnection();

    // Fail A's probe now that B is published.
    gateA.release?.();
    await Promise.all([connectA, discA]);

    // Replacement singleton B must remain published and healthy.
    expect(db.getConnection()).toBe(liveB);
    expect(serverB.sockets.size).toBeGreaterThanOrEqual(1);
    await liveB.unsafe('SELECT 1');
  }, 15_000);

  test('disconnect during an in-flight instance connect closes the pending pool and blocks late publication', async () => {
    const gate = { release: null as (() => void) | null };
    let probeSeen!: () => void;
    const probeReady = new Promise<void>(r => { probeSeen = r; });
    const server = await startHoldablePgServer((socket) => {
      gate.release = () => {
        if (!socket.destroyed) socket.write(Buffer.concat([pgMsg('C', Buffer.from('SELECT 0\0')), pgMsg('Z', Buffer.from('I'))]));
      };
      probeSeen();
    });
    closers.push(server.close);

    const engine = new PostgresEngine();
    const pendingConnect = engine.connect({
      database_url: `postgresql://gbrain@127.0.0.1:${server.port}/postgres?sslmode=disable`,
      poolSize: 2,
    }).then(() => null, e => e);

    await probeReady;
    const disc = engine.disconnect();
    // Wait until disconnectInternal clears _sql (no fixed sleep), then release the probe cleanly.
    const waitDetachDeadline = performance.now() + 2000;
    while (performance.now() < waitDetachDeadline && (engine as unknown as { _sql: unknown })._sql !== null) {
      await new Promise(r => setImmediate(r));
    }
    gate.release?.();
    const [err] = await Promise.all([pendingConnect, disc]);

    expect(err).not.toBeNull();
    expect(await waitUntilZero(() => server.sockets.size)).toBe(0);
  }, 15_000);

  test('SQLSTATE 53300 role-limit refusal through real db.connect() preserves SQLSTATE 53300 and pool_exhausted envelope', async () => {
    const sockets = new Set<Socket>();
    const refusal = errorResponse('53300', 'too many connections for role "app"', 'FATAL');
    const server = createServer((socket: Socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.once('data', () => socket.end(refusal));
      socket.on('error', () => {});
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
    closers.push(async () => { for (const s of sockets) s.destroy(); await new Promise<void>(r => server.close(() => r())); });

    const port = (server.address() as AddressInfo).port;
    let caught: unknown;
    try {
      await db.connect({ database_url: `postgresql://gbrain@127.0.0.1:${port}/postgres?sslmode=disable` });
    } catch (e) {
      caught = e;
    }

    expect((caught as { code?: string })?.code).toBe('53300');
    const reclassified = classifyPgAccessError(caught);
    expect(reclassified.reason).toBe('pool_exhausted');
    expect(reclassified.sqlstate).toBe('53300');

    const render = { transport: 'stdio' as const, surface: 'full' as const, isCallable: () => true, preapproved: () => false };
    const env = toAgentError(caught, { transport: 'stdio', op: 'query', render });
    expect(env.code).toBe('database_error');
    expect(env.reason).toBe('pool_exhausted');
  }, 15_000);

  test('disconnect during an in-flight instance reconnect retires the prior pool instead of restoring it', async () => {
    let probes = 0;
    const gate = { release: null as (() => void) | null };
    let secondProbeSeen!: () => void;
    const secondProbeReady = new Promise<void>(r => { secondProbeSeen = r; });
    const server = await startHoldablePgServer((socket) => {
      probes++;
      if (probes === 1) {
        socket.write(Buffer.concat([pgMsg('C', Buffer.from('SELECT 0\0')), pgMsg('Z', Buffer.from('I'))]));
        return;
      }
      gate.release = () => {
        if (!socket.destroyed) socket.write(Buffer.concat([pgMsg('C', Buffer.from('SELECT 0\0')), pgMsg('Z', Buffer.from('I'))]));
      };
      secondProbeSeen();
    });
    closers.push(server.close);

    const engine = new PostgresEngine();
    await engine.connect({
      database_url: `postgresql://gbrain@127.0.0.1:${server.port}/postgres?sslmode=disable`,
      poolSize: 2,
    });

    const reconn = engine.reconnect().then(() => null, e => e);
    await secondProbeReady;
    const disc = engine.disconnect();
    const waitDetachDeadline = performance.now() + 2000;
    while (performance.now() < waitDetachDeadline && (engine as unknown as { _sql: unknown })._sql !== null) {
      await new Promise(r => setImmediate(r));
    }
    gate.release?.();
    const [err] = await Promise.all([reconn, disc]);

    expect(err).not.toBeNull();
    expect((engine as unknown as { _sql: unknown })._sql).toBeNull();
    expect(await waitUntilZero(() => server.sockets.size)).toBe(0);
  }, 15_000);

  test('stale reconnect probe failing after disconnect + healthy replacement connect does not close the replacement pool', async () => {
    let probes = 0;
    const gate = { rejectStale: null as (() => void) | null };
    let staleProbeSeen!: () => void;
    const staleProbeReady = new Promise<void>(r => { staleProbeSeen = r; });
    const okRow = Buffer.concat([pgMsg('C', Buffer.from('SELECT 1\0')), pgMsg('Z', Buffer.from('I'))]);
    const server = await startHoldablePgServer((socket) => {
      probes++;
      if (probes === 2) {
        gate.rejectStale = () => {
          if (!socket.destroyed) socket.end(errorResponse('57P01', 'stale reconnect probe failed', 'FATAL'));
        };
        staleProbeSeen();
        return;
      }
      socket.write(okRow);
    });
    closers.push(server.close);

    const cfg = {
      database_url: `postgresql://gbrain@127.0.0.1:${server.port}/postgres?sslmode=disable`,
      poolSize: 2,
    };
    const engine = new PostgresEngine();
    await engine.connect(cfg);

    const staleReconn = engine.reconnect().then(() => null, e => e);
    await staleProbeReady;
    const disc = engine.disconnect();
    const waitDetachDeadline = performance.now() + 2000;
    while (performance.now() < waitDetachDeadline && (engine as unknown as { _sql: unknown })._sql !== null) {
      await new Promise(r => setImmediate(r));
    }
    await engine.connect(cfg);
    // Replacement pool B answers SELECT 1 before stale probe settles.
    await engine.sql`SELECT 1`;

    gate.rejectStale?.();
    const [reconnErr] = await Promise.all([staleReconn, disc]);
    expect(reconnErr).not.toBeNull();

    // Replacement pool B must still be open and healthy after stale reconnect settles.
    await engine.sql`SELECT 1`;
    await engine.disconnect();
    expect(await waitUntilZero(() => server.sockets.size)).toBe(0);
  }, 15_000);
});
