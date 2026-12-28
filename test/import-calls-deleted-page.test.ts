/**
 * A call whose page was deleted is imported again from its file: `import --calls` used to stop with "an expected revision
 * is required". The new page has the words of the file and the readers of the deleted one, whose text stays among the
 * page's versions. An untouched call an earlier version saved without its addresses is reported unchanged, not kept. Managed writes on
 * and off, PGLite, and PostgreSQL when DATABASE_URL is set. Synthetic data only.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { runCallImport } from '../src/commands/import-calls.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operationsByName } from '../src/core/operations.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { DEFAULT_PRIVATE_PATTERNS } from '../src/core/skillpack/harvest-lint.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const WORDS = 'Alice: the garden opens in May. Bob: write to alice@acme-example.test about project bluebird-7.';
const NOTE = 'My own note: Alice prefers mail.';

for (const backend of testBackends()) describe(`a call whose page was deleted [${backend}]`, () => {
  let engine: BrainEngine;
  let home: string;
  let close: () => Promise<void>;
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-deleted-call-'));
    mkdirSync(join(home, '.gbrain'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
  }, 180_000);
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); rmSync(home, { recursive: true, force: true }); });

  for (const managed of [false, true]) test(`comes back from the same file, managed writes ${managed ? 'on' : 'off'}`, () => withEnv({ GBRAIN_HOME: home, GBRAIN_AUDIT_DIR: join(home, 'audit'), DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => {
    const sourceId = `calls-${managed ? 'on' : 'off'}`;
    const [root, dir] = [join(home, sourceId), join(home, `${sourceId}-files`)];
    for (const made of [root, dir]) mkdirSync(made);
    writeFileSync(join(dir, '2026-12-08 planning.txt'), `${WORDS}\n`);
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [sourceId, managed ? root : null]);
    if (managed) {
      await claimWorktree(engine, sourceId, root);
      await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    }
    const run = async () => {
      const lines: string[] = [];
      const log = spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')); });
      try { await runCallImport(engine, dir, ['--readers', 'source'], { json: true, sourceId }); } finally { log.mockRestore(); }
      const { imported, unchanged, kept, failures, pages } = JSON.parse(lines.join('\n')) as { pages: Array<{ slug: string }>; [key: string]: unknown };
      slug ||= pages[0]!.slug;
      expect(pages.map(page => page.slug)).toEqual([slug]);
      return [imported, unchanged, kept, failures];
    };
    const op = async (name: string, params: Record<string, unknown>) =>
      operationsByName[name]!.handler(await makeContext(engine, { source: sourceId, dry_run: false }), { source_id: sourceId, request_id: randomUUID(), ...params });
    let slug = '';
    const snapshot = async () => (await engine.readPageSnapshot(slug, { sourceId }))!;

    const patterns = join(home, '.gbrain', 'harvest-private-patterns.txt');
    writeFileSync(patterns, DEFAULT_PRIVATE_PATTERNS.slice(0, 2).join('\n') + '\n');
    expect(await run()).toEqual([1, 0, 0, []]);
    expect((await snapshot()).page.compiled_truth).toContain('<REDACTED:user-pattern>');
    rmSync(patterns);
    expect(await run()).toEqual([0, 1, 0, []]);

    const saved = await snapshot();
    await op('put_page', { slug, expected_revision: saved.revision, content: serializeMarkdown({ ...saved.page.frontmatter, visibility: 'private' }, `${saved.page.compiled_truth}\n\n${NOTE}`, '', { type: 'meeting', title: saved.page.title, tags: [] }) });
    expect(await run()).toEqual([0, 1, 0, []]);
    await op('delete_page', { slug, expected_revision: (await snapshot()).revision });
    expect(await engine.getPage(slug, { sourceId })).toBeNull();

    expect(await run()).toEqual([1, 0, 0, []]);
    const back = await engine.getPage(slug, { sourceId });
    expect(back?.compiled_truth).toContain(WORDS.split('. ')[1]);
    expect(back?.frontmatter.visibility).toBe('private');
    expect((await engine.getVersions(slug, { sourceId })).some(version => version.compiled_truth.includes(NOTE))).toBe(true);
    expect(await run()).toEqual([0, 1, 0, []]);
  }), 180_000);
});
