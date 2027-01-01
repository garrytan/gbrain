/**
 * #14213: a note renamed to a name GBrain does not take (`Offer [final].md`) lost its page at the next managed sync, which
 * named neither the file nor the reason; the purge then removed the page for good while the file was still on disk. The page
 * stays as last synced and the sync names the file. A classic `--full` sync keeps it too.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncResult } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync.ts';
import { printManagedSyncNotes } from '../src/commands/sync-diagnostics.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const backends = testBackends();
const home = mkdtempSync(join(tmpdir(), 'gbrain-14213-'));
const engines: BrainEngine[] = [];
let closePostgres: (() => Promise<void>) | undefined;
const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home, GBRAIN_SOURCE: undefined, OPENAI_API_KEY: undefined, VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });

beforeAll(async () => {
  if (backends.includes('pglite')) { const engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); engines.push(engine); }
  if (backends.includes('postgres')) { const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!); engines.push(pg.engine); closePostgres = pg.close; }
}, 120_000);
afterAll(async () => {
  await withEnv(env, async () => { for (const engine of engines) { await disposePersistenceConsumer(engine); await engine.disconnect(); } });
  await closePostgres?.(); rmSync(home, { recursive: true, force: true });
});
const each = (fn: (engine: BrainEngine) => Promise<void>) => withEnv(env, async () => {
  for (const engine of engines) {
    try { await fn(engine); } finally {
      await disposePersistenceConsumer(engine);
      await engine.unsetConfig('sync.include_working_tree');
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
  }
});

const note = (title: string) => `---\ntitle: ${title}\n---\n${title} holds what we agreed on in the meeting.\n\nIt has a price.\n\nIt has a date.\n\nIt has a name under it.\n`;
const FILES = { 'Offer.md': note('Offer'), 'Plan.md': note('Plan'), 'Menu.md': note('Menu') };

async function source(engine: BrainEngine, kind: 'managed' | 'classic' = 'managed') {
  const id = `brackets-${randomUUID().slice(0, 8)}`, root = join(home, id);
  mkdirSync(root); git(root, 'init', '-q');
  const write = (files: Record<string, string>) => { for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text); };
  const commit = () => { git(root, 'add', '-A'); git(root, 'commit', '-qm', 'content'); };
  write(FILES); commit();
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')", [id, root]);
  if (kind === 'managed') { await claimWorktree(engine, id, root); await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1'); }
  const sync = (full = false): Promise<SyncResult> => kind === 'managed' ? performManagedSync(engine, { sourceId: id, noPull: true, noEmbed: true, full })
    : performSync(engine, { sourceId: id, repoPath: root, noPull: true, noEmbed: true, full });
  await sync();
  const pages = async () => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL ORDER BY slug', [id])).map(row => row.slug);
  expect(await pages()).toEqual(['menu', 'offer', 'plan']);
  return { id, root, write, commit, sync, pages, move: (from: string, to: string) => renameSync(join(root, from), join(root, to)), remove: (path: string) => rmSync(join(root, path)),
    pageId: async (slug: string) => (await engine.getPage(slug, { sourceId: id }))?.id };
}
const notes = (result: SyncResult) => { const lines: string[] = []; printManagedSyncNotes(result, line => lines.push(line)); return lines.join('\n'); };

test('the page stays and the sync says why, also later and on --full', () => each(async engine => {
  const brain = await source(engine);
  brain.move('Offer.md', 'Offer [final].md'); brain.write({ 'Budget [2026].md': note('Budget') }); brain.commit();
  for (const full of [false, true]) {
    const result = await brain.sync(full);
    expect(result).toMatchObject({ deleted: 0, malformedSkipped: 2, malformedFiles: ['Budget [2026].md', 'Offer [final].md'], malformedKept: ['offer'] });
    expect(result.working_tree_kept).toBeUndefined();
    expect(notes(result)).toContain('2 file(s) skipped: malformed filename (brackets/control chars; rename to import): Budget [2026].md, Offer [final].md');
    expect(notes(result)).toContain('1 page(s) kept as last synced, because their file now has such a name: offer.');
    expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
    brain.write({ 'Offer [final].md': `${note('Offer')}\nSigned, full sync ${full}.\n`, 'Menu.md': `${note('Menu')}\nA soup, full sync ${full}.\n` }); brain.commit();
  }
  await brain.sync();
  expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
}), 240_000);

test('a name that is fine again brings the note back into the same page', () => each(async engine => {
  const brain = await source(engine), id = await brain.pageId('offer');
  brain.move('Offer.md', 'Offer [final].md'); brain.commit(); await brain.sync();
  brain.move('Offer [final].md', 'Offer final.md'); brain.commit();
  const result = await brain.sync();
  expect(result.malformedSkipped).toBeUndefined();
  expect(await brain.pages()).toEqual(['menu', 'offer-final', 'plan']);
  expect(await brain.pageId('offer-final')).toBe(id);
}), 240_000);

test('several renames, one with an edit, lead to the page too', () => each(async engine => {
  const brain = await source(engine);
  brain.move('Offer.md', 'Draft.md'); brain.commit();
  brain.move('Draft.md', 'Offer [v2].md'); brain.write({ 'Offer [v2].md': note('Offer').replace('a price', 'a new price') }); brain.commit();
  expect(await brain.sync()).toMatchObject({ deleted: 0, malformedKept: ['offer'] });
  expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
}), 240_000);

test('a file that is really gone takes its page along', () => each(async engine => {
  const brain = await source(engine);
  brain.move('Offer.md', 'Offer [final].md'); brain.commit(); await brain.sync();
  brain.remove('Plan.md'); brain.commit();
  expect(await brain.sync()).toMatchObject({ deleted: 1, malformedKept: ['offer'] });
  expect(await brain.pages()).toEqual(['menu', 'offer']);
  brain.remove('Offer [final].md'); brain.commit();
  const last = await brain.sync();
  expect(last.deleted).toBe(1);
  expect(last.malformedFiles).toBeUndefined();
  expect(await brain.pages()).toEqual(['menu']);
}), 240_000);

test('a file of another type or in a hidden folder is not named', () => each(async engine => {
  const brain = await source(engine);
  mkdirSync(join(brain.root, '.drafts')); brain.write({ 'photo [1].txt': 'text', '.drafts/Idea [1].md': note('Idea') }); brain.commit();
  const result = await brain.sync();
  expect(result.malformedSkipped).toBeUndefined();
}), 240_000);

test('a brain that syncs the working tree keeps the page before the rename is committed', () => each(async engine => {
  const brain = await source(engine);
  await engine.setConfig('sync.include_working_tree', 'true');
  brain.move('Offer.md', 'Offer [final].md');
  expect(await brain.sync(true)).toMatchObject({ deleted: 0, malformedFiles: ['Offer [final].md'], malformedKept: ['offer'] });
  expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
  brain.commit(); await brain.sync(true);
  expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
}), 240_000);

test('a classic full sync keeps the page, and removes one whose file is gone', () => each(async engine => {
  const brain = await source(engine, 'classic');
  brain.move('Offer.md', 'Offer [final].md'); brain.remove('Plan.md'); brain.commit();
  await brain.sync(); await brain.sync(true);
  expect(await brain.pages()).toEqual(['menu', 'offer']);
}), 240_000);
