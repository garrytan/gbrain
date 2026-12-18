/**
 * Codex archives a thread (`codex archive`, `/archive`, the desktop app's Archive) by moving its rollout from
 * `<codex home>/sessions/YYYY/MM/DD/` into the flat `<codex home>/archived_sessions/`. Discovery walked only `sessions/`,
 * so `transcripts status` and `transcripts ingest --all` never found an archived thread and the conversation archive
 * never read it; a thread archived before its days were written was lost to the brain. Pinned here: the Codex store is
 * read from both folders, also when only the archived one exists; an archive pass and ingest of the discovered files
 * write the archived thread like a live one. PGLite, and Postgres with DATABASE_URL; synthetic rollouts only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { HarnessRoot } from '../src/core/transcripts/detect.ts';
import { buildStatusRows, discoverTranscriptFiles } from '../src/core/transcripts/discover.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const LIVE = '01a1b2c3-d4e5-4f60-8a71-b2c3d4e5f607';
const ARCHIVED = '01a0f1e2-d3c4-4b5a-8968-778899aabbcc';
const line = (o: unknown) => JSON.stringify(o) + '\n';
const rollout = (thread: string, day: string, question: string, answer: string) =>
  line({ timestamp: `${day}T09:00:00.000Z`, type: 'session_meta', payload: { id: thread, timestamp: `${day}T09:00:00.000Z`, cwd: '/home/alice-example/project', cli_version: '0.162.1', source: 'cli', originator: 'codex-tui' } })
  + line({ timestamp: `${day}T09:00:01.000Z`, type: 'event_msg', payload: { type: 'user_message', message: question } })
  + line({ timestamp: `${day}T09:00:05.000Z`, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: answer }] } });

/** A Codex home with one live rollout (10 November) and one archived (9 November); `live: false` leaves no sessions/. */
function codexHome(base: string, opts: { live?: boolean } = {}): HarnessRoot {
  const home = join(base, 'codex-home');
  if (opts.live !== false) {
    mkdirSync(join(home, 'sessions', '2026', '11', '10'), { recursive: true });
    writeFileSync(join(home, 'sessions', '2026', '11', '10', `rollout-2026-11-10T09-00-00-${LIVE}.jsonl`), rollout(LIVE, '2026-11-10', 'live question', 'live answer'));
  }
  mkdirSync(join(home, 'archived_sessions'), { recursive: true });
  writeFileSync(join(home, 'archived_sessions', `rollout-2026-11-09T09-00-00-${ARCHIVED}.jsonl`), rollout(ARCHIVED, '2026-11-09', 'archived question', 'archived answer'));
  return { format: 'codex', root: join(home, 'sessions'), extension: '.jsonl' };
}

describe('Codex archived rollouts', () => {
  let base: string;
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'gbrain-codex-archived-'));
    return () => rmSync(base, { recursive: true, force: true });
  });

  test('discovery and transcripts status find the archived thread next to the live one', () => {
    const root = codexHome(base);
    const files = discoverTranscriptFiles([root]);
    expect(files.map(f => f.path.includes('archived_sessions') ? 'archived' : 'live').sort()).toEqual(['archived', 'live']);
    expect(buildStatusRows(files, { byHarness: new Map(), pagesScanned: 0 }, [root]).map(r => [r.format, r.found])).toEqual([['codex', 2]]);
  });

  test('a Codex home whose threads are all archived is still read', () => {
    const root = codexHome(base, { live: false });
    expect(discoverTranscriptFiles([root]).map(f => f.path.endsWith(`${ARCHIVED}.jsonl`))).toEqual([true]);
    const [reader] = fileArchiveReaders([root]).filter(r => r.name !== 'openclaw-gateway');
    expect(reader!.unavailable).toBeUndefined();
  });
});

for (const backend of testBackends()) describe(`[${backend}] an archived Codex thread reaches the brain`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let base: string;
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
    base = mkdtempSync(join(tmpdir(), 'gbrain-codex-archived-db-'));
    return () => rmSync(base, { recursive: true, force: true });
  });

  test('an archive pass and ingest of the discovered files write both threads', async () => {
    const root = codexHome(base);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([root]).filter(r => r.name !== 'openclaw-gateway');
    expect((await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:00:00Z'), readers })).errors).toEqual([]);
    const days = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/codex/')).map(p => p.body).join('\n');
    expect(days).toContain('live question');
    expect(days).toContain('archived question');
    const result = await runTranscriptsIngest(engine, { paths: discoverTranscriptFiles([root]).map(f => f.path), sourceId: 'default' });
    expect(result.pages.imported).toBe(2);
  }, 120_000);
});
