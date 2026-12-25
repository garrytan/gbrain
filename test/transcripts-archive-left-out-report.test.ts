/**
 * A day page that already holds a queued report of another agent as the user's words (saved before such reports were
 * recognized by Claude Code's own note) goes on getting what is said later that day. The report leaves the page, because
 * it is still in the session file and the reader names it; nothing else on the page changes. Synthetic session. PGLite,
 * and Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fileReader } from '../src/core/transcripts/archive-readers.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const REPORT = 'Another Claude session sent a message while you were working:\n<teammate-message teammate_id="worker-a">\nREPORT_OF_WORKER_A\n</teammate-message>\n\n'
  + 'This is from another Claude session, not your user. After completing your current task, decide whether/how to respond.';

for (const backend of testBackends()) describe(`a relayed report on a saved day page (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let root: string;
  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { const pg = new PGLiteEngine(); await pg.connect({}); await pg.initSchema(); engine = pg; close = () => pg.disconnect(); }
    root = mkdtempSync(join(tmpdir(), 'archive-report-'));
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await engine.setConfig('brain.audience', 'personal');
    await setArchiveEnabled(engine, true);
  });
  afterAll(async () => { await close(); rmSync(root, { recursive: true, force: true }); });

  test('does not stop the page from growing', async () => {
    const said = (time: string, role: 'user' | 'assistant', content: string) =>
      ({ type: role, sessionId: 'day', timestamp: `2026-11-10T${time}:00.000Z`, message: { role, content: role === 'user' ? content : [{ type: 'text', text: content }] } });
    const report = (origin?: object) =>
      ({ type: 'attachment', sessionId: 'day', timestamp: '2026-11-10T08:01:00.000Z', attachment: { type: 'queued_command', commandMode: 'prompt', prompt: REPORT, ...(origin ? { origin } : {}) } });
    const morning = (reported: object) => [said('08:00', 'user', 'Split the audit in two.'), reported, said('08:02', 'assistant', 'Both halves are running.')];
    const archive = async (records: object[]) => {
      mkdirSync(join(root, 'project'), { recursive: true });
      writeFileSync(join(root, 'project', 'day.jsonl'), records.map(r => JSON.stringify(r) + '\n').join(''));
      const result = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T20:00:00Z'), readers: [fileReader({ format: 'claude-code', root, extension: '.jsonl' })] });
      expect(result.errors).toEqual([]);
      return { statuses: result.days.map(d => d.status), pages: (await archivedPages(engine)).filter(p => !p.slug.startsWith('conversations/days/')) };
    };
    // Marked as typed by a person, the report is saved as earlier versions saved it without the mark: same text, time and ID.
    const before = await archive(morning(report({ kind: 'human' })));
    expect(before.pages[0]!.body).toContain('REPORT_OF_WORKER_A');

    const after = await archive([...morning(report()), said('15:00', 'user', 'Now merge the halves.'), said('15:01', 'assistant', 'Merged.')]);
    expect(after.statuses).toEqual(['written']);
    expect(after.pages.map(p => p.slug)).toEqual(before.pages.map(p => p.slug));
    for (const text of ['Split the audit in two.', 'Both halves are running.', 'Now merge the halves.', 'Merged.']) expect(after.pages[0]!.body).toContain(text);
    expect(after.pages[0]!.body).not.toContain('REPORT_OF_WORKER_A');
  }, 60_000);
});
