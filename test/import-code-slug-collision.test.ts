/**
 * Two code files whose paths flatten to one slug must not overwrite each other.
 *
 * `slugifyCodePath` joins a path's segments with `-` and turns dots into `-`, so `src/jobs-watch.ts`,
 * `src/jobs/watch.ts` and `src/jobs.watch.ts` all map to `src-jobs-watch-ts`. Markdown imports already refuse the
 * second file of such a pair (`collidingSlugOwner`, skip_reason 'slug_collision', a warning naming both paths); a code
 * import wrote over the page instead, so a classic sync reported both files imported, the page flipped to whichever
 * file was edited last, and deleting that file deleted the page while the other file still mapped to it.
 *
 * Classic (unmanaged) source, PGLite; Postgres too when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromFile } from '../src/core/import-file.ts';
import { performSync } from '../src/commands/sync/perform.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'gbrain-code-collision-'));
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

const SLUG = 'src-jobs-watch-ts';
const FLAT = 'src/jobs-watch.ts';
const NESTED = 'src/jobs/watch.ts';

function git(root: string, ...args: string[]): void {
  execFileSync('git', ['-C', root, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
}
function commit(root: string, message: string): void {
  git(root, 'add', '-A');
  git(root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message);
}
function write(root: string, path: string, body: string): void {
  mkdirSync(join(root, path, '..'), { recursive: true });
  writeFileSync(join(root, path), body);
}

async function source(engine: BrainEngine): Promise<{ id: string; root: string }> {
  const id = `cc${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  const root = join(home, id);
  mkdirSync(root, { recursive: true });
  await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"federated": false}')`, [id]);
  return { id, root };
}

async function pages(engine: BrainEngine, sourceId: string): Promise<Array<{ slug: string; source_path: string; body: string }>> {
  return engine.executeRaw<{ slug: string; source_path: string; body: string }>(
    `SELECT slug, source_path, compiled_truth AS body FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug`, [sourceId]);
}

describe('code files whose paths map to one slug', () => {
  test('the second file is skipped as a slug collision, not written over the first', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const { id, root } = await source(engine);
      write(root, FLAT, 'export const flat = 1;\n');
      write(root, NESTED, 'export const nested = 2;\n');
      write(root, 'src/other.ts', 'export const other = 3;\n');
      const first = await importFromFile(engine, join(root, FLAT), FLAT, { noEmbed: true, sourceId: id });
      expect(first.status, kind).toBe('imported');
      const second = await importFromFile(engine, join(root, NESTED), NESTED, { noEmbed: true, sourceId: id });
      expect({ status: second.status, skip_reason: second.skip_reason }, kind).toEqual({ status: 'skipped', skip_reason: 'slug_collision' });
      expect((await importFromFile(engine, join(root, 'src/other.ts'), 'src/other.ts', { noEmbed: true, sourceId: id })).status, kind).toBe('imported');
      expect(await pages(engine, id), kind).toEqual([
        { slug: SLUG, source_path: FLAT, body: 'export const flat = 1;\n' },
        { slug: 'src-other-ts', source_path: 'src/other.ts', body: 'export const other = 3;\n' },
      ]);
      // Re-importing the owner still updates its page.
      write(root, FLAT, 'export const flat = 10;\n');
      expect((await importFromFile(engine, join(root, FLAT), FLAT, { noEmbed: true, sourceId: id })).status, kind).toBe('imported');
      expect((await pages(engine, id))[0], kind).toEqual({ slug: SLUG, source_path: FLAT, body: 'export const flat = 10;\n' });
    }
  }), 180_000);

  test('a classic sync keeps the page on one file through edits and the deletion of the other', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const [kind, engine] of engines) {
      const { id, root } = await source(engine);
      git(root, 'init', '-q');
      write(root, FLAT, 'export const flat = 1;\n');
      write(root, NESTED, 'export const nested = 2;\n');
      commit(root, 'init');
      const sync = () => performSync(engine, { repoPath: root, sourceId: id, noPull: true, noEmbed: true, strategy: 'code', concurrency: 1 });
      await sync();
      const [owner] = await pages(engine, id);
      expect(owner.slug, kind).toBe(SLUG);
      const other = owner.source_path === FLAT ? NESTED : FLAT;

      write(root, other, 'export const edited = 4;\n');
      commit(root, 'edit the file that does not own the page');
      await sync();
      expect(await pages(engine, id), `${kind}: after an edit to ${other}`).toEqual([owner]);

      rmSync(join(root, other));
      commit(root, 'delete the file that does not own the page');
      await sync();
      expect(await pages(engine, id), `${kind}: after deleting ${other}`).toEqual([owner]);
    }
  }), 180_000);
});
