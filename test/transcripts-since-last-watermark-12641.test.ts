/**
 * #12641: the `transcripts ingest --since last` watermark may not vouch for turns the run could not have read. It is
 * the newest turn seen or the time the run started, whichever is earlier, so a turn written into a file the run had
 * already read is imported by the next run, and a session stamped ahead of the clock hides nothing. A watermark an
 * earlier release recorded ahead of the clock is discarded, which re-reads everything once. PGLite, and Postgres with
 * DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTranscripts } from '../src/commands/transcripts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { TranscriptsIngestResult } from '../src/core/transcripts/ingest.ts';
import { testBackends } from './helpers/test-backends.ts';
import { openTranscriptEngine } from './helpers/transcript-archive.ts';

const A = 'aaaaaaaa-0000-4000-8000-000000000001';
const B = 'bbbbbbbb-0000-4000-8000-000000000002';
const N = 'cccccccc-0000-4000-8000-000000000003';
const YEAR = 365 * 86_400_000;
const record = (id: string, n: number, role: 'user' | 'assistant', text: string, ms: number) => JSON.stringify({
  type: role, sessionId: id, uuid: `${id.slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, '0')}`, parentUuid: null, isSidechain: false,
  timestamp: new Date(ms).toISOString(), message: { role, content: role === 'user' ? text : [{ type: 'text', text }] },
}) + '\n';

for (const backend of testBackends()) describe(`[${backend}] transcripts ingest --since last`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let dir: string;

  beforeAll(async () => { ({ engine, close, reset } = await openTranscriptEngine(backend)); }, 180_000);
  afterAll(async () => { await close?.(); }, 120_000);
  beforeEach(async () => {
    await reset();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-since-last-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });

  const file = (id: string) => join(dir, id + '.jsonl');
  const run = async (): Promise<TranscriptsIngestResult> => {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runTranscripts(engine, ['ingest', dir, '--source-id', 'default', '--since', 'last', '--json', '--quiet']);
      return JSON.parse(String(log.mock.calls.at(-1)![0])) as TranscriptsIngestResult;
    } finally { log.mockRestore(); }
  };
  const bodies = async () => (await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL")).map(r => r.body).join('\n');
  const watermark = async () => (await engine.executeRaw<{ keys: string | string[] }>("SELECT completed_keys AS keys FROM op_checkpoints WHERE op = 'transcripts-ingest'"))
    .flatMap(r => typeof r.keys === 'string' ? JSON.parse(r.keys) as string[] : r.keys);

  test('a turn written into an already read file while the run was going is imported by the next run', async () => {
    const t0 = Date.now();
    writeFileSync(file(A), record(A, 1, 'user', 'a question', t0 - 60_000) + record(A, 2, 'assistant', 'an answer', t0 - 59_000));
    writeFileSync(file(B), record(B, 1, 'user', 'b question', t0 - 50_000) + record(B, 2, 'assistant', 'b answer', t0 + 30_000));
    expect((await run()).sessionsImported).toBe(2);
    appendFileSync(file(A), record(A, 3, 'user', 'the last turn of session a', t0 + 10_000));
    await run();
    expect(await bodies()).toContain('the last turn of session a');
  }, 120_000);

  test('a session stamped a year ahead does not hide the sessions written after the run', async () => {
    const t0 = Date.now();
    writeFileSync(file(B), record(B, 1, 'user', 'a session from a machine whose clock is ahead', t0 + YEAR));
    expect((await run()).sessionsImported).toBe(1);
    writeFileSync(file(N), record(N, 1, 'user', 'a session written after the run', t0 + 5_000));
    await run();
    expect(await bodies()).toContain('a session written after the run');
  }, 120_000);

  test('a watermark already recorded ahead of the clock is discarded, and the sessions it hid are imported', async () => {
    const t0 = Date.now();
    writeFileSync(file(A), record(A, 1, 'user', 'first session', t0 - 120_000));
    await run();
    await engine.executeRaw("UPDATE op_checkpoints SET completed_keys = $1::text::jsonb WHERE op = 'transcripts-ingest'", [JSON.stringify(['since:' + new Date(t0 + YEAR).toISOString()])]);
    writeFileSync(file(N), record(N, 1, 'user', 'hidden by the earlier watermark', t0 - 60_000));
    expect((await run()).sessionsFiltered).toBe(0);
    expect(await bodies()).toContain('hidden by the earlier watermark');
    expect(await watermark()).toEqual(['since:' + new Date(t0 - 60_000).toISOString()]);
  }, 120_000);

  test('discarding that watermark keeps the saved turns of a session its tool has shortened since', async () => {
    const t0 = Date.now();
    const early = record(A, 1, 'user', 'which plan', t0 - 120_000) + record(A, 2, 'assistant', 'plan a', t0 - 119_000);
    const late = record(A, 3, 'user', 'who owns it', t0 - 110_000) + record(A, 4, 'assistant', 'alice', t0 - 109_000);
    writeFileSync(file(A), early + late);
    await run();
    await engine.executeRaw("UPDATE op_checkpoints SET completed_keys = $1::text::jsonb WHERE op = 'transcripts-ingest'", [JSON.stringify(['since:' + new Date(t0 + YEAR).toISOString()])]);
    writeFileSync(file(A), late);
    expect(await run()).toMatchObject({ sessionsFiltered: 0, keptTurns: 2 });
    for (const text of ['which plan', 'plan a', 'who owns it', 'alice']) expect(await bodies()).toContain(text);
  }, 120_000);

  test('sessions that all ended before the run keep their newest turn as the watermark, so the next run filters them', async () => {
    const t0 = Date.now();
    writeFileSync(file(A), record(A, 1, 'user', 'an old session', t0 - 3_600_000));
    await run();
    expect(await watermark()).toEqual(['since:' + new Date(t0 - 3_600_000).toISOString()]);
    expect(await run()).toMatchObject({ sessionsImported: 0, sessionsFiltered: 1 });
  }, 120_000);
});
