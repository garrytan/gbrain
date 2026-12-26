/** A managed import whose writes were accepted but not saved yet says so: they are counted as pending, never as unchanged. */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import * as service from '../src/core/persistence/service.ts';
import { acquireWorktree, claimWorktree, getWorktreeBinding } from '../src/core/persistence/ownership.ts';
import { runImport } from '../src/commands/import.ts';
import { run as importCli } from '../src/cli/commands/import.ts';
import { performPlainDirectorySync } from '../src/commands/sync/plain-directory.ts';
import * as exits from '../src/core/cli-force-exit.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-import-pending-'));
let engine: BrainEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await service.disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

async function source(id: string) {
  await service.disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  const root = join(home, id); mkdirSync(root);
  for (const n of [1, 2, 3]) writeFileSync(join(root, `example-${n}.md`), `---\ntitle: Example ${n}\n---\nA made-up note ${n}.\n`);
  await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, root]);
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  return root;
}
/** Holds the source's worktree, so nothing publishes, and shortens the wait for it. */
async function whileNothingPublishes<T>(id: string, run: () => Promise<T>): Promise<T> {
  const lock = await acquireWorktree((await getWorktreeBinding(engine, id))!);
  expect(lock).not.toBeNull();
  const wait = service.waitForWrites;
  const short = spyOn(service, 'waitForWrites').mockImplementation((e, rows, config) => wait(e, rows, config, 300));
  try { return await run(); } finally { short.mockRestore(); await service.disposePersistenceConsumer(engine); await lock!.release(); }
}
const pages = async (id: string) => (await engine.executeRaw<{ n: number }>('SELECT count(*)::int AS n FROM pages WHERE source_id=$1', [id]))[0]!.n;
const env = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined }, run);

test('accepted files that are not saved yet are pending, and the next import confirms them', () => env(async () => {
  const id = 'pending-import', root = await source(id);
  const args = [root, '--no-embed', '--source', id];
  const said: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...line) => { said.push(line.join(' ')); });
  const verdict = spyOn(exits, 'setCliExitVerdict').mockImplementation(() => {});
  try {
    await whileNothingPublishes(id, () => importCli(engine, args));
    expect(await pages(id)).toBe(0);
    expect(said.join('\n')).toContain('3 pages skipped (0 unchanged, 0 errors, 0 malformed filenames, 3 accepted but not saved yet)');
    expect(verdict.mock.calls).toEqual([[10]]);
  } finally { log.mockRestore(); verdict.mockRestore(); }
  expect(await runImport(engine, args)).toMatchObject({ errors: 0 });
  expect(await pages(id)).toBe(3);
  const again = await runImport(engine, args);
  expect(again).toMatchObject({ imported: 0, skipped: 3 });
  expect(again.pending).toBeUndefined();
}), 60_000);

test('a plain folder source with accepted files that are not saved yet is a partial sync', () => env(async () => {
  const id = 'pending-folder', root = await source(id);
  const opts = { sourceId: id, repoPath: root, noEmbed: true, noPull: true, noExtract: true };
  expect(await whileNothingPublishes(id, () => performPlainDirectorySync(engine, opts, root, true)))
    .toMatchObject({ status: 'partial', filesImported: 0, added: 3 });
  expect((await engine.getSource(id))?.last_sync_at ?? null).toBeNull();
  expect(await performPlainDirectorySync(engine, opts, root, true)).toMatchObject({ status: 'synced' });
  expect(await pages(id)).toBe(3);
}), 60_000);
