/**
 * gbrain onboard --propose (onboarding roadmap PR 1b, GST-4184): src/core/onboard/onboard-propose.ts and its CLI.
 * Synthetic sessions and mail only (alice-example, acme-example); Google is a fake sync, never a real client.
 *
 * Authoring gate:
 *  1. Protects: the run reports every stage with its reason; sessions are imported only on an explicit yes (the
 *     import flag, the prompt, or a pending decision id, used once) and never on a shared brain; an expired decision
 *     offers a new preview; a Google sync that is busy or failing is reported, not hidden; the exit code says when
 *     nothing could be brought in and there is nothing to rank; coverage is read from the cursor and the mail itself.
 *  2. Fails on: sessions imported without a yes; a decision applied twice or after it expired; an import on a shared
 *     brain; a Google failure reported as success; a wrong exit code; flag combinations that contradict each other.
 *  3. Backends: PGLite (repo-less).
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { addMember } from '../src/core/access/members.ts';
import { ARCHIVE_TIMEZONE_KEY } from '../src/core/transcripts/archive.ts';
import * as archive from '../src/core/transcripts/archive.ts';
import { SyncLockBusyError } from '../src/core/sync-lock.ts';
import { LockUnavailableError, syncLockId } from '../src/core/db-lock.ts';
import { ARCHIVE_BACKFILL_CAP_KEY } from '../src/core/transcripts/archive.ts';
import { ONBOARD_IMPORT_KEY } from '../src/core/onboard/history-import.ts';
import * as historyImport from '../src/core/onboard/history-import.ts';
import { googleCoverage, runOnboardPropose, type OnboardProposeOpts } from '../src/core/onboard/onboard-propose.ts';
import { PROPOSE_SIGNALS } from '../src/core/onboard/propose.ts';
import { readEstimateSettings } from '../src/core/onboard/propose-estimate.ts';
import { runOnboardPropose as runCli } from '../src/commands/onboard-propose.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { __resetPrivateVisibilityCacheForTests } from '../src/core/search/private-visibility.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import { codingPersona, daysAgo, writeClaudeSession } from './helpers/setup-history-fixtures.ts';

const NOW = new Date('2026-11-20T12:00:00.000Z');
const roots: string[] = [];
const tmp = (p: string) => { const d = realpathSync(mkdtempSync(join(tmpdir(), p))); roots.push(d); return d; };
const home = emptyHome();
const inHome = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);

let engine: PGLiteEngine;
beforeAll(async () => { engine = new PGLiteEngine(); await engine.connect({ engine: 'pglite' } as never); await engine.initSchema(); });
afterAll(async () => { await engine.disconnect(); for (const r of roots) rmSync(r, { recursive: true, force: true }); });

async function fresh(): Promise<string> {
  await resetPgliteState(engine);
  __resetPrivateVisibilityCacheForTests();
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await engine.setConfig('maintenance.auto', 'false');
  const dir = tmp('onboard-propose-');
  codingPersona(dir, NOW);
  return dir;
}

async function opts(dir: string, over: Partial<OnboardProposeOpts> = {}): Promise<OnboardProposeOpts> {
  return { days: 7, budgetMs: 60_000, google: true, ingest: true, history: { mode: 'offer' }, settings: await readEstimateSettings(engine, PROPOSE_SIGNALS), dir, env: {}, now: NOW, ...over };
}
const run = (o: OnboardProposeOpts) => inHome(() => runOnboardPropose(engine, o));
const stage = (r: Awaited<ReturnType<typeof runOnboardPropose>>, name: string) => r.stages.find(s => s.name === name)!;

async function addGoogle(dir: string, state?: Record<string, unknown>) {
  await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('mail', 'mail', $1, $2::jsonb)`, [dir, JSON.stringify({ kind: 'google', dir })]);
  if (state) writeFileSync(join(dir, '.google-source.json'), JSON.stringify(state));
}
async function addMail(slug: string, thread: string, date: string) {
  await engine.executeRaw(`INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter) VALUES ($1, 'mail', 'email', 'Hello from acme-example', 'body', $2::jsonb)`, [slug, JSON.stringify({ thread_id: thread, date })]);
}

describe('gbrain onboard --propose', () => {
  test('by default it offers the session import and imports nothing; the accept command is the decision', async () => {
    const dir = await fresh();
    const r = await run(await opts(dir));
    expect(r).toMatchObject({ schema: 'gbrain.onboard_propose', schema_version: 1, days: 7, exit: 0 });
    expect(stage(r, 'google')).toMatchObject({ status: 'skipped', reason: 'not_connected', next: { argv: ['gbrain', 'google', 'setup'] } });
    const s = stage(r, 'sessions');
    expect(s.status).toBe('offered');
    const id = (s.detail as { decision_id: string }).decision_id;
    expect(s.next!.argv).toEqual(['gbrain', 'onboard', '--propose', '--history-decision', id]);
    expect((s.detail as { sessions: number }).sessions).toBeGreaterThan(0);
    expect(await archivedPages(engine)).toHaveLength(0);
    expect(stage(r, 'proposals').status).toBe('done');
    expect(typeof r.list_id).toBe('string');
  }, 120_000);

  test('a pending decision imports the previewed sessions once; a second use reports it already answered', async () => {
    const dir = await fresh();
    const offered = await run(await opts(dir));
    const id = (stage(offered, 'sessions').detail as { decision_id: string }).decision_id;
    const r = await run(await opts(dir, { history: { mode: 'decision', decisionId: id } }));
    const s = stage(r, 'sessions');
    expect(s.status).toBe('done');
    expect((s.detail as { sessions_imported: number }).sessions_imported).toBeGreaterThan(0);
    const pages = (await archivedPages(engine)).length;
    expect(pages).toBeGreaterThan(0);
    const again = await run(await opts(dir, { history: { mode: 'decision', decisionId: id } }));
    expect(stage(again, 'sessions')).toMatchObject({ status: 'done', reason: 'already_answered' });
    expect(await archivedPages(engine)).toHaveLength(pages);
  }, 120_000);

  test('an expired decision imports nothing and offers a new preview', async () => {
    const dir = await fresh();
    const offered = await run(await opts(dir));
    const id = (stage(offered, 'sessions').detail as { decision_id: string }).decision_id;
    const r = await run(await opts(dir, { history: { mode: 'decision', decisionId: id }, now: new Date(NOW.getTime() + 25 * 3_600_000) }));
    const s = stage(r, 'sessions');
    expect(s).toMatchObject({ status: 'offered', reason: 'decision_expired' });
    expect((s.detail as { decision_id: string }).decision_id).not.toBe(id);
    expect(await archivedPages(engine)).toHaveLength(0);
  }, 120_000);

  test('--import-history and a yes at the prompt import now; a no at the prompt only offers', async () => {
    let dir = await fresh();
    const now = await run(await opts(dir, { history: { mode: 'now' } }));
    expect(stage(now, 'sessions').status).toBe('done');
    expect((await archivedPages(engine)).length).toBeGreaterThan(0);
    dir = await fresh();
    const asked: number[] = [];
    const no = await run(await opts(dir, { confirm: async p => { asked.push(p.sessions); return false; } }));
    expect(stage(no, 'sessions').status).toBe('offered');
    expect(asked).toHaveLength(1);
    expect(await archivedPages(engine)).toHaveLength(0);
    const yes = await run(await opts(dir, { confirm: async () => true }));
    expect(stage(yes, 'sessions').status).toBe('done');
    expect((await archivedPages(engine)).length).toBeGreaterThan(0);
  }, 180_000);

  test('--no-ingest brings nothing in and stores no decision; a shared brain never imports sessions', async () => {
    let dir = await fresh();
    const r = await run(await opts(dir, { ingest: false }));
    expect([stage(r, 'google').reason, stage(r, 'sessions').reason]).toEqual(['no_ingest', 'no_ingest']);
    expect(await engine.getConfig(ONBOARD_IMPORT_KEY)).toBeNull();
    dir = await fresh();
    await addMember(engine, 'alice-example');
    await addMember(engine, 'bob-example');
    const shared = await run(await opts(dir, { history: { mode: 'now' } }));
    expect(stage(shared, 'sessions')).toMatchObject({ status: 'skipped', reason: 'shared_brain' });
    expect(await archivedPages(engine)).toHaveLength(0);
  }, 120_000);

  test('Google: a sync runs without embedding; busy is skipped; a failure with nothing to rank exits 1', async () => {
    const dir = await fresh();
    const empty = tmp('onboard-propose-none-');
    await addGoogle(tmp('onboard-propose-google-'));
    const calls: Array<Record<string, unknown>> = [];
    const ok = await run(await opts(empty, { sync: async (_e, o) => { calls.push(o as Record<string, unknown>); return { status: 'synced', added: 2, modified: 0 } as never; } }));
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ sourceId: 'mail', noEmbed: true });
    expect(stage(ok, 'google').status).toBe('done');
    expect(ok.coverage).toEqual([{ source_id: 'mail', gmail: { state: 'not_started' }, calendar: { state: 'not_started' }, threads_active: 0 }]);
    const busy = await run(await opts(empty, { sync: async () => { throw new SyncLockBusyError('busy', syncLockId('mail')); } }));
    expect(stage(busy, 'google')).toMatchObject({ status: 'skipped', reason: 'sync_running', next: { argv: ['gbrain', 'sync', 'status', '--source', 'mail', '--json'] } });
    expect(busy.exit).toBe(0);
    const failed = await run(await opts(empty, { sync: async () => { throw new Error('Quota exceeded (429)'); } }));
    expect(stage(failed, 'google')).toMatchObject({ status: 'failed', code: 'onboard_ingest_google_failed', reason: 'quota' });
    expect(failed.degraded).toContain('google_failed');
    expect(failed.proposals.jobs).toHaveLength(0);
    expect(failed).toMatchObject({ exit: 1, code: 'onboard_propose_ingest_failed' });
    expect(dir).toBeTruthy();
  }, 120_000);

  test('Google: one busy source while another synced is partial, and a source whose config does not parse is passed over', async () => {
    await fresh();
    const empty = tmp('onboard-propose-none-');
    await addGoogle(tmp('onboard-propose-google-'));
    await engine.executeRaw(`INSERT INTO sources (id, name, local_path, config) VALUES ('mail-b', 'mail-b', $1, $2::jsonb)`, [tmp('onboard-propose-google-b-'), JSON.stringify({ kind: 'google' })]);
    const busyOne = await run(await opts(empty, { sync: async (_e, o) => { if ((o as { sourceId: string }).sourceId === 'mail') throw new SyncLockBusyError('busy', syncLockId('mail')); return { status: 'synced', added: 1, modified: 0 } as never; } }));
    expect(stage(busyOne, 'google')).toMatchObject({ status: 'partial', reason: 'sync_running', next: { argv: ['gbrain', 'sync', '--source', 'mail'] } });
    expect(busyOne.degraded).toContain('google_partial');
    const raw = engine.executeRaw.bind(engine);
    const spy = spyOn(engine, 'executeRaw').mockImplementation((async (sql: string, params?: unknown[]) => {
      const rows = await raw(sql, params as never);
      return sql.startsWith('SELECT id, incarnation, local_path, config FROM sources') ? [...rows, { id: 'zz-bad', incarnation: 'x', local_path: null, config: '{not json' }] : rows;
    }) as never);
    const calls: string[] = [];
    try {
      const r = await run(await opts(empty, { sync: async (_e, o) => { calls.push((o as { sourceId: string }).sourceId); return { status: 'synced', added: 1, modified: 0 } as never; } }));
      expect(stage(r, 'google').status).toBe('done');
      expect(calls).toEqual(['mail', 'mail-b']);
    } finally { spy.mockRestore(); }
  }, 120_000);

  test('a partial session import names a retry that keeps --days and --history-dir', async () => {
    const dir = await fresh();
    const spy = spyOn(historyImport, 'runOnboardImport').mockImplementation((async () => ({ status: 'partial', sessions_imported: 1, days_written: 1, days_accepted: 0, from: '2026-11-07', to: '2026-11-20', receipts: [] })) as never);
    try {
      const r = await run(await opts(dir, { days: 14, history: { mode: 'now' } }));
      expect(stage(r, 'sessions')).toMatchObject({ status: 'partial', next: { argv: ['gbrain', 'onboard', '--propose', '--import-history', '--days', '14', '--history-dir', dir] } });
    } finally { spy.mockRestore(); }
  }, 120_000);

  test('a managed Google sync whose source lease is held reports sync_running, not a failure', async () => {
    await fresh();
    await addGoogle(tmp('onboard-propose-google-'));
    const r = await run(await opts(tmp('onboard-propose-none-'), { sync: async () => { throw new LockUnavailableError('gbrain-sync:mail'); } }));
    expect(stage(r, 'google')).toMatchObject({ status: 'skipped', reason: 'sync_running' });
    expect(r.exit).toBe(0);
  }, 120_000);

  test('a held lock other than the source\'s own sync lease is a failure, not sync_running', async () => {
    await fresh();
    await addGoogle(tmp('onboard-propose-google-'));
    const r = await run(await opts(tmp('onboard-propose-none-'), { sync: async () => { throw new LockUnavailableError('gbrain-cycle'); } }));
    expect(stage(r, 'google')).toMatchObject({ status: 'failed' });
    const wrapped = await run(await opts(tmp('onboard-propose-none-'), { sync: async () => { throw new SyncLockBusyError('busy', 'gbrain-cycle'); } }));
    expect(stage(wrapped, 'google')).toMatchObject({ status: 'failed' });
  }, 120_000);

  test('a partial import from a decision names a retry with the decision\'s own window and history folder', async () => {
    const dir = await fresh();
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '1');
    const a = await run(await opts(dir, { days: 14 }));
    const id = (stage(a, 'sessions').detail as { decision_id: string }).decision_id;
    const r = await run(await opts(dir, { days: 7, dir: undefined, history: { mode: 'decision', decisionId: id } }));
    expect(stage(r, 'sessions')).toMatchObject({ status: 'partial', next: { argv: ['gbrain', 'onboard', '--propose', '--import-history', '--days', '14', '--history-dir', dir] } });
  }, 120_000);

  test('a conversation with one day written and an older day left for the next run is partial, not done', async () => {
    await fresh();
    const dir = tmp('onboard-propose-two-day-');
    writeClaudeSession(join(dir, 'claude-code'), { sessionId: 'sess-two-day', project: 'acme-example-web', turns: [
      ['user', daysAgo(NOW, 2, 9), 'The acme-example-web build is slow, can you look?'],
      ['assistant', daysAgo(NOW, 2, 9, 5), 'We decided to cache the dependency step.'],
      ['user', daysAgo(NOW, 1, 9), 'Picking the build work back up.'],
      ['assistant', daysAgo(NOW, 1, 9, 5), 'We decided to split the test job in two.'],
    ] });
    await engine.setConfig(ARCHIVE_BACKFILL_CAP_KEY, '1');
    const r = await run(await opts(dir, { history: { mode: 'now' } }));
    expect(stage(r, 'sessions').status).toBe('partial');
    expect((stage(r, 'sessions').detail as { sessions_imported: number }).sessions_imported).toBe(1);
  }, 120_000);

  test('coverage reads the cursor state and counts distinct active mail threads', async () => {
    await fresh();
    const gdir = tmp('onboard-propose-cov-');
    await addGoogle(gdir, { gmail_backfill_done: true, gmail_backfill_cutoff_ms: Date.parse('2026-10-21T00:00:00Z'), calendar_sync_token: 'tok' });
    await addMail('mail/t1-a', 't1', daysAgo(NOW, 1));
    await addMail('mail/t1-b', 't1', daysAgo(NOW, 2));
    await addMail('mail/t2', 't2', daysAgo(NOW, 3));
    await addMail('mail/old', 't3', daysAgo(NOW, 30));
    const source = { id: 'mail', incarnation: '0', local_path: gdir, config: { kind: 'google', dir: gdir } };
    const since = new Date(NOW.getTime() - 7 * 86_400_000);
    expect(await googleCoverage(engine, source, since)).toEqual({ source_id: 'mail', gmail: { state: 'complete', oldest: '2026-10-21T00:00:00.000Z' }, calendar: { state: 'complete' }, threads_active: 2 });
    writeFileSync(join(gdir, '.google-source.json'), JSON.stringify({ gmail_backfill_done: false, gmail_backfill_floor_ms: Date.parse('2026-11-10T00:00:00Z'), calendar_unreadable: { code: 'calendar_unreadable' } }));
    expect(await googleCoverage(engine, source, since)).toMatchObject({ gmail: { state: 'running', oldest: '2026-11-10T00:00:00.000Z' }, calendar: { state: 'unreadable' } });
  }, 60_000);


  test('a stage that fails unexpectedly (a busy archive lock) is reported in place and the jobs still rank', async () => {
    const dir = await fresh();
    const spy = spyOn(archive, 'runTranscriptArchive').mockImplementation((() => Promise.reject(Object.assign(new Error('archive busy'), { code: 'archive_run_busy' }))) as never);
    try {
      const r = await run(await opts(dir, { history: { mode: 'now' } }));
      expect(stage(r, 'sessions')).toMatchObject({ status: 'failed', code: 'archive_run_busy' });
      expect(stage(r, 'proposals').status).toBe('done');
      expect(r.degraded).toContain('sessions_failed');
    } finally { spy.mockRestore(); }
  }, 120_000);

  test('a brain that serves several people or a mounted brain never imports sessions', async () => {
    let dir = await fresh();
    await engine.setConfig('access.serves', 'several');
    const several = await run(await opts(dir, { history: { mode: 'now' } }));
    expect(stage(several, 'sessions')).toMatchObject({ status: 'skipped', reason: 'member_bound' });
    dir = await fresh();
    const mounted = await run(await opts(dir, { history: { mode: 'now' }, brainId: 'team-a' }));
    expect(stage(mounted, 'sessions')).toMatchObject({ status: 'skipped', reason: 'team_brain' });
    expect(await archivedPages(engine)).toHaveLength(0);
  }, 120_000);

  test('a slow yes at the prompt still imports: the wait is not import time', async () => {
    const dir = await fresh();
    const r = await run(await opts(dir, { budgetMs: 12_000, confirm: async () => { await Bun.sleep(9_000); return true; } }));
    expect(stage(r, 'sessions').status).toBe('done');
    expect((stage(r, 'sessions').detail as { sessions_imported: number }).sessions_imported).toBeGreaterThan(0);
  }, 120_000);

  test('a replaced decision, or one whose files are gone, imports nothing and offers a new preview', async () => {
    let dir = await fresh();
    const a = await run(await opts(dir));
    const oldId = (stage(a, 'sessions').detail as { decision_id: string }).decision_id;
    await run(await opts(dir));
    const replaced = await run(await opts(dir, { history: { mode: 'decision', decisionId: oldId } }));
    expect(stage(replaced, 'sessions')).toMatchObject({ status: 'offered', reason: 'decision_unavailable' });
    expect(await archivedPages(engine)).toHaveLength(0);
    dir = await fresh();
    const b = await run(await opts(dir));
    const id = (stage(b, 'sessions').detail as { decision_id: string }).decision_id;
    rmSync(dir, { recursive: true, force: true });
    const gone = await run(await opts(dir, { history: { mode: 'decision', decisionId: id } }));
    expect(stage(gone, 'sessions')).toMatchObject({ status: 'skipped', reason: 'nothing_found' });
    expect(await archivedPages(engine)).toHaveLength(0);
  }, 120_000);

  test('a decision another run is still importing reports pending, not done', async () => {
    const dir = await fresh();
    const a = await run(await opts(dir));
    const id = (stage(a, 'sessions').detail as { decision_id: string }).decision_id;
    const rec = JSON.parse((await engine.getConfig(ONBOARD_IMPORT_KEY))!);
    rec.pending.consumed_at = NOW.toISOString();
    await engine.setConfig(ONBOARD_IMPORT_KEY, JSON.stringify(rec));
    const r = await run(await opts(dir, { history: { mode: 'decision', decisionId: id } }));
    expect(stage(r, 'sessions')).toMatchObject({ status: 'pending', reason: 'import_running' });
    expect(r.exit).toBe(10);
    expect(await archivedPages(engine)).toHaveLength(0);
  }, 120_000);

  test('the CLI refuses contradicting flags with exit 2 and prints the JSON envelope', async () => {
    const dir = await fresh();
    const exit = spyOn(process, 'exit').mockImplementation(((c?: number) => { throw new Error('exit ' + c); }) as never);
    const err = spyOn(process.stderr, 'write').mockImplementation(() => true);
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      for (const args of [['--days', '0'], ['--days', '31'], ['--check'], ['--no-ingest', '--import-history'], ['--import-history', '--history-decision', 'abcdef12'], ['--no-usd', '--hourly-usd', '100'], ['--history-decision', 'nope!'], ['--budget-ms', '5'], ['--history-dir', 'relative/sessions']]) {
        await expect(inHome(() => runCli(engine, ['--propose', ...args]))).rejects.toThrow('exit 2');
      }
      log.mockClear();
      await inHome(() => runCli(engine, ['--propose', '--no-ingest', '--json', '--history-dir', dir]));
      const out = JSON.parse(String(log.mock.calls.at(-1)![0]));
      expect(out).toMatchObject({ schema: 'gbrain.onboard_propose', schema_version: 1, exit: 0 });
      expect(out.stages.map((s: { name: string; status: string }) => s.name + ':' + s.status)).toEqual(['google:skipped', 'sessions:skipped', 'proposals:done']);
    } finally { exit.mockRestore(); err.mockRestore(); log.mockRestore(); }
  }, 60_000);
});
