/**
 * A Claude Code or Codex session file over 50 MiB is saved whole. Before, the archive skipped the Claude Code one and
 * left out what lay between the head and the newest 50 MiB of the Codex one, without an error. The files are read in
 * pieces, so a long one takes no more memory; a day saved with a gap gets its missing messages in place; and a brain
 * whose backfill already finished goes over its old long sessions once. Synthetic sessions. PGLite, and Postgres when
 * DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, utimesSync, writeFileSync, writeSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkTranscriptArchiveFreshness } from '../src/commands/doctor/checks/transcript-archive.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_BACKFILL_STATE_KEY, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { TRANSCRIPT_JSONL_HARD_CAP } from '../src/core/transcripts/types.ts';
import { jsonlLines } from '../src/libraries/transcript-side-reads.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

setDefaultTimeout(120_000);

type Harness = 'claude-code' | 'codex';
const NOW = new Date('2026-11-10T09:00:00Z');
const MIB = 'x'.repeat(1024 * 1024);
const SAID = ['the first request, café', 'the request in the middle, größer', 'the last request, 終'];

let root: string;
beforeAll(() => { root = mkdtempSync(join(tmpdir(), 'archive-long-')); });
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A session file with SAID at its start, after `before` MiB of tool output, and at its end, after `after` MiB more. */
function longSession(dir: string, harness: Harness, id: string, day: string, before: number, after: number): string {
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `rollout-${id}.jsonl`);
  let second = 0;
  const at = () => `${day}T08:${String(Math.floor(second / 60)).padStart(2, '0')}:${String(second++ % 60).padStart(2, '0')}.000Z`;
  const said = (text: string) => harness === 'claude-code'
    ? { type: 'user', sessionId: id, timestamp: at(), message: { role: 'user', content: text } }
    : { type: 'event_msg', timestamp: at(), payload: { type: 'user_message', message: text } };
  const output = (n: number) => harness === 'claude-code'
    ? { type: 'progress', sessionId: id, timestamp: at(), n, data: MIB }
    : { type: 'response_item', timestamp: at(), payload: { type: 'function_call_output', call_id: 'c' + n, output: MIB } };
  const fd = openSync(path, 'w');
  try {
    const write = (record: unknown) => writeSync(fd, JSON.stringify(record) + '\n');
    if (harness === 'codex') write({ type: 'session_meta', timestamp: at(), payload: { id, timestamp: `${day}T08:00:00.000Z`, cwd: '/repo', cli_version: '0.154.0' } });
    write(said(SAID[0]!));
    for (let n = 0; n < before; n++) write(output(n));
    write(said(SAID[1]!));
    for (let n = 0; n < after; n++) write(output(before + n));
    write(said(SAID[2]!));
  } finally {
    closeSync(fd);
  }
  utimesSync(path, new Date(), new Date(`${day}T09:00:00.000Z`));
  return path;
}

const occurrences = (text: string, part: string) => text.split(part).length - 1;

test('the pieces of a file give the lines a whole read gives', () => {
  const path = join(root, 'lines.jsonl');
  // Two- and three-byte characters lie across the 1 MiB pieces, one line spans several pieces, and the last has no newline.
  const text = 'aé'.repeat(400_000) + '\n\n' + 'x終'.repeat(900_000) + '\r\n' + Array.from({ length: 5_000 }, (_, i) => `line ${i} é終`).join('\n');
  writeFileSync(path, text);
  expect([...jsonlLines(path)]).toEqual(text.split('\n'));
  const bytes = Buffer.from(text);
  expect([...jsonlLines(path, 10, 2_000_000)]).toEqual(bytes.subarray(10, 2_000_000).toString('utf8').split('\n'));
  expect([...jsonlLines(path, 0, 0)]).toEqual(['']);
});

test('a session of 300 MiB is parsed in a small part of that memory', () => {
  const path = longSession(join(root, 'memory'), 'claude-code', 'memory', '2026-11-10', 150, 150);
  const run = Bun.spawnSync([process.execPath, '-e', `
    import { claudeCodeAdapter } from ${JSON.stringify(join(import.meta.dir, '../src/core/transcripts/claude-code.ts'))};
    let messages = 0;
    for await (const s of claudeCodeAdapter.parse(${JSON.stringify(path)})) messages += s.messages.length;
    // On Linux maxRSS starts at the size of the process that spawned this one; VmHWM counts only this one.
    const mib = process.platform === 'linux'
      ? Number(/VmHWM:\\s+(\\d+)/.exec(await Bun.file('/proc/self/status').text())[1]) / 1024
      : process.resourceUsage().maxRSS / 1024 / 1024;
    console.log(JSON.stringify({ messages, mib }));
  `]);
  const { messages, mib } = JSON.parse(run.stdout.toString()) as { messages: number; mib: number };
  rmSync(path);
  expect(messages).toBe(3);
  expect(mib).toBeLessThan(250);
});

for (const backend of testBackends()) describe(`sessions over 50 MiB (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
  });
  afterAll(async () => { await close(); });
  beforeEach(async () => {
    for (const sql of ['DELETE FROM pages', "DELETE FROM config WHERE key LIKE 'transcripts.%'"]) await engine.executeRaw(sql);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await engine.setConfig('brain.audience', 'personal');
    await setArchiveEnabled(engine, true);
    dir = mkdtempSync(join(root, 'sessions-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });
  const readers = () => (['claude-code', 'codex'] as const).map(h => fileReader({ format: h, root: join(dir, h), extension: '.jsonl' }));
  const conversations = async () => (await archivedPages(engine)).filter(p => !p.slug.startsWith('conversations/days/'));
  const ids = async (harness: Harness) => (await readArchiveLedger(engine, 'conversations')).filter(e => e.harness === harness).flatMap(e => e.ids ?? []);

  for (const harness of ['claude-code', 'codex'] as const) test(`${harness}: everything said in the session is saved, and nothing is reported missing`, async () => {
    longSession(join(dir, harness), harness, 'long', '2026-11-10', 5, 52);
    const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers() });
    expect(run).toMatchObject({ written: 1, errors: [] });
    expect(run.unread).toBeUndefined();
    const pages = await conversations();
    expect(pages).toHaveLength(1);
    for (const text of SAID) expect(occurrences(pages[0]!.body, text)).toBe(1);
    const doctor = await checkTranscriptArchiveFreshness(engine, { readers: readers(), nowMs: NOW.getTime() });
    expect(doctor.message).not.toContain('missing or incomplete');
  });

  test('a cap raised for a Hermes store limits no session file', async () => {
    longSession(join(dir, 'claude-code'), 'claude-code', 'long', '2026-11-10', 5, 52);
    const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers(), maxBytes: 55 * 1024 * 1024 });
    expect(run).toMatchObject({ written: 1, errors: [] });
  });

  test('codex: a day saved with a gap gets the missing messages on the same page, and keeps every message ID', async () => {
    longSession(join(dir, 'codex'), 'codex', 'long', '2026-11-10', 5, 52);
    // One byte under the old limit reads the head and the newest part, as every release before did.
    await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers(), maxBytes: TRANSCRIPT_JSONL_HARD_CAP - 1 });
    const [cut] = await conversations();
    const savedIds = await ids('codex');
    expect(cut!.body).not.toContain(SAID[1]!);
    expect(savedIds).toHaveLength(2);

    await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers() });
    const pages = await conversations();
    expect(pages.map(p => p.slug)).toEqual([cut!.slug]);
    for (const text of SAID) expect(occurrences(pages[0]!.body, text)).toBe(1);
    expect(await ids('codex')).toEqual([savedIds[0]!, expect.any(String), savedIds[1]!]);
  });

  test('codex: importing the file again without a limit adds what an import with one left out', async () => {
    const path = longSession(join(dir, 'codex'), 'codex', 'imported', '2026-11-10', 1, 1);
    const ingest = (maxBytes?: number) => runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(maxBytes ? { maxBytes } : {}) });
    const imported = async () => (await engine.executeRaw<{ slug: string; compiled_truth: string }>("SELECT slug, compiled_truth FROM pages WHERE source_id = 'default' AND deleted_at IS NULL"));
    expect((await ingest(300_000)).truncatedFiles).toBe(1);
    const [before] = await imported();
    expect(before!.compiled_truth).not.toContain(SAID[1]!);
    expect((await ingest()).truncatedFiles).toBe(0);
    const pages = await imported();
    expect(pages.map(p => p.slug)).toEqual([before!.slug]);
    for (const text of SAID) expect(occurrences(pages[0]!.compiled_truth, text)).toBe(1);
  });

  test('upkeep reads old long sessions once more on a brain whose backfill had finished', async () => {
    longSession(join(dir, 'claude-code'), 'claude-code', 'old-long', '2026-09-01', 5, 52);
    longSession(join(dir, 'claude-code'), 'claude-code', 'old-short', '2026-09-02', 0, 0);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-01T00:00:00.000Z' }));
    const pass = (at: string) => runArchiveMaintenance(engine, { runner: 'test', now: new Date(at), readers: readers() });

    expect((await pass('2026-11-10T09:00:00Z')).record).toMatchObject({ status: 'ok', backfill: { written: 1, done: true } });
    // The short session is one the finished backfill already covered: this pass doesn't read it again.
    const pages = await conversations();
    expect(pages.map(p => p.slug.split('/').slice(1, 3))).toEqual([['claude-code', '2026-09-01']]);
    for (const text of SAID) expect(pages[0]!.body).toContain(text);

    expect((await pass('2026-11-11T09:00:00Z')).record!.backfill).toBeUndefined();

    // The next machine that shares this brain has session files of its own.
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, long_files: ['another-machine'], at: '2026-11-11T09:00:00.000Z' }));
    expect((await pass('2026-11-12T09:00:00Z')).record!.backfill).toMatchObject({ done: true });
    expect(JSON.parse((await engine.getConfig(ARCHIVE_BACKFILL_STATE_KEY))!).long_files).toEqual(['another-machine', hostname()]);
  });

  test('upkeep tries an old long session again that it could not read, and doctor says so until then', async () => {
    longSession(join(dir, 'claude-code'), 'claude-code', 'old-long', '2026-09-01', 5, 52);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-01T00:00:00.000Z' }));
    // Stands for a file that can't be opened: tests can run as root, who ignores file permissions.
    let blocked = true;
    const read = readers().map(r => ({ ...r, scan: (opts: Parameters<NonNullable<typeof r.scan>>[0]) => blocked && opts.longFilesOnly && r.harness === 'claude-code'
      ? (async function* () { opts.onUnread?.('skipped'); })() : r.scan!(opts) }));
    const pass = (at: string) => runArchiveMaintenance(engine, { runner: 'test', now: new Date(at), readers: read });
    const doctor = async (at: string) => (await checkTranscriptArchiveFreshness(engine, { readers: read, nowMs: Date.parse(at) })).message;

    await pass('2026-11-10T09:00:00Z');
    expect(await conversations()).toEqual([]);
    expect(await doctor('2026-11-10T09:00:00Z')).toContain('claude-code: 1 session is missing or incomplete');
    blocked = false;
    expect((await pass('2026-11-11T09:00:00Z')).record!.backfill).toMatchObject({ written: 1, done: true });
    const [page] = await conversations();
    for (const text of SAID) expect(page!.body).toContain(text);
    expect(await doctor('2026-11-11T09:00:00Z')).not.toContain('missing or incomplete');
  });

  describe('codex: the same text twice, with the old cut between the two', () => {
    const line = (time: string, type: string, payload: object) => JSON.stringify({ type, timestamp: `2026-11-${time}.000Z`, payload }) + '\n';
    const user = (time: string, message: string) => line(time, 'event_msg', { type: 'user_message', message });
    const item = (time: string, text: string) => line(time, 'event_msg', { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text }] } });
    const answer = (time: string, text: string) => line(time, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
    const output = (time: string) => line(time, 'response_item', { type: 'function_call_output', call_id: time, output: 'x'.repeat(100_000) });
    const start = line('08T08:00:00', 'session_meta', { id: 'twice', timestamp: '2026-11-08T08:00:00.000Z', cwd: '/repo', cli_version: '0.153.0' });
    const archive = async (text: string, maxBytes?: number) => {
      mkdirSync(join(dir, 'codex'), { recursive: true });
      writeFileSync(join(dir, 'codex', 'rollout-twice.jsonl'), text);
      const run = await runTranscriptArchive(engine, { mode: 'run', now: NOW, readers: readers(), ...(maxBytes ? { maxBytes } : {}) });
      expect(run.errors).toEqual([]);
      return Object.fromEntries((await conversations()).map(p => [p.slug.split('/')[2]!, p.body]));
    };

    test('one message recorded in both shapes does not keep the gap', async () => {
      const day = (time: string) => `10T08:00:${time}`;
      const pasted = line(day('05'), 'event_msg', { type: 'user_message', message: 'Go on.', images: ['x'.repeat(50_000)] });
      const text = start + user(day('01'), 'Start the audit.') + output(day('02')) + answer(day('04'), 'Audit started.')
        + pasted + item(day('05'), 'Go on.') + line(day('06'), 'response_item', { type: 'reasoning', text: 'x'.repeat(70_000) }) + answer(day('09'), 'Audit finished.');
      const cut = (await archive(text, 120_000))['2026-11-10']!;
      expect(cut).toContain('Go on.');
      expect(cut).not.toContain('Audit started.');
      const page = (await archive(text + user(day('10'), 'Send me the summary.')))['2026-11-10']!;
      for (const part of ['Start the audit.', 'Audit started.', 'Go on.', 'Audit finished.', 'Send me the summary.']) expect(occurrences(page, part)).toBe(1);
    });

    for (const [shape, again] of [['the same', user], ['the other', item]] as const) test(`two requests with the same words are both kept, each on its day (second one in ${shape} record shape)`, async () => {
      const text = start + user('08T08:00:01', 'Retry the sync.') + output('08T08:00:02') + line('08T08:00:03', 'event_msg', { type: 'turn_aborted', reason: 'interrupted' }) + output('09T08:00:00')
        + line('10T08:00:00', 'event_msg', { type: 'task_started', turn_id: 'turn-2' }) + again('10T08:00:01', 'Retry the sync.') + answer('10T08:00:02', 'Synced.');
      expect((await archive(text, 120_000))['2026-11-10']).toContain('Retry the sync.');
      const pages = await archive(text);
      expect(pages['2026-11-08']).toContain('Retry the sync.');
      expect(pages['2026-11-10']).toContain('Retry the sync.');
    });
  });

  test('a harness the time budget left out is read first by the next run', async () => {
    longSession(join(dir, 'claude-code'), 'claude-code', 'large', '2026-11-10', 1, 1);
    longSession(join(dir, 'codex'), 'codex', 'small', '2026-11-10', 0, 0);
    // A third harness: this one's files are read under another reader name.
    longSession(join(dir, 'third'), 'claude-code', 'third', '2026-11-10', 0, 0);
    const third = fileReader({ format: 'claude-code', root: join(dir, 'third'), extension: '.jsonl' });
    const all = () => [...readers(), { ...third, name: 'third-files' }];
    const pass = async (at: string) => {
      await runArchiveMaintenance(engine, { runner: 'test', now: new Date(at), readers: all(), budgetMs: 0 });
      return (await conversations()).length;
    };
    expect(await pass('2026-11-10T09:00:00Z')).toBe(1);
    expect(await pass('2026-11-10T16:00:00Z')).toBe(2);
    expect(await pass('2026-11-10T23:00:00Z')).toBe(3);
  });

  test('neither recent work nor another harness keeps old long sessions waiting for good', async () => {
    longSession(join(dir, 'claude-code'), 'claude-code', 'recent', '2026-11-10', 0, 0);
    longSession(join(dir, 'claude-code'), 'claude-code', 'old-long', '2026-09-01', 5, 52);
    longSession(join(dir, 'codex'), 'codex', 'old-long', '2026-09-02', 5, 52);
    await engine.setConfig(ARCHIVE_BACKFILL_STATE_KEY, JSON.stringify({ done: true, at: '2026-10-01T00:00:00.000Z' }));
    for (const day of ['10', '11', '12', '13']) await runArchiveMaintenance(engine, { runner: 'test', now: new Date(`2026-11-${day}T09:00:00Z`), readers: readers(), budgetMs: 0 });
    expect((await conversations()).map(p => p.slug.split('/').slice(1, 3).join(' ')).sort()).toEqual(['claude-code 2026-09-01', 'claude-code 2026-11-10', 'codex 2026-09-02']);
  });

  test('a folder that could not be opened counts as unread', async () => {
    mkdirSync(join(dir, 'claude-code'), { recursive: true });
    const locked = join(dir, 'claude-code', 'locked');
    longSession(locked, 'claude-code', 'old-long', '2026-09-01', 5, 52);
    chmodSync(locked, 0o000);
    try {
      const unread: string[] = [];
      for await (const _ of readers()[0]!.scan!({ dayOf: t => t.slice(0, 10), longFilesOnly: true, onUnread: kind => { unread.push(kind); } })) { /* counted below */ }
      // Root can open every folder.
      expect(unread).toEqual(process.getuid?.() === 0 ? [] : ['skipped']);
    } finally {
      chmodSync(locked, 0o755);
    }
  });
});
