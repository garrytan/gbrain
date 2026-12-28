/**
 * #10649: a one-off `gbrain sync --strategy <narrower>` run soft-deleted pages whose files were edited in the range,
 * though the files are still committed and the source's stored strategy still selects them. The un-syncable sweep
 * judged a modified file by this run's strategy alone. An override now narrows what the run imports, never which
 * pages the source keeps: the source keeps or retires pages by its stored strategy. A change of the stored strategy
 * itself, and a file deleted from Git, still reconcile as before. PGLite; Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { performSync } from '../src/commands/sync.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DOC = 'docs/example';
const CODE = 'src/example.ts';

for (const backend of testBackends()) {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  describe(`one-off sync strategy override (#10649, ${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    let root = '';
    let home = '';
    let sourceId = '';
    const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = (message: string) => { git('add', '-A'); git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', message); };
    const write = (path: string, body: string) => { mkdirSync(join(root, path, '..'), { recursive: true }); writeFileSync(join(root, path), body); };
    const sync = (extra: { full?: boolean; strategy?: 'markdown' | 'code' | 'auto' } = {}) => withEnv({ GBRAIN_HOME: home, OPENAI_API_KEY: undefined, ANTHROPIC_API_KEY: undefined },
      () => performSync(engine, { repoPath: root, sourceId, noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra }));
    const stored = (strategy: string) => engine.executeRaw(`UPDATE sources SET config = jsonb_build_object('strategy', $1::text) WHERE id=$2`, [strategy, sourceId]);
    const live = async (slug: string) => (await engine.executeRaw<{ live: boolean }>(
      'SELECT deleted_at IS NULL AS live FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]))[0]?.live ?? null;

    beforeAll(async () => {
      if (databaseUrl) ({ engine, close } = await isolatedPersistencePostgres(databaseUrl));
      else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      home = mkdtempSync(join(tmpdir(), 'gbrain-10649-home-'));
    }, 120_000);
    afterAll(async () => { await close?.(); rmSync(home, { recursive: true, force: true }); if (root) rmSync(root, { recursive: true, force: true }); });
    beforeEach(async () => {
      if (root) rmSync(root, { recursive: true, force: true });
      root = mkdtempSync(join(tmpdir(), 'gbrain-10649-repo-'));
      git('init', '-q');
      write(`${DOC}.md`, '---\ntitle: Example\n---\nFirst body.\n');
      write(CODE, 'export const example = 1;\n');
      commit('seed');
      sourceId = `override-${randomUUID().slice(0, 8)}`;
      await engine.executeRaw(`INSERT INTO sources(id, name, local_path, config) VALUES ($1, $1, $2, '{"strategy":"auto"}'::jsonb)`, [sourceId, root]);
      await sync({ full: true });
      expect(await live(DOC)).toBe(true);
    }, 120_000);

    test('a narrower override keeps an edited page the stored strategy still selects', async () => {
      write(`${DOC}.md`, '---\ntitle: Example\n---\nSecond body.\n');
      write(CODE, 'export const example = 2;\n');
      commit('edit both');
      const result = await sync({ strategy: 'code' });
      expect(result.deleted ?? 0).toBe(0);
      expect(await live(DOC)).toBe(true);
    }, 120_000);

    test('a source with no stored strategy keeps an edited Markdown page under a code-only override', async () => {
      await engine.executeRaw("UPDATE sources SET config = '{}'::jsonb WHERE id=$1", [sourceId]);
      write(`${DOC}.md`, '---\ntitle: Example\n---\nSecond body.\n');
      commit('edit doc');
      await sync({ strategy: 'code' });
      expect(await live(DOC)).toBe(true);
    }, 120_000);

    test('a file deleted from Git is still retired under a narrower override', async () => {
      git('rm', '-q', `${DOC}.md`);
      commit('remove doc');
      await sync({ strategy: 'code' });
      expect(await live(DOC)).toBe(false);
    }, 120_000);

    test('changing the stored strategy itself still retires an edited page it no longer selects', async () => {
      await stored('code');
      write(`${DOC}.md`, '---\ntitle: Example\n---\nThird body.\n');
      commit('edit doc');
      await sync();
      expect(await live(DOC)).toBe(false);
    }, 120_000);
  });
}
