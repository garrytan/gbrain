/**
 * A resumed session is written to a new file that shares the id of the session it continues: Claude Code's new
 * transcript (`<new-id>.jsonl`) can start with records copied from the session it continues, under that session's id,
 * and Codex's next rollout (`rollout-<ts>-<thread id>_<rollout id>.jsonl`) keeps the thread id in its session_meta and
 * holds only the turns after the resume. `gbrain transcripts ingest` keyed a page on that shared id, so the two files
 * wrote one page and the one imported last replaced the other's text. Pinned here: each file has its own page in
 * either order, a re-run writes nothing, `transcripts status` counts both, a file under any other name keeps its first
 * record's id, and the conversation archive still reads the files of one session as one conversation.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { buildStatusRows, discoverTranscriptFiles, indexImportedSessions } from '../src/core/transcripts/discover.ts';
import type { HarnessRoot } from '../src/core/transcripts/detect.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const PARENT = '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const RESUMED = '7a9e8d6c-5b4a-4392-8170-6f5e4d3c2b1a';
const claudeRecord = (sessionId: string, n: number, type: 'user' | 'assistant', text: string, timestamp: string) => JSON.stringify({
  parentUuid: n === 1 ? null : `uuid-${n - 1}`, isSidechain: false, userType: 'external', cwd: '/home/alice-example/project',
  sessionId, version: '2.1.332', entrypoint: 'cli', type, message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] },
  uuid: `uuid-${n}`, timestamp,
}) + '\n';
const PARENT_RECORDS = [
  claudeRecord(PARENT, 1, 'user', 'parent question one', '2026-11-09T09:00:00.000Z'),
  claudeRecord(PARENT, 2, 'assistant', 'parent answer one', '2026-11-09T09:00:05.000Z'),
  claudeRecord(PARENT, 3, 'user', 'parent question two', '2026-11-09T09:10:00.000Z'),
  claudeRecord(PARENT, 4, 'assistant', 'parent answer two', '2026-11-09T09:10:05.000Z'),
];
// The resumed transcript: the parent's last records copied with the parent's id, then its own.
const RESUMED_RECORDS = [...PARENT_RECORDS.slice(2),
  claudeRecord(RESUMED, 5, 'user', 'claude question after the resume', '2026-11-10T08:00:00.000Z'),
  claudeRecord(RESUMED, 6, 'assistant', 'claude answer after the resume', '2026-11-10T08:00:05.000Z')];

const THREAD = '01a06f06-1111-4222-8333-444455556666';
const ROLLOUT = '01a0718c-7777-4888-9999-aaaabbbbcccc';
const codexLine = (o: unknown) => JSON.stringify(o) + '\n';
const codexMeta = (ts: string) => codexLine({ timestamp: ts, type: 'session_meta', payload: { id: THREAD, timestamp: ts, cwd: '/home/alice-example/project', cli_version: '0.160.0', source: 'cli' } });
const codexUser = (ts: string, text: string) => codexLine({ timestamp: ts, type: 'event_msg', payload: { type: 'user_message', message: text } });
const codexAssistant = (ts: string, text: string) => codexLine({ timestamp: ts, type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });

for (const backend of testBackends()) describe(`[${backend}] a resumed session's file has its own page`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let home: string;
  let claudeRoot: string;
  let codexRoot: string;
  let claude: { parent: string; resumed: string };
  let codex: { first: string; next: string };
  const pages = async () => engine.executeRaw<{ session: string; body: string }>(
    "SELECT frontmatter->'transcript_import'->>'session_id' AS session, compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default' ORDER BY slug");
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
    home = mkdtempSync(join(tmpdir(), 'gbrain-resumed-'));
    claudeRoot = join(home, 'claude-projects');
    const project = join(claudeRoot, '-home-alice-example-project');
    mkdirSync(project, { recursive: true });
    claude = { parent: join(project, PARENT + '.jsonl'), resumed: join(project, RESUMED + '.jsonl') };
    writeFileSync(claude.parent, PARENT_RECORDS.join(''));
    writeFileSync(claude.resumed, RESUMED_RECORDS.join(''));
    codexRoot = join(home, 'codex-sessions');
    mkdirSync(join(codexRoot, '2026', '11', '09'), { recursive: true });
    mkdirSync(join(codexRoot, '2026', '11', '10'), { recursive: true });
    codex = {
      first: join(codexRoot, '2026', '11', '09', `rollout-2026-11-09T09-00-00-${THREAD}.jsonl`),
      next: join(codexRoot, '2026', '11', '10', `rollout-2026-11-10T08-00-00-${THREAD}_${ROLLOUT}.jsonl`),
    };
    writeFileSync(codex.first, codexMeta('2026-11-09T09:00:00.000Z') + codexUser('2026-11-09T09:00:01.000Z', 'codex question before the resume')
      + codexAssistant('2026-11-09T09:00:05.000Z', 'codex answer before the resume'));
    writeFileSync(codex.next, codexMeta('2026-11-10T08:00:00.000Z') + codexUser('2026-11-10T08:00:01.000Z', 'codex question after the resume')
      + codexAssistant('2026-11-10T08:00:05.000Z', 'codex answer after the resume'));
    return () => rmSync(home, { recursive: true, force: true });
  });

  for (const first of ['parent', 'resumed'] as const) {
    test(`Claude Code: two pages, ${first} transcript imported first`, async () => {
      const order = first === 'parent' ? [claude.parent, claude.resumed] : [claude.resumed, claude.parent];
      await ingest(order);
      const found = await pages();
      expect(found.map(p => p.session).sort()).toEqual([PARENT, RESUMED].sort());
      const parent = found.find(p => p.session === PARENT)!;
      const resumed = found.find(p => p.session === RESUMED)!;
      expect(parent.body).toContain('parent question one');
      expect(parent.body).not.toContain('claude question after the resume');
      expect(resumed.body).toContain('claude question after the resume');
    }, 120_000);

    test(`Codex: two pages, ${first === 'parent' ? 'first' : 'next'} rollout imported first`, async () => {
      const order = first === 'parent' ? [codex.first, codex.next] : [codex.next, codex.first];
      await ingest(order);
      const found = await pages();
      expect(found.map(p => p.session).sort()).toEqual([THREAD, ROLLOUT].sort());
      expect(found.find(p => p.session === THREAD)!.body).toContain('codex question before the resume');
      expect(found.find(p => p.session === ROLLOUT)!.body).toContain('codex question after the resume');
    }, 120_000);
  }

  test('a re-run writes nothing, and status counts every file as imported', async () => {
    const all = [claude.parent, claude.resumed, codex.first, codex.next];
    await ingest(all);
    expect((await ingest(all)).pages).toMatchObject({ imported: 0, skipped: 4 });
    const roots: HarnessRoot[] = [{ format: 'claude-code', root: claudeRoot, extension: '.jsonl' }, { format: 'codex', root: codexRoot, extension: '.jsonl' }];
    const rows = buildStatusRows(discoverTranscriptFiles(roots), await indexImportedSessions(engine, 'default'), roots);
    expect(rows).toEqual([
      { format: 'claude-code', found: 2, importedSessions: 2, gapFiles: 0 },
      { format: 'codex', found: 2, importedSessions: 2, gapFiles: 0 },
    ]);
  }, 120_000);

  test('a Claude Code file under any other name keeps the session its first record names', async () => {
    const copy = join(home, 'exported-session.jsonl');
    writeFileSync(copy, RESUMED_RECORDS.join(''));
    expect((await ingest([copy])).files[0]!.sessions.map(s => s.sessionId)).toEqual([PARENT]);
  }, 120_000);

  test('the conversation archive still reads the files of one session as one conversation', async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'claude-code', root: claudeRoot, extension: '.jsonl' }, { format: 'codex', root: codexRoot, extension: '.jsonl' }])
      .filter(r => r.harness === 'claude-code' || r.harness === 'codex').filter(r => !r.name.includes('gateway'));
    const result = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:00:00Z'), readers });
    expect(result.errors).toEqual([]);
    const days = (await archivedPages(engine)).filter(p => /^conversations\/(claude-code|codex)\//.test(p.slug));
    for (const harness of ['claude-code', 'codex']) {
      const conversations = new Set(days.filter(p => p.slug.startsWith(`conversations/${harness}/`)).map(p => p.slug.slice(p.slug.lastIndexOf('-'))));
      expect(conversations.size).toBe(1);
    }
    const text = days.map(p => p.body).join('\n');
    for (const turn of ['parent question one', 'claude question after the resume', 'codex question before the resume', 'codex question after the resume']) expect(text).toContain(turn);
    expect(text.split('parent question two').length - 1).toBe(1);
  }, 120_000);
});
