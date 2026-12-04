/**
 * A pooler at its client cap refuses new clients with its own wording. Supavisor's transaction mode says
 * "(EMAXCONN) max client connections reached, limit: 200"; session mode and Postgres itself were already recognized
 * (EMAXCONNSESSION, "too many clients already", "remaining connection slots are reserved"). Many resident processes
 * on one host, each holding its own pool, fill that cap. Before this, the transaction-mode refusal matched neither the
 * retry matcher nor the pool_exhausted classifier: the connect was not retried and the error read as a generic
 * "Cannot connect to database" with a check-your-URL fix.
 *
 * Three layers:
 *   1. The retry matcher and the classifier on the pooler's message.
 *   2. connectWithRetry's jittered backoff against a scripted engine.
 *   3. A real PostgresEngine against a TCP endpoint that answers every startup with Supavisor's refusal.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { connectWithRetry } from '../src/core/db.ts';
import { classifyPgAccessError } from '../src/core/pg-access-classify.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { isRetryableConnError } from '../src/core/retry-matcher.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

const SUPAVISOR_EMAXCONN = '(EMAXCONN) max client connections reached, limit: 200';
const pgFailure = (code: string, message: string) => Object.assign(new Error(message), { code });

describe('pooler client cap: transaction-mode EMAXCONN', () => {
  test('the retry matcher takes it as a transient connection error', () => {
    expect(isRetryableConnError(pgFailure('XX000', SUPAVISOR_EMAXCONN))).toBe(true);
    expect(isRetryableConnError(new Error('Cannot connect to database: ' + SUPAVISOR_EMAXCONN))).toBe(true);
  });

  test('the session-mode and Postgres wordings still match, and an unrelated word does not', () => {
    expect(isRetryableConnError(new Error('(EMAXCONNSESSION) max clients reached in session mode'))).toBe(true);
    expect(isRetryableConnError(pgFailure('53300', 'sorry, too many clients already'))).toBe(true);
    expect(isRetryableConnError(new Error('EMAXCONNECTIONS_TABLE is not a pooler error'))).toBe(false);
  });

  test('the classifier names it pool_exhausted, transient, with a fix that names both pool variables', () => {
    const d = classifyPgAccessError(pgFailure('XX000', SUPAVISOR_EMAXCONN));
    expect(d.reason).toBe('pool_exhausted');
    expect(d.transient).toBe(true);
    expect(d.remediation).toContain('GBRAIN_POOL_SIZE');
    expect(d.remediation).toContain('GBRAIN_DIRECT_POOL_SIZE');
  });
});

/** An engine whose connect() replays `script` (an Error throws, undefined succeeds), then succeeds. */
function scriptedEngine(script: Array<Error | undefined>) {
  const calls = { n: 0 };
  const engine = { async connect() { const step = script[calls.n++]; if (step) throw step; } } as unknown as BrainEngine;
  return { engine, calls };
}
const CFG = { database_url: 'postgresql://pooler.example.invalid:6543/postgres', poolSize: 2 };

describe('connectWithRetry: a pooler refusal is retried with jittered backoff', () => {
  const retryOn = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, fn);

  test('two refusals, then the connect succeeds on the third attempt', () => retryOn(async () => {
    const log: string[] = [];
    const { engine, calls } = scriptedEngine([pgFailure('XX000', SUPAVISOR_EMAXCONN), pgFailure('XX000', SUPAVISOR_EMAXCONN)]);
    await connectWithRetry(engine, CFG, { baseDelayMs: 4, log: line => log.push(line), random: () => 0 });
    expect(calls.n).toBe(3);
    expect(log).toHaveLength(2);
    expect(log[0]).toContain('EMAXCONN');
  }));

  test('each delay lands between half and all of the exponential step, chosen by the jitter source', () => retryOn(async () => {
    const delays = async (random: () => number) => {
      const log: string[] = [];
      const { engine } = scriptedEngine([pgFailure('XX000', SUPAVISOR_EMAXCONN), pgFailure('XX000', SUPAVISOR_EMAXCONN)]);
      await connectWithRetry(engine, CFG, { baseDelayMs: 20, log: line => log.push(line), random });
      return log.map(line => Number(/retrying in (\d+)ms/.exec(line)?.[1]));
    };
    expect(await delays(() => 0)).toEqual([10, 20]);
    expect(await delays(() => 0.5)).toEqual([15, 30]);
    expect(await delays(() => 0.999)).toEqual([20, 40]);
  }));

  test('a refusal that outlasts every attempt is thrown, after attempts tries', () => retryOn(async () => {
    const refusal = pgFailure('XX000', SUPAVISOR_EMAXCONN);
    const { engine, calls } = scriptedEngine([refusal, refusal, refusal, refusal]);
    await expect(connectWithRetry(engine, CFG, { baseDelayMs: 1, log: () => {}, random: () => 0 })).rejects.toBe(refusal);
    expect(calls.n).toBe(3);
  }));
});

/** Answers every Postgres startup with Supavisor's EMAXCONN ErrorResponse, then closes; counts the startups. */
function refusingPooler(): Promise<{ server: Server; port: number; startups: () => number }> {
  let startups = 0;
  const field = (tag: string, value: string) => Buffer.concat([Buffer.from(tag), Buffer.from(value), Buffer.from([0])]);
  const body = Buffer.concat([field('S', 'FATAL'), field('V', 'FATAL'), field('C', 'XX000'), field('M', SUPAVISOR_EMAXCONN), Buffer.from([0])]);
  const head = Buffer.alloc(5);
  head.write('E', 0);
  head.writeInt32BE(body.length + 4, 1);
  const refusal = Buffer.concat([head, body]);
  const server = createServer((socket: Socket) => {
    socket.once('data', () => { startups++; socket.end(refusal); });
    socket.on('error', () => {});
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () =>
    resolve({ server, port: (server.address() as AddressInfo).port, startups: () => startups })));
}

describe('a real engine against a pooler at its client cap', () => {
  let open: Server | undefined;
  afterEach(() => { open?.close(); open = undefined; });

  test('the connect is retried, then fails naming the cause and the pool variables', () => withEnv({ GBRAIN_NO_RETRY_CONNECT: undefined }, async () => {
    const pooler = await refusingPooler();
    open = pooler.server;
    const engine = new PostgresEngine();
    // No poolSize: the module pool, the path gbrain serve and one-shot commands connect through.
    const config = { database_url: `postgresql://gbrain:unused@127.0.0.1:${pooler.port}/postgres?sslmode=disable` };
    let caught: unknown;
    try { await connectWithRetry(engine, config, { baseDelayMs: 1, log: () => {}, random: () => 0 }); } catch (e) { caught = e; }
    await engine.disconnect().catch(() => {});
    expect(pooler.startups()).toBe(3);
    const message = String((caught as Error)?.message);
    expect(message).toContain('pool exhausted');
    expect(message).toContain('EMAXCONN');
    expect(message).toContain('GBRAIN_POOL_SIZE');
    expect(message).toContain('GBRAIN_DIRECT_POOL_SIZE');
    expect(message).not.toContain('Check the database URL');
  }), 30_000);
});
