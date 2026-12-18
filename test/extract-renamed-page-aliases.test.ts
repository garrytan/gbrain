/**
 * Renames leave an alias: a classic sync that renames `notes/old-name.md` to `notes/new-name.md` records
 * `notes/old-name -> notes/new-name` in slug_aliases, and links written against the old slug keep resolving (the sync
 * hook, the incremental extract, put_page and managed sync follow the alias). Three extractors did not:
 * `gbrain extract links --source db`, `gbrain extract --stale` and the full `gbrain extract links` walk resolved the old
 * slug as written, found no page, deleted the edge and listed the old slug as a wanted page.
 *
 * Classic (unmanaged) brain, PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { extractStaleFromDB, runExtract, runExtractCore } from '../src/commands/extract.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-renamed-aliases-'));
const engines: Array<[string, BrainEngine]> = [];
let closePostgres: (() => Promise<void>) | undefined;

beforeAll(async () => {
  const lite = new PGLiteEngine();
  await lite.connect({});
  await lite.initSchema();
  engines.push(['pglite', lite]);
  if (process.env.DATABASE_URL) {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL);
    engines.push(['postgres', pg.engine]);
    closePostgres = pg.close;
  }
}, 120_000);

afterAll(async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      await disposePersistenceConsumer(engine);
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
}

/** A classic source whose page `notes/old-name` was renamed to `notes/new-name` after two pages linked it. */
async function renamed(engine: BrainEngine) {
  const id = `ra${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const root = join(home, id);
  mkdirSync(join(root, 'notes'), { recursive: true });
  git(root, 'init', '-q');
  writeFileSync(join(root, 'notes/old-name.md'), '---\ntitle: The page\n---\nThe page body.\n');
  writeFileSync(join(root, 'notes/linker.md'), '---\ntitle: Linker\n---\nSee [[notes/old-name]].\n');
  writeFileSync(join(root, 'notes/linker2.md'), '---\ntitle: Linker 2\n---\nSee [the page](old-name.md).\n');
  commit(root, 'init');
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
  const sync = (full = false) => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, concurrency: 1, full });
  await sync();
  await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
  git(root, 'mv', 'notes/old-name.md', 'notes/new-name.md');
  commit(root, 'rename');
  await sync();
  return { id, root, sync };
}

async function state(engine: BrainEngine, sourceId: string) {
  const links = await engine.executeRaw<{ edge: string }>(
    `SELECT DISTINCT f.slug || ' -> ' || t.slug AS edge FROM links l
       JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id WHERE f.source_id = $1`, [sourceId]);
  const wanted = await engine.executeRaw<{ target_ref: string }>('SELECT target_ref FROM wanted_links WHERE source_id = $1', [sourceId]);
  return { links: links.map(r => r.edge).sort(), wanted: wanted.map(r => r.target_ref) };
}

const KEPT = { links: ['notes/linker -> notes/new-name', 'notes/linker2 -> notes/new-name'], wanted: [] };

async function afterRename(kind: string, engine: BrainEngine) {
  const scenario = await renamed(engine);
  const aliases = await engine.executeRaw<{ a: string }>(`SELECT alias_slug || ' -> ' || canonical_slug AS a FROM slug_aliases WHERE source_id = $1`, [scenario.id]);
  expect({ aliases: aliases.map(r => r.a), ...await state(engine, scenario.id) }, `${kind}: after the rename`)
    .toEqual({ aliases: ['notes/old-name -> notes/new-name'], ...KEPT });
  return scenario;
}

test('extract links --source db keeps the links to a renamed page', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const { id } = await afterRename(kind, engine);
    await runExtract(engine, ['links', '--source', 'db', '--source-id', id]);
    expect(await state(engine, id), kind).toEqual(KEPT);
  }
}), 240_000);

test('a full extract links walk keeps the links to a renamed page', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const { id, root } = await afterRename(kind, engine);
    await runExtractCore(engine, { mode: 'links', dir: root, sourceId: id, quiet: true });
    expect(await state(engine, id), kind).toEqual(KEPT);
  }
}), 240_000);

test('extract --stale keeps the links of an edited page to a renamed page', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const { id, root, sync } = await afterRename(kind, engine);
    appendFileSync(join(root, 'notes/linker.md'), 'Edited.\n');
    appendFileSync(join(root, 'notes/linker2.md'), 'Edited.\n');
    commit(root, 'edit the linking pages');
    await sync(true); // a full sync leaves the extraction to the stale sweep
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true, sourceIdFilter: id });
    expect(await state(engine, id), kind).toEqual(KEPT);
  }
}), 240_000);
