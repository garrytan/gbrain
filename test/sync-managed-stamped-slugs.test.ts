/**
 * gbrain renders a page whose slug its path does not derive at `<slug>.md` with a `slug:` line (#5966): `notes/café.md`
 * holds `slug: notes/café`, a legacy `notes/a--b.md` holds `slug: notes/a--b`. The classic importer restores that
 * identity (#3772). A managed sync of files with no page behind them yet, which is how a database is rebuilt from a
 * clone (docs/guides/git-canonical.md), named them by their path alone: `notes/cafe` and `notes/a-b`, and a stamped file
 * next to the file its path folds to (`notes/cafe.md`) became a slug collision and was skipped.
 *
 * Managed persistence, PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { performManagedSync } from '../src/core/persistence/sync-run.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-managed-stamped-'));
const engines: Array<[string, BrainEngine]> = [];
const sources: Array<[BrainEngine, string]> = [];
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
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      for (const [owner, id] of sources) if (owner === engine) {
        await engine.executeRaw('DELETE FROM oauth_clients WHERE source_id=$1', [id]);
        await engine.executeRaw('DELETE FROM sources WHERE id=$1', [id]);
      }
      if (kind === 'pglite') await engine.disconnect();
    }
  });
  await closePostgres?.();
  rmSync(home, { recursive: true, force: true });
});

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}

/** A clone holding the files gbrain wrote, synced by a managed source that has no pages yet. */
async function rebuild(engine: BrainEngine, files: Record<string, string>): Promise<string> {
  const id = `ms${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  sources.push([engine, id]);
  const root = join(home, id);
  mkdirSync(root);
  git(root, 'init', '-q');
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), body);
  }
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'pages');
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  await engine.executeRaw(`INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,'{}')`, [id, root]);
  await claimWorktree(engine, id, root);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  await performManagedSync(engine, { sourceId: id, noPull: true });
  return id;
}

async function pages(engine: BrainEngine, sourceId: string): Promise<string[]> {
  const rows = await engine.executeRaw<{ row: string }>(
    `SELECT slug || ' <- ' || source_path AS row FROM pages WHERE source_id = $1 AND deleted_at IS NULL`, [sourceId]);
  return rows.map(r => r.row).sort();
}

test('a rebuilt managed source keeps the slugs its files are stamped with', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = await rebuild(engine, {
      'notes/café.md': '---\ntitle: Cafe\nslug: notes/café\n---\nThe cafe page.\n',
      'notes/cafe.md': '---\ntitle: Cafe without the accent\n---\nAnother page.\n',
      'notes/a--b.md': '---\ntitle: A and B\nslug: notes/a--b\n---\nA legacy page.\n',
      'notes/menu.md': '---\ntitle: Menu\n---\nSee [[notes/café]] and [[notes/a--b]].\n',
    });
    expect(await pages(engine, id), kind).toEqual([
      'notes/a--b <- notes/a--b.md',
      'notes/cafe <- notes/cafe.md',
      'notes/café <- notes/café.md',
      'notes/menu <- notes/menu.md',
    ]);
    expect((await engine.getPage('notes/café', { sourceId: id }))?.title, kind).toBe('Cafe');
    const links = await engine.executeRaw<{ edge: string }>(
      `SELECT f.slug || ' -> ' || t.slug AS edge FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.source_id = $1`, [id]);
    expect(links.map(l => l.edge), kind).toEqual(expect.arrayContaining(['notes/menu -> notes/a--b', 'notes/menu -> notes/café']));
  }
}), 240_000);

test('a slug line that is not the file\'s own path slug still gives way to the path', async () => withEnv({ GBRAIN_HOME: home }, async () => {
  for (const [kind, engine] of engines) {
    const id = await rebuild(engine, {
      'notes/Café Crème.md': '---\ntitle: Cafe creme\nslug: notes/café-crème\n---\nA hand-named file.\n',
    });
    expect(await pages(engine, id), kind).toEqual(['notes/cafe-creme <- notes/Café Crème.md']);
  }
}), 240_000);
