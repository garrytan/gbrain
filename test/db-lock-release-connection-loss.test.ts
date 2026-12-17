/**
 * A lock holder that finished its work deletes its lease row. When that one statement lost its database connection the
 * row stayed, held by a live process that had nothing left to do, until the TTL: every dream cycle for the next five
 * minutes was skipped as `cycle_already_running`. The release is now tried again while the connection is away.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tryAcquireDbLock } from '../src/core/db-lock.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const driver = (code: string) => Object.assign(new Error(`write ${code} 192.0.2.1:5432`), { code, errno: code, address: '192.0.2.1', port: 5432 });

for (const kind of testBackends()) describe(`releasing a lock across a lost connection [${kind}]`, () => {
  let engine: BrainEngine;
  let scratch: string;
  let close: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    scratch = mkdtempSync(join(tmpdir(), 'gbrain-lock-release-loss-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({ database_path: join(scratch, 'brain') }); await engine.initSchema();
    }
  }, 120_000);
  afterAll(async () => {
    await engine?.disconnect();
    if (close) await close();
    if (scratch) rmSync(scratch, { recursive: true, force: true });
  });

  /** An engine whose lock release fails with `errors`, one per call; `commit` runs the DELETE before the failure. */
  function flaky(errors: Error[], commit = false) {
    let calls = 0;
    const proxy = new Proxy(engine, {
      get(target, prop) {
        if (prop === 'releaseCycleLock') return async (...args: Parameters<BrainEngine['releaseCycleLock']>) => {
          const error = errors[calls++];
          if (!error) return target.releaseCycleLock(...args);
          if (commit) await target.releaseCycleLock(...args);
          throw error;
        };
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as BrainEngine;
    return { proxy, calls: () => calls };
  }
  const held = async (id: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM gbrain_cycle_locks WHERE id=$1', [id]))[0]!.n;

  const cases: Array<[string, Error[], boolean]> = [
    ['one dropped connection', [driver('CONNECTION_CLOSED')], false],
    ['a backend terminated by the server', [Object.assign(new Error('terminating connection due to administrator command'), { code: '57P01' })], false],
    ['a restart: dropped, then refused, then the name not resolving', [driver('CONNECTION_CLOSED'), driver('ECONNREFUSED'), Object.assign(new Error('getaddrinfo EAI_AGAIN db.example.invalid'), { code: 'EAI_AGAIN', syscall: 'getaddrinfo' })], false],
    ['a committed DELETE whose reply was lost', [driver('ECONNRESET')], true],
  ];
  for (const [name, errors, commit] of cases) test(`${name}: the lock is free afterwards`, () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const id = `release-loss:${name}`;
    const f = flaky(errors, commit);
    const handle = (await tryAcquireDbLock(f.proxy, id, 5))!;
    expect(await held(id)).toBe(1);
    await handle.release();
    expect(f.calls()).toBe(errors.length + 1);
    expect(await held(id)).toBe(0);
    const next = await tryAcquireDbLock(engine, id, 5);
    expect(next).not.toBeNull();
    await next!.release();
  }), 60_000);

  const final: Array<[string, Error]> = [
    ['a failure that is not a lost connection', Object.assign(new Error('permission denied for table gbrain_cycle_locks'), { code: '42501' })],
    ['a pool this process has closed', driver('CONNECTION_ENDED')],
  ];
  for (const [name, error] of final) test(`${name} is reported at once`, () => withEnv({ GBRAIN_HOME: scratch }, async () => {
    const id = `release-final:${name}`;
    const f = flaky([error, error, error]);
    const handle = (await tryAcquireDbLock(f.proxy, id, 5))!;
    await expect(handle.release()).rejects.toBe(error);
    expect(f.calls()).toBe(1);
    await engine.executeRaw('DELETE FROM gbrain_cycle_locks WHERE id=$1', [id]);
  }), 60_000);
});
