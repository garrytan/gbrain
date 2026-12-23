/**
 * GST-2768 PR 2: on a personal brain whose archive source is a git checkout, the archive writes the redacted day
 * pages as files, commits only those paths through `gbrain git commit-push` (a real child CLI, real bare remote),
 * then syncs the checkout so the database converges on git. A second run on the same input changes nothing.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { withEnv } from './helpers/with-env.ts';
import { archivedPages, conversation, staticReader } from './helpers/transcript-archive.ts';

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'transcripts-archive-repo-')));
const identity = { GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid',
  '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const cli = join(dir, 'gbrain');
const remote = join(dir, 'brain.git');
const root = join(dir, 'brain');
let engine: PGLiteEngine;

beforeAll(async () => {
  writeFileSync(cli, `#!/bin/sh\nexec '${process.execPath}' '${join(import.meta.dir, '..', 'src', 'cli.ts')}' "$@"\n`);
  chmodSync(cli, 0o755);
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['clone', '-q', remote, root], { stdio: 'ignore' });
  git(root, 'checkout', '-q', '-b', 'main');
  mkdirSync(join(root, 'notes'));
  writeFileSync(join(root, 'notes', 'a.md'), '---\ntype: note\ntitle: A\n---\nstart\n');
  git(root, 'add', '.'); git(root, 'commit', '-qm', 'init'); git(root, 'push', '-q', '-u', 'origin', 'main');
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::jsonb)', ['conversations', root, JSON.stringify({ remote_url: remote })]);
}, 120_000);
afterAll(async () => { await engine.disconnect(); rmSync(dir, { recursive: true, force: true }); });

test('archive commits only its day files, pushes them, and the synced database matches git', async () => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  writeFileSync(join(root, 'notes', 'draft.md'), 'someone else is still editing this\n');
  const readers = [staticReader('codex', [conversation('codex', 'codex-repo-1', [
    ['user', '2026-11-08T08:00:00.000Z', 'plan the garden'], ['assistant', '2026-11-08T08:01:00.000Z', 'tomatoes first'],
    ['user', '2026-11-09T09:00:00.000Z', 'and the beans?'],
  ])])];
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const result = await withEnv(env, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-08', to: '2026-11-09', readers, now: new Date('2026-11-12T00:00:00Z') }));
  expect(result.errors).toEqual([]);
  expect(result.write_mode).toBe('repo');
  expect(result.written).toBeGreaterThanOrEqual(2);
  const committed = git(root, 'show', '--name-only', '--format=', 'HEAD').split('\n').filter(Boolean).sort();
  expect(committed.every(p => p.startsWith('conversations/'))).toBe(true);
  expect(committed.filter(p => p.startsWith('conversations/codex/'))).toHaveLength(2);
  expect(git(root, 'status', '--porcelain', '--', 'notes/draft.md')).toBe('?? notes/draft.md');
  expect(git(remote, 'rev-parse', 'refs/heads/main')).toBe(git(root, 'rev-parse', 'HEAD'));
  const pages = await archivedPages(engine);
  for (const p of committed) {
    expect(existsSync(join(root, p))).toBe(true);
    expect(pages.map(x => x.slug)).toContain(p.replace(/\.md$/, ''));
  }
  expect(readFileSync(join(root, committed.find(p => p.includes('/codex/2026-11-08/'))!), 'utf8')).toContain('tomatoes first');
  const head = git(root, 'rev-parse', 'HEAD');
  const again = await withEnv(env, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-11-08', to: '2026-11-09', readers, now: new Date('2026-11-12T00:00:00Z') }));
  expect(again.errors).toEqual([]);
  expect(again.written).toBe(0);
  expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
}, 180_000);

test('a day page the user removed from the checkout is not written again, before or after the next sync', async () => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const run = (at: string, turns: Parameters<typeof conversation>[2]) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'run', now: new Date(at), readers: [staticReader('codex', [conversation('codex', 'codex-repo-removed', turns)])] }));
  const first: Parameters<typeof conversation>[2] = [['user', '2026-11-20T08:00:00.000Z', 'the seed supplier is acme-example']];
  const later: Parameters<typeof conversation>[2] = [...first, ['user', '2026-11-20T10:00:00.000Z', 'thanks']];
  const slug = (await run('2026-11-20T09:00:00Z', first)).days[0]!.slug!;
  expect(existsSync(join(root, slug + '.md'))).toBe(true);
  git(root, 'rm', '-q', '--', slug + '.md'); git(root, 'commit', '-qm', 'remove a chat'); git(root, 'push', '-q');
  for (const at of ['2026-11-20T11:00:00Z', '2026-11-20T12:00:00Z', '2026-11-21T09:00:00Z']) {
    expect((await run(at, later)).days.map(d => d.status)).toEqual(['deleted']);
    expect(existsSync(join(root, slug + '.md'))).toBe(false);
  }
  expect((await archivedPages(engine)).map(p => p.slug)).not.toContain(slug);
}, 180_000);

for (const [name, breakIt] of Object.entries({
  'is not there': () => {},
  'is empty': () => mkdirSync(root),
  'is a clone without its files yet': () => { execFileSync('git', ['clone', '-q', '--no-checkout', remote, root], { stdio: 'ignore' }); },
  'is a clone without a commit yet': () => { execFileSync('git', ['init', '-q', '-b', 'main', root]); git(root, 'remote', 'add', 'origin', remote); },
  'is another repository': () => { execFileSync('git', ['init', '-q', '-b', 'main', root]); git(root, 'commit', '-q', '--allow-empty', '-m', 'unrelated'); },
})) {
  for (const synced of [true, false]) test(`a checkout that ${name} deletes no day${synced ? '' : ' the brain has not synced yet'}, and new messages are saved once it is back`, async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
    const run = (at: string, turns: Parameters<typeof conversation>[2]) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'run', now: new Date(at), readers: [staticReader('codex', [conversation('codex', `codex-repo-${name}-${synced}`, turns)])] }));
    const first: Parameters<typeof conversation>[2] = [['user', '2026-11-22T08:00:00.000Z', 'the first half']];
    const later: Parameters<typeof conversation>[2] = [...first, ['user', '2026-11-22T10:00:00.000Z', 'the second half']];
    const slug = (await run('2026-11-22T09:00:00Z', first)).days[0]!.slug!;
    if (!synced) await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
    const away = `${root}-away`;
    renameSync(root, away);
    try {
      breakIt();
      expect((await run('2026-11-22T11:00:00Z', later)).days.map(d => d.status)).not.toContain('deleted');
      expect((await readArchiveLedger(engine, 'conversations')).find(row => row.slug === slug)?.deleted).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); renameSync(away, root); }
    git(root, 'pull', '-q', '--ff-only');
    const last: Parameters<typeof conversation>[2] = [...later, ['user', '2026-11-22T12:00:00.000Z', 'the end']];
    expect((await run('2026-11-22T13:00:00Z', last)).days.map(d => d.status)).toEqual(['written']);
    const page = (await archivedPages(engine)).find(p => p.slug === slug)!;
    for (const text of [page.body, readFileSync(join(root, `${slug}.md`), 'utf8')]) for (const said of ['the first half', 'the second half', 'the end']) expect(text).toContain(said);
  }, 180_000);
}

test.each(['purged', 'deleted, and gone from the brain for good after 72 hours'])('a day %s stays gone while the checkout is missing', async how => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const run = (at: string, turns: Parameters<typeof conversation>[2]) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'run', now: new Date(at), readers: [staticReader('codex', [conversation('codex', `codex-repo-gone-${how}`, turns)])] }));
  const first: Parameters<typeof conversation>[2] = [['user', '2026-11-23T08:00:00.000Z', 'the first half']];
  const later: Parameters<typeof conversation>[2] = [...first, ['user', '2026-11-23T10:00:00.000Z', 'the second half']];
  const slug = (await run('2026-11-23T09:00:00Z', first)).days[0]!.slug!;
  if (how === 'purged') await engine.executeRaw('INSERT INTO page_purges(source_id, content_hash, slug) SELECT source_id, content_hash, slug FROM pages WHERE slug = $1', [slug]);
  else {
    await engine.softDeletePage(slug, { sourceId: 'conversations' });
    expect((await run('2026-11-23T09:30:00Z', first)).days.map(d => d.status)).toEqual(['deleted']);
  }
  await engine.executeRaw('DELETE FROM pages WHERE slug = $1', [slug]);
  renameSync(root, `${root}-away`);
  try {
    for (const at of ['2026-11-23T11:00:00Z', '2026-11-23T12:00:00Z']) expect((await run(at, later)).days.map(d => d.status)).toEqual(['deleted']);
  } finally { renameSync(`${root}-away`, root); }
}, 180_000);

test('a day page removed on another computer is not written again after a pull, and one that is only missing here is', async () => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const run = (at: string, id: string, turns: Parameters<typeof conversation>[2]) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'run', now: new Date(at), readers: [staticReader('codex', [conversation('codex', id, turns)])] }));
  const first: Parameters<typeof conversation>[2] = [['user', '2026-11-24T08:00:00.000Z', 'the first half']];
  const later: Parameters<typeof conversation>[2] = [...first, ['user', '2026-11-24T10:00:00.000Z', 'the second half']];
  const pulled = (await run('2026-11-24T09:00:00Z', 'codex-repo-pulled', first)).days[0]!.slug!;
  const missing = (await run('2026-11-24T09:00:00Z', 'codex-repo-missing', first)).days[0]!.slug!;
  const other = join(dir, 'other');
  execFileSync('git', ['clone', '-q', remote, other], { stdio: 'ignore' });
  git(other, 'rm', '-q', '--', `${pulled}.md`); git(other, 'commit', '-qm', 'remove a chat'); git(other, 'push', '-q', 'origin', 'HEAD:main');
  git(root, 'pull', '-q', '--ff-only');
  expect(existsSync(join(root, `${pulled}.md`))).toBe(false);
  expect((await archivedPages(engine)).map(p => p.slug)).toContain(pulled);
  expect((await run('2026-11-24T11:00:00Z', 'codex-repo-pulled', later)).days.map(d => d.status)).toEqual(['deleted']);
  expect(existsSync(join(root, `${pulled}.md`))).toBe(false);
  rmSync(join(root, `${missing}.md`));
  expect((await run('2026-11-24T11:00:00Z', 'codex-repo-missing', later)).days.map(d => d.status)).toEqual(['written']);
  expect(readFileSync(join(root, `${missing}.md`), 'utf8')).toContain('the second half');
}, 180_000);

test('a file of something else under the name of a day removed in the checkout is left as it is', async () => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const run = (at: string, turns: Parameters<typeof conversation>[2]) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'run', now: new Date(at), readers: [staticReader('codex', [conversation('codex', 'codex-repo-reused', turns)])] }));
  const first: Parameters<typeof conversation>[2] = [['user', '2026-11-25T08:00:00.000Z', 'the first half']];
  const slug = (await run('2026-11-25T09:00:00Z', first)).days[0]!.slug!;
  const note = '---\ntype: note\ntitle: Garden\n---\n\nPlant the beans in May.\n';
  writeFileSync(join(root, `${slug}.md`), note);
  git(root, 'commit', '-qam', 'use the name for a note'); git(root, 'push', '-q');
  for (const at of ['2026-11-25T11:00:00Z', '2026-11-25T12:00:00Z']) {
    expect((await run(at, [...first, ['user', '2026-11-25T10:00:00.000Z', 'the second half']])).days.map(d => d.status)).toEqual(['deleted']);
    expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toBe(note);
  }
}, 180_000);

test('a finished day whose file somebody is editing is left alone, and one an earlier run could not commit is not', async () => {
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await setArchiveEnabled(engine, true);
  const env = { ...identity, GBRAIN_JOB_CHILD_CLI: cli, GBRAIN_HOME: join(dir, 'home') };
  const redact = (s: ParsedSession) => redactSession(s.messages.length > 1 ? { ...s, messages: s.messages.map(m => ({ ...m, text: m.text.replace('paper', 'glass') })) } : s);
  const run = (turns: Parameters<typeof conversation>[2], commitPaths?: () => Promise<void>) => withEnv(env, () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-09', now: new Date('2026-11-26T00:00:00Z'), redact, ...(commitPaths ? { commitPaths } : {}),
    readers: [staticReader('codex', [conversation('codex', 'codex-repo-editing', turns)])] }));
  const first: Parameters<typeof conversation>[2] = [['user', '2026-10-05T08:00:00.000Z', 'order the paper cups']];
  const later: Parameters<typeof conversation>[2] = [...first, ['user', '2026-10-07T08:00:00.000Z', 'they arrived']];
  const slug = (await run(first)).days[0]!.slug!;
  const file = join(root, `${slug}.md`);
  const saved = readFileSync(file, 'utf8');
  const statuses = async (...args: Parameters<typeof run>) => Object.fromEntries((await run(...args)).days.map(d => [d.day, d.status]));
  writeFileSync(file, `${saved}\nmy own line\n`);
  expect(await statuses(later)).toEqual({ '2026-10-05': 'kept', '2026-10-07': 'written' });
  expect(readFileSync(file, 'utf8')).toBe(`${saved}\nmy own line\n`);
  writeFileSync(file, saved);
  expect(await statuses(later, async () => { throw new Error('no commit now'); })).toEqual({ '2026-10-05': 'error' });
  expect(readFileSync(file, 'utf8')).toContain('glass cups');
  expect(await statuses(later)).toEqual({ '2026-10-05': 'written' });
  expect(git(root, 'show', `HEAD:${slug}.md`)).toContain('glass cups');
}, 180_000);
