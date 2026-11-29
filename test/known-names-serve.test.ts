/**
 * gskills G8: `gbrain known-names` while a serve holds the PGLite brain is answered by that serve over the persistence
 * socket, never by opening the brain beside it (local-client.ts maybeDelegateLocalOperation, known-names-cli.ts).
 *
 * 1. Protects: no pglite_busy for the laptop case, whatever model or embedding settings the shell carries; the serve and
 *    the shell must agree on GBRAIN_SCHEMA_PACK; a config error or a member read (--as) never falls back to a cold open.
 * 2. Fails when: known_names keeps the generic read_env fallback, a schema-pack mismatch is answered, or the CLI drops
 *    an explicit --source / keeps an ambient binding.
 * 3. Real seams: the persistence IPC server and client over a real Unix socket, the PGLite lock file.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeDelegateLocalOperation, residentOwnerHolds } from '../src/core/persistence/local-client.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { persistenceSocketPathForConfig, startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { ambientFreeThinClientScope, memberReadBesideServe, takeExplicitSource } from '../src/cli/known-names-cli.ts';
import { operationsByName } from '../src/core/operations.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '10000000-0000-4000-8000-000000000943';
const dirs: string[] = [];
const temp = () => { const dir = mkdtempSync(join(tmpdir(), 'gb-known-names-')); dirs.push(dir); return dir; };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { force: true, recursive: true }); });

async function withServe(serveEnv: Record<string, string | undefined>, fn: (ctx: { dir: string; config: { engine: 'pglite'; database_path: string }; requests: Array<Record<string, unknown>> }) => Promise<void>) {
  const dir = temp();
  const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
  mkdirSync(join(dir, '.gbrain', 'persistence'), { recursive: true });
  writeFileSync(join(dir, '.gbrain', 'persistence', `${BRAIN}.cli.json`), JSON.stringify({ id: BRAIN, credential: 'a'.repeat(64), lane: 'cli' }), { mode: 0o600 });
  const lock = await acquireLock(config.database_path, { timeoutMs: 1000 });
  writeFileSync(lock.lockPath!, JSON.stringify({ ...JSON.parse(readFileSync(lock.lockPath!, 'utf8')), subcommand: 'serve' }));
  const requests: Array<Record<string, unknown>> = [];
  let binding: Awaited<ReturnType<typeof startPersistenceIpcServer>> = null;
  try {
    await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', ...serveEnv }, async () => {
      binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, { brainId: BRAIN,
        dispatch: async (request: unknown) => { requests.push(request as Record<string, unknown>); return { schema: 'gbrain.known_names.v1', complete: true }; } } as never);
    });
    await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host' }, () => fn({ dir, config, requests }));
  } finally { (binding as { close(): void } | null)?.close(); await releaseLock(lock); }
}

describe('known_names through a live serve', () => {
  test('a shell with other model settings is still answered by the serve; another read falls back as before', async () => {
    await withServe({ GBRAIN_MODEL: 'model-a' }, async ({ dir, config, requests }) => {
      await withEnv({ GBRAIN_MODEL: 'model-b' }, async () => {
        const r = await maybeDelegateLocalOperation('known_names', {}, config, { brain: 'host', cwd: dir });
        expect(r.handled).toBe(true);
        expect(requests.map(q => q.operation)).toEqual(['known_names']);
        expect(await maybeDelegateLocalOperation('search', { query: 'x' }, config, { brain: 'host', cwd: dir })).toEqual({ handled: false });
      });
    });
  });

  test('a different GBRAIN_SCHEMA_PACK refuses known_names_schema_mismatch without asking the serve', async () => {
    await withServe({ GBRAIN_SCHEMA_PACK: 'pack-a' }, async ({ dir, config, requests }) => {
      await withEnv({ GBRAIN_SCHEMA_PACK: undefined }, async () => {
        await expect(maybeDelegateLocalOperation('known_names', {}, config, { brain: 'host', cwd: dir })).rejects.toMatchObject({ code: 'known_names_schema_mismatch' });
      });
      await withEnv({ GBRAIN_SCHEMA_PACK: 'pack-a' }, async () => {
        expect((await maybeDelegateLocalOperation('known_names', {}, config, { brain: 'host', cwd: dir })).handled).toBe(true);
      });
      expect(requests.length).toBe(1);
    });
  });

  test('a brain that cannot be resolved is an error, never a cold open', async () => {
    const dir = temp();
    await withEnv({ GBRAIN_HOME: dir, GBRAIN_MOUNTS_PATH: join(dir, 'none.json') }, async () => {
      await expect(maybeDelegateLocalOperation('known_names', {}, { engine: 'pglite', database_path: join(dir, 'db') }, { brain: 'absent-example', cwd: dir })).rejects.toThrow();
      expect(await maybeDelegateLocalOperation('search', { query: 'x' }, { engine: 'pglite', database_path: join(dir, 'db') }, { brain: 'absent-example', cwd: dir })).toEqual({ handled: false });
    });
  });

  test('a member read (--as) beside a serve refuses known_names_owner_busy; without a holder it proceeds', async () => {
    await withServe({}, async ({ config }) => {
      expect(residentOwnerHolds(config)).toBe(true);
      expect((await memberReadBesideServe('known_names', 'alice-example', config))?.message).toContain('--as');
      expect(await memberReadBesideServe('known_names', undefined, config)).toBeNull();
      expect(await memberReadBesideServe('search', 'alice-example', config)).toBeNull();
    });
    const dir = temp();
    expect(await memberReadBesideServe('known_names', 'alice-example', { engine: 'pglite', database_path: join(dir, 'db') })).toBeNull();
  });
});

describe('source scope on the command line', () => {
  const op = operationsByName['known_names']!;
  test('--source becomes source_id; nothing else is added', () => {
    const local: Record<string, unknown> = { source: 'source-b' };
    takeExplicitSource(op, local);
    expect(local).toEqual({ source_id: 'source-b' });
    const none: Record<string, unknown> = {};
    takeExplicitSource(op, none);
    expect(none).toEqual({});
    const other: Record<string, unknown> = { source: 'source-b' };
    takeExplicitSource(operationsByName['search']!, other);
    expect(other).toEqual({ source: 'source-b' });
  });

  test('a thin client sends an explicit --source and drops an ambient pin', async () => {
    const dir = temp();
    writeFileSync(join(dir, '.gbrain-source'), 'source-pinned\n');
    const pinned: Record<string, unknown> = {};
    expect(ambientFreeThinClientScope(pinned, null, dir)).toBeNull();
    expect(pinned).toEqual({});
    const flagged: Record<string, unknown> = {};
    ambientFreeThinClientScope(flagged, 'source-b', dir);
    expect(flagged).toEqual({ source_id: 'source-b' });
  });

  test('applyThinClientSourceScope leaves a pinned checkout out of known_names but still pins other reads', async () => {
    const { applyThinClientSourceScope } = await import('../src/cli/main.ts');
    const dir = temp();
    writeFileSync(join(dir, '.gbrain-source'), 'source-pinned\n');
    await withEnv({ GBRAIN_SOURCE: undefined }, () => {
      const names: Record<string, unknown> = {};
      expect(applyThinClientSourceScope(op, names, dir)).toBeNull();
      expect(names).toEqual({});
      const search: Record<string, unknown> = { query: 'x' };
      applyThinClientSourceScope(operationsByName['search']!, search, dir);
      expect(search.source_id).toBe('source-pinned');
    });
  });
});
