/**
 * `gbrain transcripts ingest --since last` resumes from a watermark: after a clean run, the next one skips every
 * session whose last turn is not newer than it. The watermark was the newest turn the run saw, which can be later than
 * what the run covered: a turn written into a file the run had already read, while it read later files, falls under a
 * newer turn of one of those files; and a session stamped in the future (a clock ahead) puts the watermark past every
 * session written until then. Pinned here: the watermark never passes the moment the run started, and a run whose
 * sessions all ended before it started still leaves the next run nothing to read. PGLite, and Postgres with
 * DATABASE_URL; synthetic Claude Code sessions with times relative to the test's clock (turns "written during a run"
 * are stamped minutes after it starts, so a slow machine cannot overtake them).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runTranscripts } from '../src/commands/transcripts.ts';
import type { TranscriptsIngestResult } from '../src/core/transcripts/ingest.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const READ_EARLY = '1a2b3c4d-0000-4000-8000-00000000000a';
const READ_LATE = '2b3c4d5e-0000-4000-8000-00000000000b';
const AHEAD = '3c4d5e6f-0000-4000-8000-00000000000c';
const NEXT = '4d5e6f70-0000-4000-8000-00000000000d';
const record = (sessionId: string, n: number, type: 'user' | 'assistant', text: string, atMs: number) => JSON.stringify({
  parentUuid: n === 1 ? null : `${sessionId}-${n - 1}`, isSidechain: false, cwd: '/home/alice-example/project', sessionId, entrypoint: 'cli',
  type, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] }, uuid: `${sessionId}-${n}`, timestamp: new Date(atMs).toISOString(),
}) + '\n';

for (const backend of testBackends()) describe(`[${backend}] transcripts ingest --since last watermark`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let dir: string;
  let home: string;
  const file = (id: string) => join(dir, id + '.jsonl');
  const bodyOf = async (sessionId: string) => (await engine.executeRaw<{ body: string }>(
    "SELECT compiled_truth AS body FROM pages WHERE deleted_at IS NULL AND frontmatter->'transcript_import'->>'session_id' = $1", [sessionId]))[0]?.body;

  async function ingest(...args: string[]): Promise<TranscriptsIngestResult> {
    const log = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () =>
        runTranscripts(engine, ['ingest', dir, '--source-id', 'default', '--quiet', '--json', ...args]));
      return JSON.parse(log.mock.calls.at(-1)?.[0] as string) as TranscriptsIngestResult;
    } finally {
      log.mockRestore();
    }
  }

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      reset = async () => {
        await truncateCascade(engine, ['sources', 'op_checkpoints', 'op_checkpoint_paths']);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
      };
    } else {
      const pg = new PGLiteEngine();
      await pg.connect({ engine: 'pglite' } as never);
      await pg.initSchema();
      engine = pg;
      close = () => pg.disconnect();
      reset = () => resetPgliteState(pg);
    }
  }, 180_000);

  afterAll(async () => { await close?.(); }, 120_000);

  beforeEach(async () => {
    await reset();
    dir = mkdtempSync(join(tmpdir(), 'gbrain-since-last-'));
    home = mkdtempSync(join(tmpdir(), 'gbrain-since-last-home-'));
    return () => { rmSync(dir, { recursive: true, force: true }); rmSync(home, { recursive: true, force: true }); };
  });

  test('a turn written into a file the run had already read is read by the next run', async () => {
    const t0 = Date.now();
    writeFileSync(file(READ_EARLY), record(READ_EARLY, 1, 'user', 'early question', t0 - 60_000) + record(READ_EARLY, 2, 'assistant', 'early answer', t0 - 59_000));
    // Read later in the same run: its newest turn was written while the run was going.
    writeFileSync(file(READ_LATE), record(READ_LATE, 1, 'user', 'late question', t0 - 50_000) + record(READ_LATE, 2, 'assistant', 'answer written during the run', t0 + 20 * 60_000));
    expect((await ingest('--since', 'last')).sessionsImported).toBe(2);

    // The early file's last turn, written during that run after the file had been read.
    appendFileSync(file(READ_EARLY), record(READ_EARLY, 3, 'user', 'last turn written during the run', t0 + 10 * 60_000));
    const next = await ingest('--since', 'last');
    expect(next.cleanScan).toBe(true);
    expect(await bodyOf(READ_EARLY)).toContain('last turn written during the run');
  }, 120_000);

  test('a session stamped ahead of the clock does not hide the sessions written after the run', async () => {
    const t0 = Date.now();
    writeFileSync(file(AHEAD), record(AHEAD, 1, 'user', 'stamped a year ahead', t0 + 365 * 86_400_000));
    expect((await ingest('--since', 'last')).sessionsImported).toBe(1);

    writeFileSync(file(NEXT), record(NEXT, 1, 'user', 'a session after the run', t0 + 10 * 60_000) + record(NEXT, 2, 'assistant', 'its answer', t0 + 11 * 60_000));
    const next = await ingest('--since', 'last');
    expect(next.sessionsFiltered).toBe(0);
    expect(await bodyOf(NEXT)).toContain('a session after the run');
  }, 120_000);

  test('when every session ended before the run, the next run reads nothing new', async () => {
    const t0 = Date.now();
    writeFileSync(file(READ_EARLY), record(READ_EARLY, 1, 'user', 'early question', t0 - 60_000));
    writeFileSync(file(READ_LATE), record(READ_LATE, 1, 'user', 'late question', t0 - 50_000));
    expect((await ingest('--since', 'last')).sessionsImported).toBe(2);
    const next = await ingest('--since', 'last');
    expect(next).toMatchObject({ sessionsFiltered: 2, sessionsImported: 0, pages: { imported: 0, skipped: 0 } });
  }, 120_000);
});
