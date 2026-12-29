/**
 * #13005: `gbrain lint --fix` typed by a person follows the source it works in, as the nightly run and the lint jobs do:
 * a classic source's exclusions, strategy, metafiles and skills stay untouched, and a managed source's note is changed
 * through its page. PGLite, and Postgres when DATABASE_URL is set.
 */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fixContent, runLint } from '../src/commands/lint.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { acquireLock, releaseLock } from '../src/core/pglite-lock.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const base = mkdtempSync(join(tmpdir(), 'gbrain-lint-command-'));
afterAll(() => rmSync(base, { recursive: true, force: true }));
const PREAMBLE = 'Sure! Here is the brain page.';
const note = (title: string) => `---\ntitle: ${title}\ntype: note\ncreated: 2026-04-11\n---\n\n${PREAMBLE}\n\n# ${title}\n\nThe garden needs a new fence.\n`;
const write = (root: string, path: string, text: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), text); };
const read = (root: string, path: string) => readFileSync(join(root, path), 'utf8');

/** A brain in a temp home: `seed` fills it and closes, `check` opens it again after the command ran. */
async function brain(backend: string, run: (at: { dir: string; dbPath?: string; use: (fn: (engine: BrainEngine) => Promise<void>) => Promise<void> }) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(base, `${backend}-`)), home = join(dir, 'home'), dbPath = join(dir, 'db');
  const pg = backend === 'postgres' ? await isolatedPersistencePostgres(process.env.DATABASE_URL!) : null;
  write(home, '.gbrain/config.json', JSON.stringify({ embedding_disabled: true, ...(pg ? { engine: 'postgres', database_url: pg.databaseUrl } : { engine: 'pglite', database_path: dbPath }) }));
  const use = async (fn: (engine: BrainEngine) => Promise<void>) => {
    if (pg) { await fn(pg.engine); await disposePersistenceConsumer(pg.engine); return; }
    const engine = new PGLiteEngine();
    await engine.connect({ engine: 'pglite', database_path: dbPath }); await engine.initSchema();
    try { await fn(engine); await disposePersistenceConsumer(engine); } finally { await engine.disconnect(); }
  };
  const log = spyOn(console, 'log').mockImplementation(() => {});
  try {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_BRAIN_ID: undefined, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => run({ dir, ...(pg ? {} : { dbPath }), use }));
  } finally { log.mockRestore(); await pg?.close(); }
}

/** A managed source at `root` with one note, written by its owner. */
async function managed(root: string, use: (fn: (engine: BrainEngine) => Promise<void>) => Promise<void>): Promise<{ id: string; slug: string }> {
  const id = `m-${randomUUID().slice(0, 8)}`, slug = 'notes/garden';
  mkdirSync(root);
  await use(async engine => {
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [id, root]);
    await engine.setConfig('sync.write_through', 'true');
    await claimWorktree(engine, id, root);
    await submitPageMutation({ engine, sourceId: id, remote: false, config: { engine: engine.kind, embedding_disabled: true }, dryRun: false, logger: { info() {}, warn() {}, error() {} } },
      { operation: 'put_page', params: { slug, content: note('Garden'), request_id: randomUUID() } });
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
  });
  return { id, slug };
}

for (const backend of testBackends()) describe(`gbrain lint --fix follows its source (${backend})`, () => {
  const classic = (run: (at: { notes: string; code: string; loose: string; dbPath?: string }) => Promise<void>) => brain(backend, async ({ dir, dbPath, use }) => {
    const [notes, code, loose] = ['notes', 'code', 'loose'].map(name => join(dir, name)) as [string, string, string];
    for (const root of [notes, code, loose]) {
      for (const path of ['README.md', 'docs/guide.md', 'excluded/skip.md', 'skills/demo/SKILL.md']) write(root, path, note('Garden'));
      execFileSync('git', ['init', '-q', root]);
    }
    await use(async engine => {
      for (const [id, path, strategy] of [['notes', notes, 'markdown'], ['code', code, 'code']]) await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', [id, path, { strategy }]);
      await engine.setConfig('sync.exclude', 'excluded/**');
    });
    await run({ notes, code, loose, dbPath });
  });
  const fixed = (root: string) => ['README.md', 'docs/guide.md', 'excluded/skip.md', 'skills/demo/SKILL.md'].filter(path => !read(root, path).includes(PREAMBLE));

  test('a classic source: only the files its sync imports change; a folder no source holds is fixed whole', () => classic(async ({ notes, code, loose }) => {
    for (const root of [notes, code, loose]) await runLint([root, '--fix']);
    expect(fixed(notes)).toEqual(['docs/guide.md']);
    expect(fixed(code)).toEqual([]);
    expect(fixed(loose)).toContain('excluded/skip.md');
    await runLint([join(notes, 'excluded/skip.md'), '--fix']);
    expect(fixed(notes)).toEqual(['docs/guide.md', 'excluded/skip.md']);
  }), 120_000);

  test('a managed source: the page and its file both change', () => brain(backend, async ({ dir, use }) => {
    const root = join(dir, 'managed'), { id, slug } = await managed(root, use);
    expect(read(root, `${slug}.md`)).toContain(PREAMBLE);
    await runLint([root, '--fix']);
    expect(read(root, `${slug}.md`)).not.toContain(PREAMBLE);
    await use(async engine => { expect((await engine.getPage(slug, { sourceId: id }))!.compiled_truth).not.toContain(PREAMBLE); });
  }), 120_000);

  test('a mounted brain: its own source is followed, and the brain of this machine stays as it is', () => brain(backend, async ({ dir, dbPath, use }) => {
    const root = join(dir, 'team'), mountDb = join(dir, 'team-db');
    await use(async () => {});
    const useMount = async (fn: (engine: BrainEngine) => Promise<void>) => {
      const engine = new PGLiteEngine();
      await engine.connect({ engine: 'pglite', database_path: mountDb }); await engine.initSchema();
      try { await fn(engine); await disposePersistenceConsumer(engine); } finally { await engine.disconnect(); }
    };
    const { id, slug } = await managed(root, useMount);
    write(join(dir, 'home'), '.gbrain/mounts.json', JSON.stringify({ version: 1, mounts: [{ id: 'team', path: root, engine: 'pglite', database_path: mountDb, enabled: true }] }));
    await runLint([root, '--fix']);
    expect(read(root, `${slug}.md`)).not.toContain(PREAMBLE);
    await useMount(async engine => { expect((await engine.getPage(slug, { sourceId: id }))!.compiled_truth).not.toContain(PREAMBLE); });
    if (dbPath) expect(existsSync(join(dbPath, '.gbrain-managed'))).toBe(false);
  }), 120_000);
});

test('a brain another gbrain holds does not stop lint, which says what it could not check', () => brain('pglite', async ({ dir, dbPath, use }) => {
  const root = join(dir, 'notes');
  write(root, 'garden.md', note('Garden'));
  await use(async engine => { await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', ['notes', root]); });
  const lock = await acquireLock(dbPath!, { timeoutMs: 1000 }), said: string[] = [];
  const stderr = spyOn(process.stderr, 'write').mockImplementation(((text: string) => { said.push(String(text)); return true; }) as never);
  try { await runLint([root, '--fix']); } finally { stderr.mockRestore(); await releaseLock(lock); }
  expect(read(root, 'garden.md')).not.toContain(PREAMBLE);
  expect(said.join('')).toContain('sync.exclude');
}), 120_000);

test('blank lines inside an indented code block stay', () => {
  const text = `---\ntitle: T\ntype: note\ncreated: 2026-04-11\n---\n\n${PREAMBLE}\n\n# T\n\n    a = 1\n\n\n    b = 2\n\n\nEnd\n`;
  expect(fixContent(text)).toContain('    a = 1\n\n\n    b = 2\n\nEnd');
});
