/**
 * Gemini CLI resumes a session saved in the legacy single-JSON format (`<stem>.json`) into `<stem>.jsonl`: it copies
 * the whole record there, then appends the new turns, and leaves the `.json` as it was. Both carry the same sessionId,
 * so `gbrain transcripts ingest` wrote both onto one page and, with the `.json` read last, the page lost every turn
 * after the resume; each run rewrote the page twice. Pinned here: in either order the page holds the whole session and
 * a re-run writes nothing; a `.json` with no such sibling imports as before; the conversation archive reads the session
 * once. PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const SESSION = 'ef123456-aaaa-4bbb-8ccc-ddddeeeeffff';
const turn = (id: string, type: 'user' | 'gemini', content: string, timestamp: string) => ({ id, timestamp, type, content });
const BEFORE = [
  turn('u1', 'user', 'Summarize the roadmap.', '2026-12-08T11:00:01.000Z'),
  turn('g1', 'gemini', 'Milestone 1 ships next week.', '2026-12-08T11:00:09.000Z'),
];
const AFTER = [
  turn('u2', 'user', 'Move milestone 1 to the week after.', '2026-12-09T08:00:01.000Z'),
  turn('g2', 'gemini', 'Moved: milestone 1 now ships in two weeks.', '2026-12-09T08:00:07.000Z'),
];
const header = { sessionId: SESSION, projectHash: 'proj-widget', startTime: '2026-12-08T11:00:00.000Z', lastUpdated: '2026-12-08T11:05:00.000Z' };
const line = (o: unknown) => JSON.stringify(o) + '\n';

for (const backend of testBackends()) describe(`[${backend}] a Gemini CLI session resumed from a legacy .json file`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let base: string;
  let tmpRoot: string;
  let legacy: string;
  let resumed: string;
  const pages = async () => engine.executeRaw<{ body: string }>(
    "SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default' ORDER BY slug");
  const ingest = (paths: string[]) => runTranscriptsIngest(engine, { paths, sourceId: 'default' });

  beforeAll(async () => {
    if (backend === 'postgres') {
      ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      reset = async () => {
        await truncateCascade(engine, ['sources']);
        await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('default', 'default', '{"federated": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
        await engine.executeRaw(`DELETE FROM config WHERE key LIKE 'transcripts.archive.%'`);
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
    base = mkdtempSync(join(tmpdir(), 'gbrain-gemini-resume-'));
    tmpRoot = join(base, '.gemini', 'tmp');
    const chats = join(tmpRoot, 'proj-widget', 'chats');
    mkdirSync(chats, { recursive: true });
    legacy = join(chats, 'session-2026-12-08T11-00-ef123456.json');
    resumed = join(chats, 'session-2026-12-08T11-00-ef123456.jsonl');
    writeFileSync(legacy, JSON.stringify({ ...header, messages: BEFORE }));
    writeFileSync(resumed, line(header) + BEFORE.map(line).join('') + line({ $set: { sessionId: SESSION } })
      + AFTER.map(line).join('') + line({ $set: { lastUpdated: '2026-12-09T08:00:07.000Z' } }));
    return () => rmSync(base, { recursive: true, force: true });
  });

  for (const first of ['legacy', 'resumed'] as const) {
    test(`the page holds the whole session, ${first} file read first`, async () => {
      await ingest(first === 'legacy' ? [legacy, resumed] : [resumed, legacy]);
      const found = await pages();
      expect(found).toHaveLength(1);
      for (const text of ['Summarize the roadmap.', 'Milestone 1 ships next week.', 'Move milestone 1 to the week after.', 'Moved: milestone 1 now ships in two weeks.']) {
        expect(found[0]!.body).toContain(text);
      }
    }, 120_000);
  }

  test('a re-run writes nothing', async () => {
    await ingest([legacy, resumed]);
    const again = await ingest([legacy, resumed]);
    expect(again.pages).toMatchObject({ imported: 0, skipped: 1 });
    expect(again.driftFiles).toBe(0);
    expect(again.cleanScan).toBe(true);
  }, 120_000);

  test('a legacy .json with no .jsonl beside it imports as before', async () => {
    rmSync(resumed);
    const result = await ingest([legacy]);
    expect(result.sessionsImported).toBe(1);
    expect((await pages())[0]!.body).toContain('Milestone 1 ships next week.');
  }, 120_000);

  test('the conversation archive reads the session once, with every turn', async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'gemini-cli', root: tmpRoot, extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.harness === 'gemini-cli');
    const result = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-12-09T12:00:00Z'), readers });
    expect(result.errors).toEqual([]);
    const text = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/gemini-cli/')).map(p => p.body).join('\n');
    expect(text.split('Summarize the roadmap.').length - 1).toBe(1);
    expect(text).toContain('Moved: milestone 1 now ships in two weeks.');
  }, 120_000);
});
