/**
 * #14213: a note renamed to `Offer [final].md` lost its page at the next managed sync, and a new `Budget [2026].md` never got
 * in, because GBrain took no Markdown file with a square bracket in its name; nothing said so, and the purge then removed the
 * page for good while the file was still on disk. Such a name is a name like any other. Link syntax as a name stays out.
 * PGLite always; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SyncResult } from '../src/commands/sync.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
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
const text = async (engine: BrainEngine, sourceId: string, slug: string) => (await engine.getPage(slug, { sourceId }))?.compiled_truth ?? '';

for (const kind of ['managed', 'classic'] as const) {
  test(`a ${kind} sync moves the page with its file to a name with brackets and back`, () => each(async engine => {
    const brain = await source(engine, kind), id = await brain.pageId('offer');
    brain.move('Offer.md', 'Offer [final].md'); brain.write({ 'Budget [2026].md': note('Budget') }); brain.commit();
    expect(await brain.sync()).toMatchObject({ added: 1, deleted: 0 });
    expect(await brain.pages()).toEqual(['budget-2026', 'menu', 'offer-final', 'plan']);
    expect(await brain.pageId('offer-final')).toBe(id);
    brain.write({ 'Offer [final].md': `${note('Offer')}\nSigned.\n` }); brain.commit();
    await brain.sync(); await brain.sync(true);
    expect(await text(engine, brain.id, 'offer-final')).toContain('Signed.');
    brain.move('Offer [final].md', 'Offer.md'); brain.commit();
    await brain.sync();
    expect(await brain.pages()).toEqual(['budget-2026', 'menu', 'offer', 'plan']);
    expect(await brain.pageId('offer')).toBe(id);
    brain.remove('Budget [2026].md'); brain.commit();
    await brain.sync();
    expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
  }), 240_000);

  test(`a ${kind} sync takes a file in a folder with brackets, and leaves out a name made of link syntax`, () => each(async engine => {
    const brain = await source(engine, kind);
    mkdirSync(join(brain.root, '[old] deals')); mkdirSync(join(brain.root, '[x](https:'));
    brain.write({ '[old] deals/Lease.md': note('Lease'), '[x](https:/junk).md': note('Junk') }); brain.commit();
    await brain.sync();
    expect(await brain.pages()).toEqual(['menu', 'offer', 'old-deals/lease', 'plan']);
  }), 240_000);

  test(`in a ${kind} brain a name that gives the page name of another file does not replace that page`, () => each(async engine => {
    const brain = await source(engine, kind);
    brain.write({ 'Offer [ ].md': note('Another offer') }); brain.commit();
    await brain.sync();
    expect(await brain.pages()).toEqual(['menu', 'offer', 'plan']);
    expect(await text(engine, brain.id, 'offer')).toContain('Offer holds');
    expect(await text(engine, brain.id, 'offer')).not.toContain('Another offer');
  }), 240_000);
}

test('a save to the page writes its file with brackets and no other', () => each(async engine => {
  const brain = await source(engine);
  brain.write({ 'Offer [final].md': note('Final offer'), 'Offer f.md': note('Offer f') }); brain.commit();
  await brain.sync();
  const local = { engine, sourceId: brain.id, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext;
  await submitPageMutation(local, { operation: 'put_page', params: { slug: 'offer-final', content: note('Final offer').replace('a price', 'a new price'), force: true, request_id: randomUUID() } });
  await brain.sync();
  expect(readFileSync(join(brain.root, 'Offer [final].md'), 'utf8')).toContain('a new price');
  expect(readFileSync(join(brain.root, 'Offer f.md'), 'utf8')).toBe(note('Offer f'));
  expect(await brain.pages()).toEqual(['menu', 'offer', 'offer-f', 'offer-final', 'plan']);
}), 240_000);

test('a brain that syncs the working tree moves the page before the rename is committed', () => each(async engine => {
  const brain = await source(engine);
  await engine.setConfig('sync.include_working_tree', 'true');
  brain.move('Offer.md', 'Offer [final].md');
  await brain.sync(true);
  expect(await brain.pages()).toEqual(['menu', 'offer-final', 'plan']);
  brain.commit(); await brain.sync(true);
  expect(await brain.pages()).toEqual(['menu', 'offer-final', 'plan']);
}), 240_000);
