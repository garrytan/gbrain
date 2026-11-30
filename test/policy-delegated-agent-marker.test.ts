/**
 * GST-4183: an agent's CLI call that a resident `gbrain serve` runs is checked against the agent policy as the agent's.
 *
 * 1. Protects: the CLI names its agent marker on a delegated operation, so the owner runs the call under that marker
 *    (interaction.ts withDelegatedAgentMarker) and the enforced policy guard refuses what it refuses on the cold path.
 * 2. Fails when: the delegated request leaves the marker out, and the guard reads only the serve's own environment, so
 *    an agent's `gbrain delete --purge` hard-deletes a page the owner's policy denies.
 * 3. Real seams: maybeDelegateLocalOperation against a real persistence IPC socket (its request validator) and a serve
 *    lock holder.
 */
import { describe, expect, test } from 'bun:test';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { maybeDelegateLocalOperation } from '../src/core/persistence/local-client.ts';
import { startPersistenceIpcServer, persistenceSocketPathForConfig, type PersistenceIpcRequest } from '../src/core/persistence/ipc.ts';
import { ownerWriteAgentMarker } from '../src/core/interaction.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN = '10000000-0000-4000-8000-000000004183';

describe('an agent call delegated to a resident serve carries its agent marker (GST-4183)', () => {
  test('an agent session names its marker on the delegated delete; the owner\'s own terminal names none', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-delegated-marker-'));
    const config = { engine: 'pglite' as const, database_path: join(dir, 'db') };
    mkdirSync(join(dir, '.gbrain', 'persistence'), { recursive: true });
    mkdirSync(config.database_path, { recursive: true });
    const lock = await acquireLock(config.database_path);
    const metadataPath = lock.lockPath ?? join(config.database_path, '.gbrain-lock', 'lock');
    writeFileSync(metadataPath, JSON.stringify({ ...JSON.parse(readFileSync(metadataPath, 'utf8')), subcommand: 'serve' }));
    writeFileSync(join(dir, '.gbrain', 'config.json'), JSON.stringify(config));
    writeFileSync(join(dir, '.gbrain', 'persistence', `${BRAIN}.cli.json`), JSON.stringify({ id: BRAIN, credential: 'b'.repeat(64), lane: 'cli' }), { mode: 0o600 });
    const calls: PersistenceIpcRequest[] = [];
    const binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, {
      brainId: BRAIN,
      dispatch: async request => {
        calls.push(request);
        return { slug: request.params.slug, status: 'deleted', write_request: { request_id: request.params.request_id, state: 'committed', retry_after_ms: null } };
      },
    });
    const base = { GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'host', GBRAIN_SOURCE: undefined, GBRAIN_DATABASE_URL: undefined, DATABASE_URL: undefined };
    try {
      await withEnv({ ...base, CLAUDECODE: '1' }, async () => {
        const del = await maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep', purge: true }, config, { brain: 'host', cwd: dir });
        expect(del.handled).toBe(true);
        expect(calls.at(-1)!.agent_marker).toBe('CLAUDECODE');
      });
      const cleared: Record<string, string | undefined> = {};
      const env = { ...process.env } as NodeJS.ProcessEnv;
      for (let m = ownerWriteAgentMarker(env); m; m = ownerWriteAgentMarker(env)) { cleared[m] = undefined; delete env[m]; }
      await withEnv({ ...base, ...cleared }, async () => {
        expect((await maybeDelegateLocalOperation('delete_page', { slug: 'notes/board-prep', purge: true }, config, { brain: 'host', cwd: dir })).handled).toBe(true);
        expect(calls.at(-1)!.agent_marker).toBeUndefined();
      });
    } finally {
      if (binding) { const closed = once(binding.server, 'close'); binding.close(); await closed; }
      await releaseLock(lock);
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});
