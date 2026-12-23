/**
 * Shared by the test/sync-discarded-working-tree*.test.ts files (#12483): one source in a Git checkout, and what the tests do to it.
 * `discardedWorkingTree(backend)` makes a fresh checkout and brain before each test; `repo` and `engine` are that test's own.
 */
import { afterEach, beforeEach, expect } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { performSync } from '../../src/commands/sync.ts';
import { runSources } from '../../src/commands/sources.ts';
import { isolatedSharedSkillsEngine } from './shared-skills-engine.ts';
import { requirePostgresTestDatabase, type testBackends } from './test-backends.ts';

export let repo: string, engine: BrainEngine;
let close: () => Promise<void>;

export function discardedWorkingTree(backend: ReturnType<typeof testBackends>[number]): void {
  beforeEach(async () => {
    repo = mkdtempSync(join(tmpdir(), 'gbrain-discard-'));
    git('init', '-q', '-b', 'main'); git('config', 'user.email', 'writer@example.invalid'); git('config', 'user.name', 'Writer');
    mkdirSync(join(repo, 'notes'));
    write('plan', 'Committed plan.'); write('contacts', 'Committed contacts.');
    git('add', '-A'); git('commit', '-qm', 'notes');
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await runSources(engine, ['add', 'notes', '--no-federated']);
  }, 120_000);
  afterEach(async () => { await close(); rmSync(repo, { recursive: true, force: true }); });
}

export const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
export const write = (name: string, text: string) => writeFileSync(join(repo, 'notes', `${name}.md`), `# ${name}\n\n${text}\n`);
export const sync = async (extra: Record<string, unknown> = {}) =>
  (await performSync(engine, { repoPath: repo, sourceId: 'notes', noPull: true, noEmbed: true, noExtract: true, concurrency: 1, ...extra })).status;
export const pages = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; body: string }>(
  "SELECT slug, compiled_truth AS body FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, r.body.split('\n').pop()]));
export const COMMITTED = { 'notes/contacts': 'Committed contacts.', 'notes/plan': 'Committed plan.' };
export const makeDirty = () => { write('plan', 'A draft.'); unlinkSync(join(repo, 'notes/contacts.md')); write('scratch', 'Untracked.'); };
export const discardAll = () => { git('checkout', '--', '.'); git('clean', '-fdq'); };
export const discard = () => { git('checkout', '--', 'notes'); unlinkSync(join(repo, 'notes/scratch.md')); };
export const record = async () => JSON.parse(await engine.getConfig('sync.working_tree_paths.notes') ?? '{}') as Record<string, unknown>;
export const ids = async () => Object.fromEntries((await engine.executeRaw<{ slug: string; id: number }>(
  "SELECT slug, id FROM pages WHERE source_id='notes' AND deleted_at IS NULL ORDER BY slug")).map(r => [r.slug, Number(r.id)]));
/** An edit saved to the database alone. */
export const editPage = (name: string, text: string) => engine.executeRaw("UPDATE pages SET compiled_truth=$1 WHERE source_id='notes' AND slug=$2", [text, `notes/${name}`]);
export const syncFrom = async (other: string, extra: Record<string, unknown> = {}) => {
  await sync({ repoPath: other, ...extra });
  await engine.executeRaw("UPDATE sources SET local_path=$1 WHERE id='notes'", [repo]);
};
/** Every live page's id with the number of versions kept for it. */
export const history = async () => new Map((await engine.executeRaw<{ id: number; versions: number }>(
  "SELECT id, (SELECT count(*)::int FROM page_versions v WHERE v.page_id=p.id) AS versions FROM pages p WHERE source_id='notes' AND deleted_at IS NULL")).map(r => [Number(r.id), Number(r.versions)]));
export const twoVersions = async () => {
  await sync(); write('plan', 'Second committed plan.'); git('commit', '-qam', 'second'); await sync();
  return { id: (await ids())['notes/plan']!, versions: (await history()).get((await ids())['notes/plan']!)! };
};
export const rename = (from: string, to: string) => git('mv', `notes/${from}.md`, `notes/${to}.md`);
export const deletePage = (name: string) => engine.softDeletePages([`notes/${name}`], { sourceId: 'notes' });
export const before = async (method: 'resolveSlugsByPaths' | 'getPage' | 'setConfig', when: (first: unknown) => boolean, edit: () => Promise<unknown>, run: () => Promise<unknown>) => {
  const original = engine[method] as (...args: unknown[]) => Promise<unknown>;
  let edited = false;
  (engine as unknown as Record<string, unknown>)[method] = async function (this: BrainEngine, ...args: unknown[]) {
    if (!edited && when(args[0])) { edited = true; await edit(); }
    return original.apply(this, args);
  };
  try { await run(); } finally { (engine as unknown as Record<string, unknown>)[method] = original; }
  expect(edited).toBe(true);
};

/* An untracked note that is moved. */
export const idea = (text: string, id = 'idea-1', title = 'Idea') => `---\n${id ? `id: ${id}\n` : ''}title: ${title}\n---\n\n${text}\n`;
export const at = (path: string) => join(repo, path);
export const page = async (slug: string) => (await engine.executeRaw<{ id: number | string }>(
  "SELECT id FROM pages WHERE source_id='notes' AND slug=$1 AND deleted_at IS NULL", [slug])).map(row => Number(row.id))[0];
/** An imported untracked note with a second version, a timeline entry and an attachment that only the database holds. */
export const draft = async (id = 'idea-1') => {
  mkdirSync(at('projects'), { recursive: true });
  writeFileSync(at('notes/idea.md'), idea('First text.', id)); await sync({ workingTree: true });
  writeFileSync(at('notes/idea.md'), idea('Second text.', id)); await sync({ workingTree: true });
  await engine.addTimelineEntry('notes/idea', { date: '2026-12-01', summary: 'Shown to the team', source: 'agent' }, { sourceId: 'notes' });
  const made = (await page('notes/idea'))!;
  await engine.executeRaw(`INSERT INTO files (source_id, page_slug, page_id, filename, storage_path, content_hash)
    VALUES ('notes', 'notes/idea', $1, 'sketch.png', 'notes/idea/sketch.png', 'synthetic-hash')`, [made]);
  return made;
};
export const move = (to = 'projects/idea.md') => renameSync(at('notes/idea.md'), at(to));
export const commit = () => { git('add', '-A'); git('commit', '-qm', 'file the idea'); };
/** The page at `slug` is the one `draft` made, with everything it had. */
export const expectKept = async (made: number, slug = 'notes/idea') => {
  expect(await page(slug)).toBe(made);
  expect((await engine.getVersions(slug, { sourceId: 'notes' })).some(version => version.compiled_truth?.includes('First text.'))).toBe(true);
  expect((await engine.getTimeline(slug, { sourceId: 'notes' })).map(entry => entry.summary)).toContain('Shown to the team');
  expect(await engine.executeRaw("SELECT p.slug FROM files f JOIN pages p ON p.id=f.page_id WHERE f.filename='sketch.png'")).toEqual([{ slug }]);
};
/** And no other page is left of it. */
export const expectCarried = async (made: number, slug = 'projects/idea', text = 'Second text.') => {
  expect(await pages()).toEqual({ ...COMMITTED, [slug]: text });
  await expectKept(made, slug);
};
