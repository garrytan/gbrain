/**
 * #13297: Ctrl-C while the serve has no room for the command's calls. The first poll starts a hosted sync, so a poll that
 * was still waiting for room must not reach the serve before the stop does: it would start work the person has just stopped.
 * The CLI half and the socket are real; the serve is a stand-in that refuses every call until its slots are free again.
 */
import { afterAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { maybeHostSourceSync } from '../src/commands/sync-source-delegate.ts';
import { configDir, type GBrainConfig } from '../src/core/config.ts';
import { listenerCapacity, persistenceSocketPathForConfig, startPersistenceIpcServer } from '../src/core/persistence/ipc.ts';
import { persistenceResidentOwner } from '../src/core/persistence/resident-owner.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { withEnv } from './helpers/with-env.ts';

const root = mkdtempSync(join(tmpdir(), 'gbrain-hosted-stop-'));
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

test('Ctrl-C reaches a full serve before any poll that would start the sync', () => withEnv({ GBRAIN_HOME: root, DATABASE_URL: undefined, GBRAIN_BRAIN_ID: undefined }, async () => {
  const brainId = randomUUID();
  const config = { engine: 'pglite', database_path: join(root, 'brain.pglite') } as GBrainConfig;
  mkdirSync(config.database_path!, { recursive: true });
  mkdirSync(join(configDir(), 'persistence'), { recursive: true });
  writeFileSync(join(configDir(), 'persistence', `${brainId}.cli.json`), JSON.stringify({ id: randomUUID(), credential: 'a'.repeat(64), lane: 'cli' }));
  const taken: string[] = [];
  let full = false;
  const lock = await acquireLock(config.database_path);
  const binding = await startPersistenceIpcServer(persistenceSocketPathForConfig(config)!, {
    brainId, dispatch: async () => null,
    administer: async request => {
      if (full) throw listenerCapacity();
      const action = String(request.params.action);
      taken.push(action);
      if (action === 'start') { full = true; return { hosted: true }; }
      return action === 'poll' ? { output: [], next: 0, committed_at: 0, progress_at: 0, done: { exit_code: null } } : {};
    },
  });
  const before = new Set(process.listeners('SIGINT'));
  const interrupt = () => process.listeners('SIGINT').filter(listener => !before.has(listener));
  try {
    const sync = maybeHostSourceSync(['--source', 'example'], config, (await persistenceResidentOwner(config))!, 'host');
    while (!full || interrupt().length === 0) await Bun.sleep(5);
    await Bun.sleep(300);
    for (const listener of interrupt()) listener('SIGINT');
    // Longer than the CLI's first stop waits for room.
    await Bun.sleep(3_000);
    full = false;
    expect(await sync).toBe(true);
    expect(taken.slice(0, 2)).toEqual(['start', 'stop']);
  } finally {
    binding?.close();
    await releaseLock(lock);
  }
}), 60_000);
