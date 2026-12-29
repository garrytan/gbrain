// A cycle over a directory that is no active source's checkout names no source, so it writes to 'default': the autopilot's
// inline cycle with `--repo`, `gbrain dream` with sync.repo_path or `--dir`. It must not store there what a registered checkout holds:
// an archived source's folder, a folder inside a checkout, or the checkouts inside the folder (a repository root whose
// subfolders are sources). The notes around those checkouts, and a folder that overlaps none, still sync into default.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../src/core/postgres-engine.ts';
import { runCycle } from '../src/core/cycle.ts';
import { performSync } from '../src/commands/sync.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const home = mkdtempSync(join(tmpdir(), 'cycle-unscoped-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));
let engine: PGLiteEngine | PostgresEngine;
let root: string;
/** Sync's import workers connect on their own: on Postgres they must open this test's database. */
let env: Record<string, string | undefined>;

const git = (...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'ignore' });
const commit = () => { git('add', '-A'); git('commit', '-qm', 'notes'); };
const note = (path: string) => { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path + '.md'), `---\ntitle: ${path}\ntype: note\n---\n\nA short synthetic note.\n`); };
const source = async (id: string, config = '{}') => {
  await engine.executeRaw('INSERT INTO sources (id, name, local_path, config) VALUES ($1, $1, $2, $3::jsonb)', [id, join(root, id), config]);
  await withEnv(env, () => performSync(engine, { sourceId: id, repoPath: join(root, id), noPull: true, noEmbed: true, noExtract: true }));
  expect((await slugs(id)).length).toBeGreaterThan(0);
};
const cycle = async (dir: string) => (await withEnv(env, () =>
  runCycle(engine, { brainDir: dir, phases: ['sync'], pull: false }))).phases.find(p => p.phase === 'sync')!;
const slugs = async (sourceId = 'default') => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL ORDER BY slug', [sourceId])).map(r => r.slug);

describe.each(testBackends())('%s', backend => {
let close: () => Promise<void>;
beforeAll(async () => {
  let databaseUrl: string | undefined;
  if (backend === 'postgres') ({ engine, close, databaseUrl } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
  else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; close = () => pglite.disconnect(); }
  env = { GBRAIN_HOME: home, GBRAIN_SYNC_FAILURES_DIR: join(home, backend), GBRAIN_ALLOW_DEFAULT_WRITE: undefined, GBRAIN_DATABASE_URL: databaseUrl, DATABASE_URL: undefined };
}, 180_000);
afterAll(() => close());
beforeEach(async () => {
  await engine.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
  for (const sql of ['DELETE FROM pages', "DELETE FROM sources WHERE id <> 'default'", "DELETE FROM config WHERE key LIKE 'sync.%'"]) await engine.executeRaw(sql);
  root = mkdtempSync(join(home, 'brain-'));
  git('init', '-q');
  note('work/plan-example'); note('work/projects/project-example'); note('personal/diary-example');
  commit();
  // Two active sources without a folder of notes here: with exactly one, an unscoped sync writes to that one (#1434).
  await engine.executeRaw("INSERT INTO sources (id, name, local_path) SELECT id, id, '/nonexistent/' || id FROM unnest(ARRAY['library-example', 'journal-example']) AS id");
}, 60_000);

test('the folder of an archived source stays out of default', async () => {
  await source('work');
  await engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() WHERE id = 'work'");
  const phase = await cycle(join(root, 'work'));
  expect(await slugs()).toEqual([]);
  expect(phase).toMatchObject({ status: 'warn', details: { reason: 'inside_registered_source', registered_source: 'work' } });
}, 120_000);

test('a folder inside a checkout stays out of default', async () => {
  await source('work');
  const phase = await cycle(join(root, 'work', 'projects'));
  expect(await slugs()).toEqual([]);
  expect(phase).toMatchObject({ status: 'warn', details: { reason: 'inside_registered_source', registered_source: 'work' } });
}, 120_000);

test('a repository root syncs its own notes into default without the checkouts inside it, archived ones included', async () => {
  await source('work', '{"federated":false}');
  await source('personal');
  await engine.executeRaw("UPDATE sources SET archived = true, archived_at = now() WHERE id = 'personal'");
  note('inbox-example'); commit();
  await cycle(root);
  expect(await slugs()).toEqual(['inbox-example']);
  // The next, incremental cycle too: one new page on each side.
  note('second-example'); note('work/second-plan-example'); commit();
  await cycle(root);
  expect(await slugs()).toEqual(['inbox-example', 'second-example']);
}, 120_000);

test('pages stored before a subfolder became a source are kept, not deleted', async () => {
  await cycle(root);
  const before = await slugs();
  expect(before).toContain('work/plan-example');
  await source('work');
  writeFileSync(join(root, 'work/plan-example.md'), '---\ntitle: Plan\ntype: note\n---\n\nChanged.\n');
  commit();
  await cycle(root);
  expect(await slugs()).toEqual(before);
}, 120_000);

test("control: a source's own folder syncs into it, and a folder that overlaps no checkout into default", async () => {
  await source('work');
  note('work/next-example'); commit();
  await cycle(join(root, 'work'));
  expect([await slugs('work'), await slugs()]).toEqual([['next-example', 'plan-example', 'projects/project-example'], []]);
  await cycle(join(root, 'personal'));
  expect(await slugs()).toEqual(['diary-example']);
}, 120_000);
});
