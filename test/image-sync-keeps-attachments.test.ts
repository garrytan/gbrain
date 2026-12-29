/**
 * An image page a sync imports never takes over the file record of an attachment at the same storage path, so the attachment
 * stays on its page and a purge of the image page leaves its stored bytes. PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { operationsByName } from '../src/core/operations.ts';
import { purgeDeletedPagesCoordinated } from '../src/core/persistence/purge-deleted.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==', 'base64');
const image = (tag: string) => Buffer.concat([PNG, Buffer.from(tag)]);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'ignore' });
const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-image-attachment-')));
afterAll(() => rmSync(home, { recursive: true, force: true }));

for (const backend of testBackends()) describe(`[${backend}] an image at the path of an attachment`, () => {
  test.each([
    ['work', 'people/alice-example'], ['default', 'people/alice-example'], ['default', null],
  ])('synced by source %s leaves the attachment of page %s in source default alone, also after a purge of the image page', async (owner, page) => {
    const dir = mkdtempSync(join(home, 'run-'));
    const pg = backend === 'postgres' ? await isolatedPersistencePostgres(requirePostgresTestDatabase()) : null;
    const engine: BrainEngine = pg?.engine ?? new PGLiteEngine();
    if (!pg) { await engine.connect({}); await engine.initSchema(); }
    const said = spyOn(process.stderr, 'write');
    try {
      const repos: Record<string, string> = { default: join(dir, 'default'), work: join(dir, 'work') };
      for (const repo of Object.values(repos)) { mkdirSync(join(repo, 'people', 'alice-example'), { recursive: true }); git(repo, 'init', '-q'); }
      await engine.executeRaw(`UPDATE sources SET local_path = $1 WHERE id = 'default'`, [repos.default]);
      await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('work', 'work', $1, '{}'::jsonb)`, [repos.work]);
      const store = join(dir, 'store');
      const ctx = (sourceId: string) => ({ engine, config: { engine: backend, storage: { backend: 'local', bucket: 'brain-files', localPath: store } },
        logger: { info() {}, warn() {}, error() {} }, dryRun: false, remote: false, sourceId }) as never;
      const sync = (source: string) => {
        git(repos[source]!, 'add', '-A'); git(repos[source]!, 'commit', '-qm', 'notes');
        return withEnv({ GBRAIN_HOME: dir, GBRAIN_EMBEDDING_MULTIMODAL: 'true' }, () =>
          performSync(engine, { repoPath: repos[source], sourceId: source, noPull: true, noEmbed: true, concurrency: 1 } as never));
      };
      writeFileSync(join(repos.default!, 'people', 'alice-example.md'), '---\ntitle: Alice Example\ntype: person\n---\n# Alice Example\n');
      await sync('default');
      const attachment = image('attached'), upload = join(dir, 'photo.png');
      writeFileSync(upload, attachment);
      await operationsByName.file_upload!.handler(ctx('default'), { path: upload, ...(page ? { page_slug: page } : {}) });
      const attached = async () => (await operationsByName.file_list!.handler(ctx('default'), page ? { slug: page } : {}) as Array<{ content_hash: string }>).map(row => row.content_hash);
      expect(await attached()).toEqual([sha(attachment)]);

      const path = page ? `${page}/photo.png` : `unsorted/${sha(attachment).slice(0, 8)}-photo.png`; // where file_upload stores it
      mkdirSync(join(repos[owner]!, 'unsorted'), { recursive: true });
      writeFileSync(join(repos[owner]!, path), image('synced'));
      await sync(owner);
      const pages = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND slug LIKE $2 AND deleted_at IS NULL', [owner, '%photo%']);
      expect(pages).toHaveLength(1); // the image has its page all the same
      expect(await attached()).toEqual([sha(attachment)]);
      expect(said.mock.calls.flat().join('')).toContain('saved without a file record');

      const slug = pages[0]!.slug;
      rmSync(join(repos[owner]!, path));
      await sync(owner);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() - interval '200 hours' WHERE source_id = $1 AND slug = $2`, [owner, slug]);
      expect((await purgeDeletedPagesCoordinated(engine, 72)).slugs).toContain(slug);
      const stored = join(store, path);
      expect(existsSync(stored) && sha(readFileSync(stored))).toBe(sha(attachment));
      expect(await attached()).toEqual([sha(attachment)]);
    } finally { said.mockRestore(); if (pg) await pg.close(); else await engine.disconnect(); }
  }, 240_000);
});
