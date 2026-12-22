/**
 * A Slack day that failed in a `--full` run, on the next ordinary sync.
 *
 * On an unmanaged brain whose source is recorded in Git, an unchanged day is left as it is, as in v0.60.881.0: its
 * file, HEAD and page do not change and Slack is not asked for its replies again. A held day is also read again as
 * there. A managed brain and a database-only source keep retrying the day (#13154).
 *
 * PGLite here; PostgreSQL 16 through test/e2e/slack-failed-full-retry-postgres.test.ts.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retryHeld } from '../src/commands/sources-retry-held.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { slackApi } from '../src/core/slack/client.ts';
import { runSlackSync } from '../src/core/slack/slack-source.ts';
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

type Mode = 'unmanaged-git' | 'unmanaged-database' | 'managed-git';
let n = 0;

/** A source with one threaded day, already imported by an ordinary sync. `failReplies` makes that day fail before anything is written. */
async function importedDay(engine: BrainEngine, mode: Mode, daysAgo: number) {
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
  expect(await sync()).toEqual({ status: 'synced', failed: 0, replyReads: 1 });
  const page = async () => (await engine.executeRaw<{ source_path: string; compiled_truth: string }>(
    'SELECT source_path, compiled_truth FROM pages WHERE source_id=$1 AND deleted_at IS NULL', [id]))[0]!;
  return { id, dir, sync, page, file: join(dir, (await page()).source_path), messages: fake.channels[0]!.messages };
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

for (const daysAgo of [2, 7]) {
  test(`unmanaged, recorded in Git: a held day from ${daysAgo} days ago that is removed in Slack during a merge is settled in that run`, async () => withEnv(env, async () => {
    for (const engine of engines) {
      const { dir, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', daysAgo);
      for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
      const bytes = readFileSync(file, 'utf8') + LOCAL_LINES;
      messages.length = 0;
      const merge = join(dir, '.git', 'MERGE_HEAD');
      writeFileSync(merge, git(dir, 'rev-parse', 'HEAD'));
      expect((await sync({ full: true })).failed).toBe(1);
      expect(existsSync(file)).toBe(false);
      rmSync(merge);
      writeFileSync(file, bytes);
      for (let i = 0; i < 3; i++) expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
      expect(readFileSync(file, 'utf8')).toBe(bytes);
      expect(await page()).toBeUndefined();
    }
  }), 180_000);
}

test('unmanaged, recorded in Git: a held day whose requested retry fails is read again by the next ordinary sync, then left as it is', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, sync, file } = await importedDay(engine, 'unmanaged-git', 20);
    for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync({ failReplies: true })).failed).toBe(1);
    expect(await sync()).toMatchObject({ failed: 0, replyReads: 1 });
    appendFileSync(file, LOCAL_LINES);
    const bytes = readFileSync(file, 'utf8');
    for (let i = 0; i < 3; i++) expect(await sync()).toEqual({ status: 'up_to_date', failed: 0, replyReads: 0 });
    expect(readFileSync(file, 'utf8')).toBe(bytes);
  }
}), 180_000);

test('unmanaged, recorded in Git: a held day removed in Slack and in the checkout is settled by its requested retry', async () => withEnv(env, async () => {
  for (const engine of engines) {
    const { id, sync, page, file, messages } = await importedDay(engine, 'unmanaged-git', 8);
    for (let i = 0; i < 3; i++) expect((await sync({ full: true, failReplies: true })).failed).toBe(1);
    const bytes = readFileSync(file, 'utf8') + LOCAL_LINES;
    rmSync(file);
    messages.length = 0;
    expect((await retryHeld(engine, id)).items).toHaveLength(1);
    expect((await sync()).failed).toBe(0);
    writeFileSync(file, bytes);
    expect((await sync({ full: true })).status).toBe('up_to_date');
    expect(readFileSync(file, 'utf8')).toBe(bytes);
    expect(await page()).toBeUndefined();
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
