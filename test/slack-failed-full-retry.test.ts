/**
 * A Slack day that failed in a `--full` run, on the next ordinary sync.
 *
 * On an unmanaged brain whose source is recorded in Git, nothing coordinates writes to the checkout. There an
 * imported day is left as it is, as in v0.60.881.0; a day that never imported is retried; and no retry of a failed or
 * held day overwrites a file that is not in the last commit, or deletes a page or file Slack no longer returns. A
 * managed brain and a database-only source keep retrying the day (#13154).
 *
 * PGLite here; PostgreSQL 16 through test/e2e/slack-failed-full-retry-postgres.test.ts.
 */
import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { slackPagePath } from '../src/core/slack/render.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
import { slugifyPath } from '../src/core/sync.ts';
import { parseSlackSourceConfig } from '../src/core/slack/source-config.ts';
import { createConnectorFixture, json, options, settleConnectorWrites } from './helpers/connector-fixture.ts';
import { slackFetch, slackTestToken, slackTs, type FakeSlack } from './helpers/slack-fixture.ts';
import { withEnv } from './helpers/with-env.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NOON = Math.floor((Date.now() - 12 * HOUR) / DAY) * DAY + 12 * HOUR;
const LOCAL_LINES = '\n## Local section\n\nWritten in the checkout.\n';

const { engines, env, boundSource, setup, teardown } = createConnectorFixture();
let home: string;
beforeAll(async () => { home = mkdtempSync(join(tmpdir(), 'gbrain-slack-full-retry-')); await setup(); }, 180_000);
afterAll(async () => { await teardown(); rmSync(home, { recursive: true, force: true }); });

const git = (dir: string, ...args: string[]) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
function initGit(dir: string): void {
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.name', 'Test Example');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');
}

type SlackMessages = FakeSlack['channels'][number]['messages'];
type Mode = 'unmanaged-git' | 'unmanaged-database' | 'managed-git';
let n = 0;

/** A source with one threaded day, not synced yet. `failReplies` makes that day fail before anything is written. */
async function dayToImport(engine: BrainEngine, mode: Mode, daysAgo: number) {
  const fake: FakeSlack = { teamId: 'TACME00001', users: { UALICE0001: { name: 'Alice Example' } }, calls: [], channels: [{ id: 'CGENERAL01', name: 'general', messages: [
    { ts: slackTs(NOON - daysAgo * DAY), user: 'UALICE0001', text: 'The launch review is at noon.', replies: [{ ts: slackTs(NOON - daysAgo * DAY + HOUR), user: 'UALICE0001', text: 'Room two.' }] },
  ] }] };
  const configFor = (dir: string) => ({ kind: 'slack', s_channels: 'CGENERAL01', s_history_days: 60, s_lookback_days: 7, federated: false,
    ...(mode === 'unmanaged-database' ? { s_record: 'database' } : { s_record: 'git', s_dir: dir }) });
  await disposePersistenceConsumer(engine);
  await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
  let id = `slack-full-retry-${++n}`;
  let dir = join(home, `${n}`);
  if (mode === 'managed-git') {
    ({ id, dir } = await boundSource(engine, configFor('/tmp/placeholder')));
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('UPDATE sources SET config=$2::text::jsonb WHERE id=$1', [id, JSON.stringify(configFor(dir))]);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
    initGit(dir);
  } else {
    if (mode === 'unmanaged-git') { mkdirSync(dir, { recursive: true }); initGit(dir); }
    await engine.executeRaw('INSERT INTO sources(id,name,local_path,config) VALUES($1,$1,$2,$3::text::jsonb)',
      [id, mode === 'unmanaged-git' ? dir : null, JSON.stringify(configFor(dir))]);
  }
  const cfg = parseSlackSourceConfig(configFor(dir), '');
  let failReplies = false;
  const served = slackFetch(fake);
  const fetchImpl = async (url: string, init: RequestInit) =>
    failReplies && url.includes('conversations.replies') ? json({ ok: false, error: 'thread_not_found' }) : served(url, init);
  let clock = NOON;
  const sync = async (opts: { full?: boolean; failReplies?: boolean } = {}) => {
    clock += HOUR;
    const now = () => clock;
    failReplies = opts.failReplies ?? false;
    fake.calls.length = 0;
    const result = await runSlackSync(engine, id, cfg, { ...options, ...(opts.full ? { full: true } : {}) },
      { now, api: slackApi({ token: slackTestToken(), userAgent: 'gbrain-test', fetchImpl: fetchImpl as never, sleep: async () => {}, minDelayMs: 0, now }) });
    if (mode === 'managed-git') await settleConnectorWrites(engine, id);
    return { status: result.status, failed: result.failedFiles ?? 0, replyReads: fake.calls.filter(c => c.startsWith('conversations.replies')).length };
  };
  const pages = () => engine.executeRaw<{ source_path: string; compiled_truth: string }>(
    'SELECT source_path, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]);
  return { id, dir, sync, pages, page: async () => (await pages())[0]!, messages: fake.channels[0]!.messages, channel: fake.channels[0]!,
    visibility: async () => (await engine.executeRaw<{ v: string | null }>("SELECT frontmatter->>'visibility' AS v FROM pages WHERE source_id=$1 AND deleted_at IS NULL", [id])).map(row => row.v) };
}

/** `dayToImport`, already imported by an ordinary sync. */
async function importedDay(engine: BrainEngine, mode: Mode, daysAgo: number) {
  const source = await dayToImport(engine, mode, daysAgo);
  expect(await source.sync()).toEqual({ status: 'synced', failed: 0, replyReads: 1 });
  return { ...source, file: join(source.dir, (await source.page()).source_path) };
}

/** An unmanaged Git-recorded source with nothing imported, and where its one day's file will be. */
async function firstImport(engine: BrainEngine, daysAgo: number) {
  const source = await dayToImport(engine, 'unmanaged-git', daysAgo);
  const day = new Date(NOON - daysAgo * DAY).toISOString().slice(0, 10);
  return { ...source, file: join(source.dir, slackPagePath('CGENERAL01', day)) };
}

for (const [age, daysAgo] of [['inside the lookback', 2], ['older than the lookback', 20]] as const) {
  for (const committed of [false, true]) {
    test(`unmanaged, recorded in Git: a day ${age} with ${committed ? 'committed' : 'uncommitted'} local lines is left as it is after a failed --full`, async () => withEnv(env, async () => {
      for (const engine of engines) {
        const { dir, sync, page, file } = await importedDay(engine, 'unmanaged-git', daysAgo);
        expect(await sync({ full: true, failReplies: true })).toEqual({ status: 'partial', failed: 1, replyReads: 0 });
        appendFileSync(file, LOCAL_LINES);
        if (committed) git(dir, 'commit', '-q', '-a', '-m', 'local lines');
        const before = { bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() };
        for (let i = 0; i < 3; i++) expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
        expect({ bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() }).toEqual(before);
      }
    }), 180_000);
  }
}

test('unmanaged, recorded in Git: a day that failed in --full still takes a later change in Slack', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', 2);
    expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    messages.push({ ts: slackTs(NOON - 2 * DAY + 2 * HOUR), user: 'UALICE0001', text: 'Moved to room three.' });
    expect(await sync()).toEqual({ status: 'synced', failed: 0, replyReads: 1 });
    expect((await page()).compiled_truth).toContain('Moved to room three.');
    expect(readFileSync(file, 'utf8')).toContain('Moved to room three.');
  }
}), 180_000);

const heldKeys = async (engine: BrainEngine, id: string) => (await retryHeld(engine, id, { dryRun: true })).items.map(item => item.key);

for (const daysAgo of [2, 7, 20]) {
  test(`unmanaged, recorded in Git: a held day from ${daysAgo} days ago that Slack no longer returns is never deleted`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { id, dir, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', daysAgo);
      for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
      const key = (await heldKeys(engine, id))[0]!;
      messages.length = 0;
      appendFileSync(file, LOCAL_LINES);
      const before = { bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() };
      const merge = join(dir, '.git', 'MERGE_HEAD');
      writeFileSync(merge, git(dir, 'rev-parse', 'HEAD'));
      expect((await sync({ full: true })).failed).toBe(1);
      rmSync(merge);
      expect((await sync({ full: true })).failed).toBe(1);
      expect((await retryHeld(engine, id)).items).toHaveLength(1);
      for (let i = 0; i < 3; i++) await sync();
      expect({ bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() }).toEqual(before);
      expect(await heldKeys(engine, id)).toEqual([key]);
    }
  }), 180_000);
}

for (const [daysAgo, changed] of [[2, true], [2, false], [20, true], [20, false]] as const) {
  test(`unmanaged, recorded in Git: a held day from ${daysAgo} days ago with uncommitted lines${changed ? ' and a change in Slack' : ''} is not overwritten, and is imported once they are committed`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { id, dir, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', daysAgo);
      for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
      if (changed) messages.push({ ts: slackTs(NOON - daysAgo * DAY + 2 * HOUR), user: 'UALICE0001', text: 'Moved to room three.' });
      appendFileSync(file, LOCAL_LINES);
      const before = { bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() };
      expect((await sync({ full: true })).failed).toBe(1);
      expect((await retryHeld(engine, id)).items).toHaveLength(1);
      expect((await sync()).failed).toBe(1);
      expect({ bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() }).toEqual(before);
      expect(await heldKeys(engine, id)).toHaveLength(1);
      git(dir, 'commit', '-q', '-a', '-m', 'local lines');
      expect((await retryHeld(engine, id)).items).toHaveLength(1);
      expect((await sync()).failed).toBe(0);
      expect((await page()).compiled_truth.includes('Moved to room three.')).toBe(changed);
      expect(git(dir, 'show', `HEAD~1:${relative(dir, file)}`)).toBe(before.bytes);
      expect(await heldKeys(engine, id)).toEqual([]);
    }
  }), 180_000);
}

test('unmanaged, recorded in Git: a held day whose requested retry fails waits for the next request, recovers, and is then left as it is', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, sync, file } = await importedDay(engine, 'unmanaged-git', 20);
    for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync({ failReplies: true })).failed).toBe(1);
    expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
    expect(await heldKeys(engine, id)).toHaveLength(1);
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect(await sync()).toMatchObject({ failed: 0, replyReads: 1 });
    expect(await heldKeys(engine, id)).toEqual([]);
    appendFileSync(file, LOCAL_LINES);
    const bytes = readFileSync(file, 'utf8');
    for (let i = 0; i < 3; i++) expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  }
}), 180_000);

test('unmanaged, recorded in Git: a held day removed in Slack and in the checkout keeps its page and stays held', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', 8);
    for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    const bytes = readFileSync(file, 'utf8') + LOCAL_LINES;
    const indexed = await page();
    rmSync(file);
    messages.length = 0;
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync()).failed).toBe(1);
    writeFileSync(file, bytes);
    expect((await sync({ full: true })).failed).toBe(1);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(await page()).toEqual(indexed);
    expect(await heldKeys(engine, id)).toHaveLength(1);
  }
}), 180_000);

for (const daysAgo of [0, 20]) {
  for (const cause of ['its replies could not be read', 'its commit failed'] as const) {
    test(`unmanaged, recorded in Git: a day from ${daysAgo} days ago whose first import failed because ${cause} is imported by the next ordinary sync`, async () => withEnv(env, async () => {
      for (const engine of engines) {
        const { dir, sync, pages, file, messages } = await firstImport(engine, daysAgo);
        const merge = join(dir, '.git', 'MERGE_HEAD');
        if (cause === 'its commit failed') writeFileSync(merge, git(dir, 'rev-parse', 'HEAD'));
        expect((await sync({ failReplies: cause !== 'its commit failed' })).failed).toBe(1);
        rmSync(merge, { force: true });
        expect(existsSync(file)).toBe(false);
        expect(git(dir, 'status', '--porcelain')).toBe('');
        messages.push({ ts: slackTs(NOON - daysAgo * DAY + 1.5 * HOUR), user: 'UALICE0001', text: 'Moved to room three.' });
        expect(await sync()).toMatchObject({ status: 'synced', failed: 0 });
        expect((await pages())[0]!.compiled_truth).toContain('Moved to room three.');
        expect(readFileSync(file, 'utf8')).toContain('Moved to room three.');
        expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
      }
    }), 180_000);
  }

  test(`unmanaged, recorded in Git: a file written for a day from ${daysAgo} days ago after its first import failed is never overwritten`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { id, dir, sync, pages, file, messages } = await firstImport(engine, daysAgo);
      expect((await sync({ failReplies: true })).failed).toBe(1);
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, LOCAL_LINES);
      const head = git(dir, 'rev-parse', 'HEAD');
      for (let i = 0; i < 2; i++) expect((await sync()).failed).toBe(1);
      expect(await heldKeys(engine, id)).toHaveLength(1);
      expect((await sync({ full: true })).failed).toBe(1);
      const removed = messages.splice(0);
      expect((await sync({ full: true })).failed).toBe(1);
      messages.push(...removed);
      expect(await heldKeys(engine, id)).toHaveLength(1);
      expect(readFileSync(file, 'utf8')).toBe(LOCAL_LINES);
      expect(git(dir, 'rev-parse', 'HEAD')).toBe(head);
      expect(await pages()).toEqual([]);
      rmSync(file);
      expect((await sync({ full: true })).failed).toBe(0);
      expect(await pages()).toHaveLength(1);
      expect(await heldKeys(engine, id)).toEqual([]);
    }
  }), 180_000);
}

for (const [what, change] of [
  ['another --full', () => {}],
  ['a change in Slack', (messages: SlackMessages) => { messages.push({ ts: slackTs(NOON - 2 * DAY + 2 * HOUR), user: 'UALICE0001', text: 'Moved to room three.' }); }],
  ['its removal in Slack', (messages: SlackMessages) => { messages.length = 0; }],
] as const) {
  test(`unmanaged, recorded in Git: uncommitted lines in an imported day that failed once survive ${what}`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { id, dir, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', 2);
      expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
      appendFileSync(file, LOCAL_LINES);
      change(messages);
      const before = { bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() };
      for (let i = 0; i < 2; i++) expect((await sync({ full: true })).failed).toBe(1);
      expect({ bytes: readFileSync(file, 'utf8'), head: git(dir, 'rev-parse', 'HEAD'), page: await page() }).toEqual(before);
      expect(await heldKeys(engine, id)).toHaveLength(1);
    }
  }), 180_000);
}

test('unmanaged, recorded in Git: an edit a clean filter would drop, or one that is only staged, still counts as an edit', async () => withEnv(env, async () => {
  for (const engine of engines) {
    for (const edit of ['filtered', 'staged'] as const) {
      const { dir, sync, file } = await importedDay(engine, 'unmanaged-git', 2);
      expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
      const committed = readFileSync(file, 'utf8');
      if (edit === 'filtered') {
        git(dir, 'config', 'filter.drop.clean', 'grep -v LOCAL-ONLY');
        writeFileSync(join(dir, '.git', 'info', 'attributes'), '*.md filter=drop\n');
        appendFileSync(file, 'LOCAL-ONLY\n');
        expect(git(dir, 'hash-object', file)).toBe(git(dir, 'rev-parse', `HEAD:${relative(dir, file)}`));
      } else {
        appendFileSync(file, LOCAL_LINES);
        git(dir, 'add', file);
        writeFileSync(file, committed);
      }
      const before = { bytes: readFileSync(file, 'utf8'), staged: git(dir, 'show', `:${relative(dir, file)}`) };
      expect((await sync({ full: true })).failed).toBe(1);
      expect({ bytes: readFileSync(file, 'utf8'), staged: git(dir, 'show', `:${relative(dir, file)}`) }).toEqual(before);
    }
  }
}), 180_000);

for (const edited of [true, false]) {
  test(`unmanaged, recorded in Git: the file of a held day ${edited ? 'with local lines is kept until they are committed' : 'is removed'} when its channel turns private`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      for (const gone of [false, true]) {
        const { id, dir, sync, file, messages, channel, visibility } = await importedDay(engine, 'unmanaged-git', 2);
        for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
        if (edited) appendFileSync(file, LOCAL_LINES);
        if (gone) messages.length = 0;
        channel.isPrivate = true;
        const bytes = readFileSync(file, 'utf8');
        await sync();
        expect(await visibility()).toEqual(['private']);
        expect(existsSync(file)).toBe(edited);
        if (!edited) { expect(git(dir, 'ls-files')).toBe(''); continue; }
        expect(readFileSync(file, 'utf8')).toBe(bytes);
        expect(await heldKeys(engine, id)).toHaveLength(1);
        git(dir, 'commit', '-q', '-a', '-m', 'local lines');
        await sync({ full: true });
        expect(existsSync(file)).toBe(false);
        expect(git(dir, 'ls-files')).toBe('');
        expect(await visibility()).toEqual(['private']);
      }
    }
  }), 180_000);
}

test('unmanaged, recorded in Git: a file kept when a channel turned private is held and named even if the day was never held', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, sync, file, channel, visibility } = await importedDay(engine, 'unmanaged-git', 2);
    expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    appendFileSync(file, LOCAL_LINES);
    channel.isPrivate = true;
    const bytes = readFileSync(file, 'utf8');
    for (let i = 0; i < 3 && !(await heldKeys(engine, id)).length; i++) expect((await sync()).failed).toBeGreaterThan(0);
    expect(await heldKeys(engine, id)).toHaveLength(1);
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(await visibility()).toEqual(['private']);
  }
}), 180_000);

test('unmanaged, recorded in Git: a held day Slack no longer returns is released once its page and file are deleted', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, dir, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', 2);
    for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    messages.length = 0;
    await engine.deletePages([slugifyPath((await page()).source_path)], { sourceId: id });
    git(dir, 'rm', '-q', file);
    git(dir, 'commit', '-q', '-m', 'remove the day');
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync()).failed).toBe(0);
    expect(await heldKeys(engine, id)).toEqual([]);
    expect((await sync({ full: true })).failed).toBe(0);
  }
}), 180_000);

test('unmanaged, recorded in Git: a file whose commit a hook rejected is replaced by the next sync, unless it was edited', async () => withEnv(env, async () => {
  for (const engine of engines) {
    for (const edited of [false, true]) {
      const { dir, sync, pages, file, messages } = await firstImport(engine, 0);
      const hook = join(dir, '.git', 'hooks', 'pre-commit');
      mkdirSync(dirname(hook), { recursive: true });
      writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
      expect((await sync()).failed).toBe(1);
      expect(existsSync(file)).toBe(true);
      rmSync(hook);
      if (edited) appendFileSync(file, LOCAL_LINES);
      const bytes = readFileSync(file, 'utf8');
      messages.push({ ts: slackTs(NOON + 1.5 * HOUR), user: 'UALICE0001', text: 'Moved to room three.' },
        { ts: slackTs(NOON - DAY), user: 'UALICE0001', text: 'An earlier day that commits first.' });
      expect((await sync()).failed).toBe(edited ? 1 : 0);
      expect(await pages()).toHaveLength(edited ? 1 : 2);
      expect(git(dir, 'status', '--porcelain') === '').toBe(!edited);
      if (edited) expect(readFileSync(file, 'utf8')).toBe(bytes);
      else expect(readFileSync(file, 'utf8')).toContain('Moved to room three.');
    }
  }
}), 180_000);

test('unmanaged, recorded in Git: a file committed for a day that was never imported is not replaced, and the sync says what to do', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, dir, sync, pages, file } = await firstImport(engine, 2);
    expect((await sync({ failReplies: true })).failed).toBe(1);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, LOCAL_LINES);
    git(dir, 'add', file);
    git(dir, 'commit', '-q', '-m', 'my notes');
    const stderr = spyOn(process.stderr, 'write');
    let printed = '';
    try {
      expect((await sync()).failed).toBe(1);
      printed = stderr.mock.calls.map(call => String(call[0])).join('');
    } finally { stderr.mockRestore(); }
    expect(printed).toContain(`[slack] ${id}: item CGENERAL01/${new Date(NOON - 2 * DAY).toISOString().slice(0, 10)} failed: A file that gbrain did not write is already at ${relative(dir, file)}`);
    expect(readFileSync(file, 'utf8')).toBe(LOCAL_LINES);
    expect((await sync()).failed).toBe(1);
    git(dir, 'mv', file, join(dir, 'my-notes.md'));
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync()).failed).toBe(0);
    expect(await pages()).toHaveLength(1);
  }
}), 180_000);

for (const mode of ['managed-git', 'unmanaged-database'] as const) {
  for (const daysAgo of [2, 20]) {
    test(`${mode}: a day from ${daysAgo} days ago that failed in --full is read again once by the next ordinary sync`, async () => withEnv(env, async () => {
      for (const engine of engines) {
        const { sync } = await importedDay(engine, mode, daysAgo);
        expect(await sync({ full: true, failReplies: true })).toEqual({ status: 'partial', failed: 1, replyReads: 0 });
        expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 1 });
        expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
      }
    }), 180_000);
  }
}
