import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { atCallerDeadline, persistenceConfigForBrain, readPersistenceCliRegistration, maybeDelegateLocalOperation, residentPersistenceConfig } from '../src/core/persistence/local-client.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { PersistenceIpcTransportError, persistenceSocketPathForConfig, requestPersistenceCapabilities, requestPersistenceOperation, startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { resolveSourceId } from '../src/core/source-resolver.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';
import { captureHookSessionCwd } from '../src/core/session-cwd.ts';
import { stubSourceMembers } from './helpers/source-members-stub.ts';

const BRAIN = '10000000-0000-4000-8000-000000000001';
const dirs: string[] = [];
function temp() { const dir = mkdtempSync(join(tmpdir(), 'gb-local-write-')); dirs.push(dir); return dir; }
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

describe('engine-free local persistence routing', () => {
  test('mounted brains select their own database, including aliases', () => {
    const host = { engine: 'pglite' as const, database_path: '/host/db' };
    const mounts = [{ id: 'example-brain', alias: 'example', engine: 'pglite' as const, path: '/mount', database_path: '/mount/db' }];
    expect(persistenceConfigForBrain(host, 'host', mounts)).toBe(host);
    expect(persistenceConfigForBrain(host, 'example', mounts)?.database_path).toBe('/mount/db');
    expect(persistenceConfigForBrain(host, 'example', [...mounts, { ...mounts[0], id: 'example', alias: undefined, database_path: '/other/db' }])?.database_path).toBe('/other/db');
    expect(() => persistenceConfigForBrain(host, 'absent', mounts)).toThrow('not an enabled mount');
    expect(() => persistenceConfigForBrain(host, 'example-brain', [{ ...mounts[0], enabled: false }])).toThrow('not an enabled mount');
  });

  test('a resident owner takes the datastore of the brain its engine opened (#5237)', async () => {
    const dir = temp(), project = join(dir, 'project'), mounts = join(dir, 'mounts.json');
    mkdirSync(project);
    writeFileSync(join(project, '.gbrain-mount'), 'example-brain\n'); chmodSync(join(project, '.gbrain-mount'), 0o644);
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'example-brain', engine: 'pglite', path: join(dir, 'clone'), database_path: '/mount/db' }] }), { mode: 0o600 });
    const host = { engine: 'postgres' as const, database_url: 'postgresql://example.invalid/host', embedding_model: 'example-model' };
    await withEnv({ GBRAIN_MOUNTS_PATH: mounts, GBRAIN_BRAIN_ID: undefined }, () => {
      expect(residentPersistenceConfig(host, dir)).toBe(host);
      expect(residentPersistenceConfig(host, project)).toEqual({ ...host, engine: 'pglite', database_path: '/mount/db', database_url: undefined, mounted: true });
    });
  });

  test('#8426: a serve the hook launcher started binds the socket of the mount its session directory names', async () => {
    const dir = temp(), project = join(dir, 'project'), mounts = join(dir, 'mounts.json');
    mkdirSync(project);
    writeFileSync(join(project, '.gbrain-mount'), 'example-brain\n'); chmodSync(join(project, '.gbrain-mount'), 0o644);
    writeFileSync(mounts, JSON.stringify({ version: 1, mounts: [{ id: 'example-brain', engine: 'pglite', path: join(dir, 'clone'), database_path: '/mount/db' }] }), { mode: 0o600 });
    const host = { engine: 'postgres' as const, database_url: 'postgresql://example.invalid/host' };
    await withEnv({ GBRAIN_MOUNTS_PATH: mounts, GBRAIN_BRAIN_ID: undefined, GBRAIN_HOOK_CWD: project }, () => {
      captureHookSessionCwd();
      try {
        expect(residentPersistenceConfig(host)).toEqual({ ...host, engine: 'pglite', database_path: '/mount/db', database_url: undefined, mounted: true });
      } finally {
        captureHookSessionCwd();
      }
    });
  });

  test('missing registration never allocates a replacement principal', async () => {
    const dir = temp();
    await withEnv({ GBRAIN_HOME: dir }, () => {
      expect(() => readPersistenceCliRegistration(BRAIN)).toThrow('no readable durable writer registration');
      expect(() => readFileSync(join(dir, '.gbrain', 'persistence', `${BRAIN}.cli.json`))).toThrow();
      expect(() => readPersistenceCliRegistration('../other')).toThrow('Missing durable brain identity');
    });
  });

  test('reads only the exact brain CLI credential and refuses a stdio registration', async () => {
    const dir = temp();
    const folder = join(dir, '.gbrain', 'persistence');
    mkdirSync(folder, { recursive: true });
    const registration = { id: BRAIN, credential: 'a'.repeat(64), lane: 'cli' as const };
    const path = join(folder, `${BRAIN}.cli.json`);
    writeFileSync(path, JSON.stringify(registration), { mode: 0o600 });
    await withEnv({ GBRAIN_HOME: dir }, () => {
      expect(readPersistenceCliRegistration(BRAIN)).toEqual(registration);
      writeFileSync(path, JSON.stringify({ ...registration, lane: 'stdio' }));
      expect(() => readPersistenceCliRegistration(BRAIN)).toThrow('invalid');
    });
  });

  test('local and delegated paths retain a client ID before any engine opens', async () => {
    const params: Record<string, unknown> = { slug: 'test/page', content: 'body' };
    const dir = temp();
    const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
    const first = await maybeDelegateLocalOperation('put_page', params, config, { brain: 'host', cwd: dir });
    expect(first).toEqual({ handled: false });
    const originalId = params.request_id;
    expect(originalId).toMatch(/^[a-f0-9-]{36}$/);
    await maybeDelegateLocalOperation('put_page', params, config, { brain: 'host', cwd: dir });
    expect(params.request_id).toBe(originalId);
  });

  test('another CLI holding the datastore hands off through the lock; only a serve holder is a resident owner', async () => {
    const dir = temp();
    const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
    const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
    const holder = (subcommand: string) => writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand }));
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host' }, async () => {
        holder('call');
        expect(await maybeDelegateLocalOperation('forget', { id: '1' }, config, { brain: 'host', cwd: dir })).toEqual({ handled: false });
        holder('serve');
        await expect(maybeDelegateLocalOperation('forget', { id: '1' }, config, { brain: 'host', cwd: dir, startupWaitMs: 0 })).rejects.toBeInstanceOf(PersistenceIpcTransportError);
        await expect(maybeDelegateLocalOperation('get_stats', {}, config, { brain: 'host', cwd: dir, startupWaitMs: 0 })).rejects.toBeInstanceOf(PersistenceIpcTransportError);
        writeFileSync(lock.lockPath!, 'not-json\n');
        expect(await maybeDelegateLocalOperation('get_stats', {}, config, { brain: 'host', cwd: dir, startupWaitMs: 0 })).toEqual({ handled: false });
      });
    } finally { await releaseLock(lock); }
  });

  test('a read whose deadline passes before its connection opens has timed out; it did not find the owner gone', async () => {
    const path = join(temp(), 'owner.sock');
    // A connection that never opens: what a loaded machine shows a read with a very short --timeout.
    const connect = spyOn(net, 'createConnection').mockImplementation((() => new net.Socket()) as typeof net.createConnection);
    try {
      const read = { version: 1 as const, kind: 'operation' as const, brain_id: BRAIN, operation: 'search' as const, params: { query: 'alpha' },
        registration: { id: '30000000-0000-4000-8000-000000000001', credential: 'a'.repeat(64), lane: 'cli' as const }, routing: { source: null, cwd: tmpdir() } };
      for (const ask of [() => requestPersistenceCapabilities(path, 1), () => requestPersistenceOperation(path, read, 1)]) {
        const error = atCallerDeadline(await ask().catch((failed: unknown) => failed), 'search', 1);
        expect(error).toMatchObject({ sent: false, readDeadlineMs: 1 });
      }
    } finally { connect.mockRestore(); }
  });

  test('a serve that holds the datastore but has not bound its socket yet is an owner starting: the call waits for the socket instead of failing owner_unavailable (#6531)', async () => {
    const dir = temp();
    const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
    const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
    writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand: 'serve' }));
    const owner: { binding: Awaited<ReturnType<typeof startPersistenceIpcServer>> } = { binding: null };
    try {
      await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host' }, async () => {
        const socketPath = persistenceSocketPathForConfig(config)!;
        const bind = new Promise<void>(resolve => setTimeout(async () => {
          owner.binding = await startPersistenceIpcServer(socketPath, { brainId: BRAIN, dispatch: async () => ({ ok: true }) });
          resolve();
        }, 400));
        // The socket appears 400 ms into the wait: the probe reaches the owner, so the next refusal is the missing CLI registration, not the transport.
        const started = Date.now();
        await expect(maybeDelegateLocalOperation('forget', { id: '1' }, config, { brain: 'host', cwd: dir })).rejects.toMatchObject({ code: 'permission_denied' });
        expect(Date.now() - started).toBeGreaterThanOrEqual(350);
        await bind;
        // Without the wait the same call fails on the transport at once.
        owner.binding!.close(); owner.binding = null;
        await expect(maybeDelegateLocalOperation('forget', { id: '1' }, config, { brain: 'host', cwd: dir, startupWaitMs: 0 })).rejects.toBeInstanceOf(PersistenceIpcTransportError);
      });
    } finally { owner.binding?.close(); await releaseLock(lock); }
  });

  test('owner source environment and dotfiles cannot redirect a client with no local signal', async () => {
    const dir = temp();
    writeFileSync(join(dir, '.gbrain-source'), 'owner-source');
    const engine = {
      // The ids the test selects exist; one source's local_path holds the client's cwd.
      ...stubSourceMembers([
        { id: 'owner-source' },
        { id: 'client-selected' },
        { id: 'client-path-source', local_path: dir },
      ]),
      getConfig: async () => null,
    } as unknown as BrainEngine;
    await withEnv({ GBRAIN_SOURCE: 'owner-source' }, async () => {
      expect(await resolveSourceId(engine, null, dir, { skipLocalSignals: true })).toBe('client-path-source');
      expect(await resolveSourceId(engine, 'client-selected', dir, { skipLocalSignals: true })).toBe('client-selected');
      expect(await resolveSourceId(engine, null, dir)).toBe('owner-source');
    });
  });
});
