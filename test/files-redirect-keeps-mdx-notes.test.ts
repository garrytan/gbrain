/**
 * `gbrain files mirror` and `files redirect` took `.mdx` notes for attachments: redirect deleted the local note and
 * the next sync deleted its page. Synthetic data only; unmanaged sync, on PGLite and on Postgres when configured.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { runFiles } from '../src/commands/files.ts';
import { performSync } from '../src/commands/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) describe(`files redirect leaves Markdown notes alone (${kind})`, () => {
  let top: string; let engine: BrainEngine; let close: () => Promise<void>;
  beforeAll(async () => {
    top = mkdtempSync(join(tmpdir(), 'gbrain-files-mdx-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(top, 'database')); close = () => engine.disconnect(); }
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  }, 120_000);
  afterAll(async () => { await close(); rmSync(top, { recursive: true, force: true }); });

  test('the note stays on disk and its page and takes stay live; the image is still redirected', async () => {
    const home = join(top, 'home'); const repo = join(top, 'brain'); const store = join(top, 'store');
    mkdirSync(join(home, '.gbrain'), { recursive: true }); mkdirSync(join(repo, 'notes'), { recursive: true });
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', storage: { backend: 'local', bucket: 'example', localPath: store } }));
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    const commit = () => { git('add', '-A'); git('-c', 'user.name=Example', '-c', 'user.email=e@example.invalid', 'commit', '-qm', 'change'); };
    git('init', '-q');
    for (const name of ['guide.mdx', 'plan.md']) writeFileSync(join(repo, 'notes', name), `---\ntitle: ${name}\ntype: note\n---\n\nWords of ${name}.\n`);
    writeFileSync(join(repo, 'notes', 'UPPER.MD'), 'Upper.\n');
    writeFileSync(join(repo, 'notes', 'photo.png'), 'synthetic image bytes');
    commit();
    await engine.executeRaw("INSERT INTO sources(id,name,local_path,config) VALUES('files-mdx','files-mdx',$1,'{}')", [repo]);
    const env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: home };
    const sync = () => withEnv(env, () => performSync(engine, { repoPath: repo, sourceId: 'files-mdx', noPull: true, noEmbed: true, noExtract: true, concurrency: 1 }));
    await sync();
    await engine.executeRaw("INSERT INTO takes(page_id,row_num,claim,kind,holder,weight) SELECT id,1,'database only','take','brain',0.5 FROM pages WHERE source_id='files-mdx' AND slug='notes/guide'");
    const said: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((...line) => { said.push(line.join(' ')); });
    try {
      await withEnv(env, async () => { for (const command of ['status', 'mirror', 'redirect']) await runFiles(engine, [command, repo]); });
    } finally { log.mockRestore(); }
    expect(said).toContain('  Local binary files: 1');
    expect((readdirSync(store, { recursive: true }) as string[]).filter(path => /\.(mdx?|png)$/i.test(path)).map(path => basename(path))).toEqual(['photo.png']);
    expect(readdirSync(join(repo, 'notes')).sort()).toEqual(['UPPER.MD', 'guide.mdx', 'photo.png.redirect.yaml', 'plan.md']);
    commit();
    await sync();
    expect(await engine.executeRaw(`SELECT p.slug, p.deleted_at IS NOT NULL AS deleted, (SELECT count(*)::int FROM takes t WHERE t.page_id=p.id) AS takes
      FROM pages p WHERE p.source_id='files-mdx' AND p.slug IN ('notes/guide','notes/plan') ORDER BY p.slug`))
      .toEqual([{ slug: 'notes/guide', deleted: false, takes: 1 }, { slug: 'notes/plan', deleted: false, takes: 0 }]);
  }, 60_000);
});
