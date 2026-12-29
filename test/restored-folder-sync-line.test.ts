/**
 * A backup restore turns off the automatic sync of every source whose folder is outside the archive (backup/quarantine.ts).
 * Reconnecting the folder leaves it off, so a note edited by hand afterwards reaches the brain only through an explicit
 * `gbrain sync --source`. The restore, `sources writer claim` and `sources set-path` have to say so.
 *
 * 1. The restore's reconnect line, and the answer of `writer claim` and `set-path`, name the command that turns sync on.
 * 2. That command includes the source in automatic sync again.
 * 3. Controls: claiming or moving the folder of a source that was never restored prints nothing about it.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { quarantineRestoredExecution } from '../src/core/backup/quarantine.ts';
import { runSetPath } from '../src/commands/sources-set-path.ts';
import { parseSetSyncArgs, setSourceSync } from '../src/commands/sources-sync-enabled.ts';
import { automaticSyncSkip } from '../src/core/sync-policy.ts';
import { writerAdminState } from '../src/core/persistence/admin-intent.ts';
import { runPersistenceAdministration } from '../src/core/persistence/administration.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { createConnectorFixture } from './helpers/connector-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const { engines, env, setup, teardown } = createConnectorFixture();
let dir: string;
beforeAll(async () => { await setup(); dir = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-restored-folder-'))); }, 120_000);
afterAll(async () => { await teardown(); rmSync(dir, { recursive: true, force: true }); });

const each = (run: (engine: BrainEngine) => Promise<void>) => withEnv(env, async () => {
  for (const engine of engines) { try { await run(engine); } finally { await disposePersistenceConsumer(engine); } }
});
const folder = (name: string) => { const path = join(dir, `${name}-${randomUUID().slice(0, 8)}`); mkdirSync(path); return path; };
const managed = (engine: BrainEngine, on: boolean) => engine.executeRaw(`UPDATE persistence_brain SET enabled=${on} WHERE singleton=1`);

/** A notes source, optionally as a backup restore leaves it; returns its id and what the restore printed about it. */
async function notes(engine: BrainEngine, restored: boolean): Promise<{ id: string; printed: string }> {
  const id = `notes-${randomUUID().slice(0, 8)}`;
  let printed = '';
  await managed(engine, false);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)', [id, restored ? `/old/${id}` : null, JSON.stringify({ federated: true })]);
  if (restored) {
    const sources = (await engine.executeRaw<{ id: string; local_path: string | null }>('SELECT id, local_path FROM sources ORDER BY id')).map(row => ({ ...row, managed_relative_path: null }));
    const inventory = await engine.transaction(async tx => {
      await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
      return quarantineRestoredExecution(tx, { sources, originalRoot: '/old/home', root: '/new/home', managedPaths: [], restoreId: `restore-${id}` });
    });
    printed = inventory.reconnect.find(line => line.startsWith(`Source ${id}:`))!;
  }
  await managed(engine, true);
  await registerLocalWriter(engine, 'cli');
  return { id, printed };
}
const claim = async (engine: BrainEngine, id: string) => runPersistenceAdministration(engine, 'writer_claim',
  { source_id: id, path: folder('claimed'), admin_intent: 'writer_claim', expected_state: await writerAdminState(engine) });
const skipped = async (engine: BrainEngine, id: string) => {
  const source = (await engine.listAllSources()).find(s => s.id === id)!;
  return (await automaticSyncSkip(engine, { id, local_path: source.local_path, config: source.config }))?.reason === 'sync_disabled';
};
const command = (text: unknown) => /gbrain sources set-sync (\S+ on)\b/.exec(String(text))?.[1];

test('a restored notes folder: the restore and the claim name the command that turns automatic sync on, and it works', () => each(async engine => {
  const { id, printed } = await notes(engine, true);
  const claimed = await claim(engine, id);
  expect(claimed.claimed).toBe(true);
  expect(await skipped(engine, id)).toBe(true);
  expect(command(claimed.automatic_sync)).toBe(`${id} on`);
  expect(command(printed)).toBe(`${id} on`);
  await setSourceSync(engine, parseSetSyncArgs([id, 'on']));
  expect(await skipped(engine, id)).toBe(false);
}), 120_000);

test('set-path on a restored source says it too, with managed writing off', () => each(async engine => {
  const { id } = await notes(engine, true);
  await managed(engine, false);
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...args: unknown[]) => { lines.push(args.join(' ')); });
  try { await runSetPath(engine, [id, folder('moved')]); } finally { log.mockRestore(); await managed(engine, true); }
  expect(await skipped(engine, id)).toBe(true);
  expect(command(lines.join('\n'))).toBe(`${id} on`);
}), 120_000);

test('control: claiming the folder of a source that was never restored says nothing about sync', () => each(async engine => {
  const { id } = await notes(engine, false);
  expect(await claim(engine, id)).not.toHaveProperty('automatic_sync');
  expect(await skipped(engine, id)).toBe(false);
}), 120_000);
