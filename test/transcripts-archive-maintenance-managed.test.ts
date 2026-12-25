/**
 * GST-2768 PR 3: the maintenance pass archives a writer-claimed (managed) brain through the write coordinator, the way
 * put_page does: each day page is a put_page write request (submitPageMutation) under the trusted-local identity the
 * CLI's `gbrain transcripts archive run` uses (principal local_cli). This process is the writer owner (PGLite: its own
 * full consumer publishes), so the wait is the owner's own path; a pass called inside a coordinated write (the owner
 * publishing) submits nothing. The coordinator wait counts against the pass's time budget, and a write the coordinator
 * accepted but has not published yet counts as accepted and is not written again. Synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer, startPersistenceConsumer, stopPersistenceConsumer } from '../src/core/persistence/service.ts';
import { readLocalWriter, registerLocalWriter } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { cancelWriteRequest } from '../src/core/persistence/control.ts';
import { addMember } from '../src/core/access/members.ts';
import { setOwner } from '../src/core/access/owner.ts';
import { makeContext } from '../src/cli/main.ts';
import { operationsByName } from '../src/core/operations.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { ARCHIVE_MAINTENANCE_FLOOR_KEY, readArchiveMaintenance, runArchiveMaintenance } from '../src/core/transcripts/archive-maintenance.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { withEnv } from './helpers/with-env.ts';
import { waitFor } from './helpers/wait-for.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

const NOW = new Date('2026-11-10T09:00:00Z');
let engine: PGLiteEngine;
let dir: string;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);

afterAll(async () => {
  await disposePersistenceConsumer(engine);
  await engine.disconnect();
});

beforeEach(async () => {
  await stopPersistenceConsumer(engine);
  await disposePersistenceConsumer(engine);
  await resetPgliteState(engine);
  dir = mkdtempSync(join(tmpdir(), 'gb-managed-archive-maint-'));
  await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
  await engine.setConfig(ARCHIVE_MAINTENANCE_FLOOR_KEY, '0');
  await setArchiveEnabled(engine, true);
  await engine.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
  await withEnv({ GBRAIN_HOME: dir }, () => registerLocalWriter(engine, 'cli'));
  return () => rmSync(dir, { recursive: true, force: true });
});

const sessions = (n: number) => [staticReader('codex', Array.from({ length: n }, (_, i) =>
  conversation('codex', 'rollout-managed-maint-' + i, [['user', '2026-11-10T08:0' + i + ':00.000Z', 'managed question ' + i]])))];

const pass = (n: number, extra: { budgetMs?: number } = {}) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
  () => runArchiveMaintenance(engine, { runner: 'test', now: NOW, readers: sessions(n), ...extra }));

const requests = () => engine.executeRaw<{ slug: string; state: string; principal_kind: string; principal_id: string }>(
  "SELECT slug, state, principal_kind, principal_id FROM persistence_requests WHERE operation = 'put_page' ORDER BY slug");

/** The coordinator stops publishing, from the start or once `when` says so: this process's consumer ticks do nothing until restored. */
function stallCoordinator(when?: () => Promise<boolean>): () => void {
  const consumer = startPersistenceConsumer(engine, { engine: 'pglite' }) as unknown as { doTick(): Promise<void> };
  const tick = consumer.doTick.bind(consumer);
  consumer.doTick = async () => { if (when && !await when()) await tick(); };
  return () => { delete (consumer as { doTick?: unknown }).doTick; (consumer as unknown as { wake(now: boolean): void }).wake(true); };
}

describe('the maintenance pass on a writer-claimed brain', () => {
  test('writes day pages as put_page write requests under the CLI\'s local identity (local_cli), published by this process\'s own consumer', async () => {
    const outcome = await pass(1);
    expect(outcome.status).toBe('ran');
    expect(outcome.record).toMatchObject({ status: 'ok', written: 1, errors: [] });
    const pages = await archivedPages(engine);
    expect(pages.some(p => p.slug.startsWith('conversations/codex/2026-11-10/'))).toBe(true);
    const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
    const rows = await requests();
    expect(rows.length).toBe(pages.length);
    for (const row of rows) expect(row).toMatchObject({ state: 'committed', principal_kind: 'local_cli', principal_id: cli.id });
  }, 120_000);

  test('a pass called inside a coordinated write (the owner publishing) submits nothing and records archive_inside_publication', async () => {
    const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
    const outcome = await withCoordinatedWrite(engine, ['conversations'], () => pass(1), { requestId: null, principal: { kind: 'local_cli', id: cli.id } });
    expect(outcome).toMatchObject({ status: 'skipped', code: 'archive_inside_publication' });
    expect(await requests()).toEqual([]);
    expect((await readArchiveMaintenance(engine))?.code).toBe('archive_inside_publication');
  }, 60_000);

  test('a slow coordinator stops the pass at its time budget: the coordinator wait counts against ARCHIVE_MAINTENANCE_BUDGET_MS', async () => {
    const restore = stallCoordinator();
    try {
      const started = performance.now();
      const outcome = await pass(6, { budgetMs: 1_500 });
      expect(performance.now() - started).toBeLessThan(15_000);
      expect(outcome.record?.stopped_at_deadline).toBe(true);
      expect(outcome.record?.status).not.toBe('failed');
      expect((await requests()).length).toBeLessThan(6);
    } finally { restore(); }
  }, 240_000);

  test('a write the coordinator accepted but has not published counts as accepted, not failed, and the next pass does not write that day again', async () => {
    const restore = stallCoordinator();
    let first;
    try { first = await pass(1, { budgetMs: 1_500 }); } finally { restore(); }
    expect(first.record).toMatchObject({ status: 'ok', errors: [] });
    expect(first.record?.accepted).toBeGreaterThanOrEqual(1);
    const submitted = (await requests()).length;
    expect(submitted).toBeGreaterThanOrEqual(1);
    await waitFor(async () => (await requests()).every(r => r.state === 'committed'), { timeoutMs: 30_000, label: 'the accepted writes publish' });

    const second = await pass(1);
    expect(second.record).toMatchObject({ status: 'ok', written: 0, errors: [] });
    expect((await requests()).length).toBe(submitted);
  }, 240_000);
});

describe('accepted writes on a writer-claimed brain (review fixes)', () => {
  const backfill = (deadline?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
    () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-01', now: new Date('2026-10-10T00:00:00Z'),
      readers: [staticReader('codex', [conversation('codex', 'accepted-then-cancelled', [['user', '2026-10-01T10:00:00.000Z', 'canary-accepted-0021 note']])])],
      makeContext: source => makeContext(engine, { source, dry_run: false }), ...(deadline ? { deadlineAtMs: deadline } : {}) }));

  test('an accepted write that the coordinator later cancels is written again by the next backfill run', async () => {
    const restore = stallCoordinator();
    let first;
    try { first = await backfill(Date.now() + 1_500); } finally { restore(); }
    expect(first.accepted).toBeGreaterThanOrEqual(1);
    const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
    const queued = await engine.executeRaw<{ request_id: string }>("SELECT request_id FROM persistence_requests WHERE state NOT IN ('committed','failed','cancelled')");
    const stall = stallCoordinator();
    try { for (const q of queued) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id); } finally { stall(); }
    expect((await archivedPages(engine)).some(p => p.body.includes('canary-accepted-0021'))).toBe(false);
    const second = await backfill();
    expect(second.errors).toEqual([]);
    expect((await archivedPages(engine)).some(p => p.body.includes('canary-accepted-0021'))).toBe(true);
  }, 240_000);

  for (const end of ['cancelled', 'published'] as const) test(`a note stays when a day gets a new name and the accepted write is ${end}`, async () => {
    const archive = (cronJob: string, deadline?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined }, () => runTranscriptArchive(engine, {
      mode: 'backfill', from: '2026-10-01', to: '2026-10-01', now: new Date('2026-10-10T00:00:00Z'), makeContext: source => makeContext(engine, { source, dry_run: false }), ...(deadline ? { deadlineAtMs: deadline } : {}),
      readers: [staticReader('openclaw', [conversation('openclaw', 'renamed-cron', [['user', '2026-10-01T10:00:00.000Z', 'scheduled prompt'], ['assistant', '2026-10-01T10:01:00.000Z', 'scheduled answer'], ...(cronJob === 'beta-example' ? [['user', '2026-10-01T10:02:00.000Z', 'next prompt'] as Turn] : [])], { chatType: 'direct', verified: true, cronJob })])] }));
    const pages = async () => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/openclaw/'));
    await archive('alpha-example');
    const [first] = await pages();
    await withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, async () => operationsByName.append_page!.handler(await makeContext(engine, { source: 'conversations', dry_run: false }), { slug: first!.slug, text: '\nMy own note.', region: 'truth', request_id: randomUUID() }));
    const restore = stallCoordinator();
    try {
      expect((await archive('beta-example', Date.now() + 1_500)).accepted).toBeGreaterThanOrEqual(1);
      if (end === 'cancelled') {
        const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
        for (const q of await engine.executeRaw<{ request_id: string }>("SELECT request_id FROM persistence_requests WHERE state NOT IN ('committed','failed','cancelled')")) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id);
      }
    } finally { restore(); }
    await waitFor(async () => (await engine.executeRaw("SELECT 1 FROM persistence_requests WHERE state NOT IN ('committed','failed','cancelled')")).length === 0, { timeoutMs: 30_000, label: 'the accepted writes settle' });
    for (let i = 0; i < 2; i++) {
      expect((await archive('beta-example')).errors).toEqual([]);
      const now = await pages();
      expect(now.map(p => p.slug)).toEqual([expect.stringContaining('beta-example')]);
      expect(now[0]!.body.split('My own note.')).toHaveLength(2);
      expect(now[0]!.body).toContain('scheduled answer');
    }
  }, 240_000);

  test('a catch-up rewrite of a day already open for embedding is held before the coordinator publishes it', async () => {
    const turns: Turn[] = [['user', '2026-10-01T10:00:00.000Z', 'first question']];
    const archive = (mode: 'run' | 'backfill', now: string, deadline?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
      () => runTranscriptArchive(engine, { mode, ...(mode === 'backfill' ? { from: '2026-10-01', to: '2026-10-01' } : {}), now: new Date(now),
        readers: [staticReader('codex', [conversation('codex', 'caught-up-later', turns)])],
        makeContext: source => makeContext(engine, { source, dry_run: false }), ...(deadline ? { deadlineAtMs: deadline } : {}) }));
    const budget = () => engine.executeRaw<{ state: string; reason: string | null }>("SELECT b.state, b.reason FROM page_embedding_budget b JOIN pages p ON p.id = b.page_id WHERE p.slug LIKE 'conversations/codex/2026-10-01/%'");
    await archive('run', '2026-10-01T10:05:00Z');
    await archive('run', '2026-10-02T09:00:00Z');
    expect(await budget()).toEqual([{ state: 'open', reason: null }]);
    turns.push(['user', '2026-10-01T18:00:00.000Z', 'a turn the pass missed']);
    const restore = stallCoordinator();
    try {
      expect((await archive('backfill', '2026-10-10T00:00:00Z', Date.now() + 1_500)).accepted).toBeGreaterThanOrEqual(1);
      expect(await budget()).toEqual([{ state: 'held', reason: 'archive_backfill' }]);
    } finally { restore(); }
  }, 240_000);

  test('a published day whose receipt is not reconciled yet is not replaced by a partial copy', async () => {
    const archive = (partial: boolean, deadline?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
      () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-01', now: new Date('2026-10-10T00:00:00Z'),
        readers: [staticReader('gemini-cli', [conversation('gemini-cli', 'partial-copy', [['user', '2026-10-01T10:00:00.000Z', 'first question'],
          ...(partial ? [] : [['user', '2026-10-01T11:00:00.000Z', 'a later turn'] as Turn])], undefined, partial ? { partial_copy: true } : {})])],
        makeContext: source => makeContext(engine, { source, dry_run: false }), ...(deadline ? { deadlineAtMs: deadline } : {}) }));
    const restore = stallCoordinator();
    try { expect((await archive(false, Date.now() + 1_500)).accepted).toBeGreaterThanOrEqual(1); } finally { restore(); }
    await waitFor(async () => (await requests()).every(r => r.state === 'committed'), { timeoutMs: 30_000, label: 'the accepted writes publish' });
    expect((await archive(true)).days.map(d => d.status)).toEqual(['kept']);
    expect((await archivedPages(engine)).some(p => p.body.includes('a later turn'))).toBe(true);
  }, 240_000);

  test('a partial copy accepted for later is settled by the next run once it publishes', async () => {
    const archive = (deadline?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
      () => runTranscriptArchive(engine, { mode: 'backfill', from: '2026-10-01', to: '2026-10-01', now: new Date('2026-10-10T00:00:00Z'),
        readers: [staticReader('gemini-cli', [conversation('gemini-cli', 'partial-copy', [['user', '2026-10-01T10:00:00.000Z', 'first question']], undefined, { partial_copy: true })])],
        makeContext: source => makeContext(engine, { source, dry_run: false }), ...(deadline ? { deadlineAtMs: deadline } : {}) }));
    const restore = stallCoordinator();
    try { expect((await archive(Date.now() + 1_500)).accepted).toBeGreaterThanOrEqual(1); } finally { restore(); }
    await waitFor(async () => (await requests()).every(r => r.state === 'committed'), { timeoutMs: 30_000, label: 'the accepted writes publish' });
    await archive();
    const [row] = (await readArchiveLedger(engine, 'conversations')).filter(e => e.harness === 'gemini-cli');
    expect(row!.pending).toBeUndefined();
    expect(row!.hash).toBeTruthy();
  }, 240_000);

  const grokLog = () => join(dir, 'sessions', 'project', '00000000-0000-4000-8000-000000000001', 'chat_history.jsonl');
  const writeGrok = (turns: string[], day: string, at: string) => {
    mkdirSync(dirname(grokLog()), { recursive: true });
    writeFileSync(grokLog(), turns.map((text, i) => JSON.stringify(i % 2 ? { type: 'assistant', content: text } : { type: 'user', content: [{ type: 'text', text }] }) + '\n').join(''));
    writeFileSync(join(dirname(grokLog()), 'summary.json'), JSON.stringify({ info: { id: '00000000-0000-4000-8000-000000000001' }, created_at: day + 'T08:00:00Z', last_active_at: day + 'T08:0' + turns.length + ':00Z' }));
    utimesSync(grokLog(), new Date(at), new Date(at));
  };
  const maintainGrok = (now: string, budgetMs?: number) => withEnv({ GBRAIN_HOME: dir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, GBRAIN_WRITE_WAIT_MS: undefined },
    () => runArchiveMaintenance(engine, { runner: 'test', now: new Date(now), readers: fileArchiveReaders([{ format: 'grok', root: join(dir, 'sessions'), extension: '.jsonl' }]).filter(r => r.harness === 'grok'), ...(budgetMs ? { budgetMs } : {}) }));
  const cancelWaiting = async (which: (slug: string) => boolean = () => true) => {
    const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
    const waiting = await engine.executeRaw<{ request_id: string; slug: string }>("SELECT request_id, slug FROM persistence_requests WHERE state NOT IN ('committed','failed','cancelled')");
    for (const q of waiting.filter(q => which(q.slug))) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id);
  };
  const settledRequests = () => waitFor(async () => (await requests()).every(r => r.state === 'committed' || r.state === 'cancelled'), { timeoutMs: 30_000, label: 'the accepted writes settle' });
  const grokPage = async (day: string) => (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/grok/' + day + '/')).map(p => p.body).join('\n');
  const FOUR = ['first question', 'first answer', 'second question', 'second answer'];

  for (const [what, end] of [['published', 'publish'], ['has not published yet', 'wait'], ['cancelled, after an earlier version was published', 'cancel']] as const) test(`an accepted Grok day the coordinator ${what} is not replaced by a shorter one after the log was reset`, async () => {
    const day = '2026-11-09';
    writeGrok(FOUR, day, '2026-11-09T11:00:00Z');
    if (end === 'cancel') {
      expect((await maintainGrok('2026-11-09T12:00:00Z')).record).toMatchObject({ written: 1, errors: [] });
      writeGrok([...FOUR, 'third question'], day, '2026-11-09T13:00:00Z');
    }
    const restore = stallCoordinator();
    try {
      expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1);
      writeGrok(FOUR.slice(0, 2), day, '2026-11-09T15:00:00Z');
      if (end === 'wait') expect((await maintainGrok('2026-11-09T16:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1);
      if (end === 'cancel') await cancelWaiting();
    } finally { restore(); }
    await settledRequests();
    await maintainGrok('2026-11-09T17:00:00Z');
    expect(await grokPage(day)).toContain('second answer');
    expect((await readArchiveLedger(engine, 'conversations')).find(e => e.harness === 'grok')).toMatchObject({ messages: 4, hash: expect.any(String) });
  }, 240_000);

  const long = (turns: string[]) => turns.map(text => text + ' ' + 'word '.repeat(1_200));
  for (const day of ['2026-11-09', '2026-10-01']) for (const earlier of [false, true]) for (const firstPart of ['later', 'at once']) test(
    `a Grok day of ${day} whose ${earlier ? 'update' : 'first write'} was published in part (part one ${firstPart}) is not shortened after a reset`, async () => {
      await engine.setConfig('pages.max_bytes', '32768');
      const six = long([...FOUR, 'third question', 'third answer']);
      if (earlier) {
        writeGrok(six.slice(0, 2), day, '2026-11-09T11:00:00Z');
        expect((await maintainGrok('2026-11-09T12:00:00Z')).record).toMatchObject({ written: 1, errors: [] });
      }
      writeGrok(six, day, '2026-11-09T13:00:00Z');
      const restore = stallCoordinator(firstPart === 'at once' ? async () => (await requests()).some(r => r.slug.endsWith('-p2')) : undefined);
      try {
        expect((await maintainGrok('2026-11-09T14:00:00Z', 8_000)).record?.accepted).toBeGreaterThanOrEqual(1);
        await cancelWaiting(slug => slug.endsWith('-p2'));
      } finally { restore(); }
      const row = (await readArchiveLedger(engine, 'conversations')).find(e => e.harness === 'grok' && e.day === day);
      expect(row?.pending?.requests).toHaveLength(firstPart === 'at once' ? 1 : 2);
      await settledRequests();
      const page = await grokPage(day);
      expect(page).toContain('second answer');
      expect(page).not.toContain('third answer');
      writeGrok(six.slice(0, 3), day, '2026-11-09T15:00:00Z');
      await maintainGrok('2026-11-09T17:00:00Z');
      expect(await grokPage(day)).toBe(page);
      expect((await maintainGrok('2026-11-09T19:00:00Z')).record?.backfill).toBeUndefined();
      expect(await grokPage(day)).toBe(page);
      writeGrok(six, day, '2026-11-09T20:00:00Z');
      await maintainGrok('2026-11-09T21:00:00Z');
      expect(await grokPage(day)).toContain('third answer');
    }, 240_000);

  test('a Grok day of which only the second part was published keeps it after a reset', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const day = '2026-11-09';
    const six = long([...FOUR, 'third question', 'third answer']);
    writeGrok(six, day, '2026-11-09T13:00:00Z');
    const restore = stallCoordinator();
    try { expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1); await cancelWaiting(slug => slug.includes('/grok/') && !slug.endsWith('-p2')); } finally { restore(); }
    await settledRequests();
    expect(await grokPage(day)).toContain('third answer');
    expect(await grokPage(day)).not.toContain('first question');
    writeGrok(six.slice(0, 2), day, '2026-11-09T15:00:00Z');
    await maintainGrok('2026-11-09T21:00:00Z');
    await settledRequests();
    for (const text of ['first question', 'first answer', 'third answer']) expect(await grokPage(day)).toContain(text);
  }, 240_000);

  for (const day of ['2026-11-09', '2026-10-01']) test(`a Grok day of ${day} whose first part was cancelled while the second still waits is not shortened by a run in between`, async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const six = long([...FOUR, 'third question', 'third answer']);
    writeGrok(six, day, '2026-11-09T13:00:00Z');
    const restore = stallCoordinator();
    try {
      expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1);
      await cancelWaiting(slug => slug.includes('/grok/') && !slug.endsWith('-p2'));
      writeGrok(six.slice(0, 5), day, '2026-11-09T15:00:00Z');
      expect((await maintainGrok('2026-11-09T16:00:00Z', 1_500)).record).toMatchObject({ written: 0, errors: [] });
    } finally { restore(); }
    await settledRequests();
    expect(await grokPage(day)).toContain('third answer');
    await maintainGrok('2026-11-09T21:00:00Z');
    await settledRequests();
    for (const text of ['first question', 'second answer', 'third question', 'third answer']) expect(await grokPage(day)).toContain(text);
  }, 240_000);

  test('a Grok day that grew while its first write still waited keeps every part of that write in view', async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    const day = '2026-11-09';
    const eight = long([...FOUR, 'third question', 'third answer', 'fourth question', 'fourth answer']);
    writeGrok(eight.slice(0, 6), day, '2026-11-09T13:00:00Z');
    const restore = stallCoordinator();
    try {
      expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1);
      const second = (await engine.executeRaw<{ request_id: string }>("SELECT request_id::text AS request_id FROM persistence_requests WHERE slug LIKE '%/grok/%-p2'")).map(r => r.request_id);
      expect(second).toHaveLength(1);
      writeGrok(eight.slice(0, 7), day, '2026-11-09T15:00:00Z');
      await maintainGrok('2026-11-09T16:00:00Z', 1_500);
      const cli = await withEnv({ GBRAIN_HOME: dir }, () => readLocalWriter(engine, 'cli'));
      for (const q of await engine.executeRaw<{ request_id: string }>("SELECT request_id::text AS request_id FROM persistence_requests WHERE slug LIKE '%/grok/%' AND state NOT IN ('committed','failed','cancelled')")) {
        if (!second.includes(q.request_id)) await cancelWriteRequest(engine, { kind: 'local_cli', id: cli.id }, q.request_id);
      }
      writeGrok(eight.slice(0, 2), day, '2026-11-09T17:00:00Z');
      await maintainGrok('2026-11-09T18:00:00Z', 1_500);
    } finally { restore(); }
    await settledRequests();
    expect(await grokPage(day)).toContain('third answer');
    writeGrok([...eight.slice(0, 2), ...eight.slice(6), ...long(['fifth question', 'fifth answer'])], day, '2026-11-09T19:00:00Z');
    for (const at of ['2026-11-09T20:00:00Z', '2026-11-09T21:00:00Z']) { await maintainGrok(at); await settledRequests(); }
    for (const text of ['first question', 'first answer', 'third answer', 'fourth answer', 'fifth answer']) expect(await grokPage(day)).toContain(text);
  }, 240_000);

  for (const day of ['2026-11-09', '2026-10-01']) test(`a Grok day of ${day} published in part is completed by the next pass`, async () => {
    await engine.setConfig('pages.max_bytes', '32768');
    writeGrok(long([...FOUR, 'third question', 'third answer']), day, '2026-11-09T13:00:00Z');
    const restore = stallCoordinator();
    try { expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1); await cancelWaiting(slug => slug.endsWith('-p2')); } finally { restore(); }
    await settledRequests();
    expect(await grokPage(day)).not.toContain('third answer');
    await maintainGrok('2026-11-09T17:00:00Z');
    expect(await grokPage(day)).toContain('third answer');
  }, 240_000);

  test('an older Grok day still waiting for the coordinator keeps its catch-up open after a reset', async () => {
    const day = '2026-10-01';
    writeGrok(FOUR, day, '2026-11-09T11:00:00Z');
    const restore = stallCoordinator();
    try {
      expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1);
      writeGrok(FOUR.slice(0, 2), day, '2026-11-09T15:00:00Z');
      expect((await maintainGrok('2026-11-09T16:00:00Z', 1_500)).record).toMatchObject({ accepted: expect.any(Number), backfill: { done: false } });
    } finally { restore(); }
    await settledRequests();
    await maintainGrok('2026-11-09T17:00:00Z');
    expect(await grokPage(day)).toContain('second answer');
  }, 240_000);

  for (const legacy of [false, true]) test(`an older Grok day whose only write was cancelled is archived from ${legacy ? 'the whole log, though an earlier release recorded it' : 'what the log still holds'}`, async () => {
    const day = '2026-10-01';
    writeGrok(FOUR, day, '2026-11-09T11:00:00Z');
    const restore = stallCoordinator();
    try { expect((await maintainGrok('2026-11-09T14:00:00Z', 1_500)).record?.accepted).toBeGreaterThanOrEqual(1); await cancelWaiting(); } finally { restore(); }
    await settledRequests();
    expect(await grokPage(day)).toBe('');
    if (legacy) {
      const [row] = await engine.executeRaw<{ key: string; value: string }>("SELECT key, value FROM config WHERE key LIKE 'transcripts.archive.ledger.%.grok.%'");
      const { times: _times, ...value } = JSON.parse(row!.value) as Record<string, unknown>;
      await engine.setConfig(row!.key, JSON.stringify({ ...value, ids: ['0000000000000001', '0000000000000002', '0000000000000003', '0000000000000004'] }));
    } else writeGrok(FOUR.slice(0, 2), day, '2026-11-09T15:00:00Z');
    await maintainGrok('2026-11-09T17:00:00Z');
    expect(await grokPage(day)).toContain(legacy ? 'second answer' : 'first answer');
  }, 240_000);

  test('a day still queued when the brain becomes shared gets an owner-only rule', async () => {
    await engine.setConfig('brain.audience', 'personal');
    const restore = stallCoordinator();
    try { expect((await backfill(Date.now() + 1_500)).accepted).toBeGreaterThanOrEqual(1); } finally { restore(); }
    const stall = stallCoordinator();
    try {
      await engine.setConfig('brain.audience', 'shared');
      for (const id of ['alice-example', 'bob-example']) await addMember(engine, id);
      await setOwner(engine, 'alice-example');
      await withEnv({ GBRAIN_HOME: dir }, () => runTranscriptArchive(engine, { mode: 'run', readers: [staticReader('codex', [])], now: new Date('2026-11-05T00:00:00Z'), deadlineAtMs: Date.now() + 1_500,
        makeContext: source => makeContext(engine, { source, dry_run: false }) }));
    } finally { stall(); }
    const rules = await engine.executeRaw<{ prefix: string }>("SELECT prefix FROM access_rules WHERE source_id = 'conversations'");
    expect(rules.map(r => r.prefix)).toContain('conversations/codex/2026-10-01/');
  }, 240_000);
});
