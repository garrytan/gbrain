/**
 * #12197: a committed file whose page was purged (no row left, only the origin's deletion marker) was reported as a
 * clean unindexed file and scheduled for a re-screen. Sync keeps that origin deleted, so the re-screen consumed the
 * schedule and imported nothing. The scan now names it `deleted_page`, as it does a soft-deleted page, and never schedules it.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { writeOriginDeletedMarker } from '../src/core/persistence/sync-markers.ts';
import { refreshUnindexedFiles } from '../src/core/persistence/unindexed-files.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-unindexed-12197-'));
const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
let engine: BrainEngine;
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const toggle = (enabled: boolean) => engine.executeRaw(`UPDATE persistence_brain SET enabled=${enabled} WHERE singleton=1`);

beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }, 120_000);
afterAll(async () => { await disposePersistenceConsumer(engine); await engine.disconnect(); rmSync(home, { recursive: true, force: true }); });

test('a purged page with a deletion marker is deleted_page and is not scheduled for a re-screen', () => withEnv(env, async () => {
  const id = 'unidx12197', root = join(home, id);
  mkdirSync(join(root, 'notes'), { recursive: true }); git(root, 'init', '-q');
  for (const name of ['kept', 'purged']) writeFileSync(join(root, `notes/${name}.md`), `---\ntitle: ${name}\n---\nA synthetic observation.\n`);
  git(root, 'add', '-A'); git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'content');
  await toggle(false);
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}'::jsonb)", [id, root]);
  await claimWorktree(engine, id, root);
  await toggle(true);
  await performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, noExtract: true });
  const page = await engine.getPage('notes/purged', { sourceId: id });
  expect(page?.title).toBe('purged');
  // The purge: the marker is written in the transaction that removes the row.
  expect(await writeOriginDeletedMarker(engine, { sourceId: id, page: { id: page!.id, slug: 'notes/purged', source_path: 'notes/purged.md' } })).not.toBeNull();
  await toggle(false);
  await engine.executeRaw('DELETE FROM pages WHERE id=$1', [page!.id]);
  await toggle(true);

  const found = await refreshUnindexedFiles(engine, id);
  expect(found.scan).toMatchObject({ complete: true, unindexed: 1, deleted_page: 1 });
  expect(found.scheduled).toEqual([]);
}), 240_000);
