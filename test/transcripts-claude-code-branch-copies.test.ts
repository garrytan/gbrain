/**
 * Claude Code's /branch and the Agent SDK's forkSession write a new session file that starts with a copy of the source
 * session's records: each copy carries the new sessionId, a new uuid, `forkedFrom: {sessionId: <source>, messageUuid}`
 * and its source timestamp (the last copy restamped to the fork time). The import reader took the copies as the new
 * session's own turns: the branch's page repeated the source conversation and was dated on the source's first day, and
 * the archive wrote the source's messages again under the branch, on the source's days. Pinned here: the reader skips
 * copied records, so the branch holds its own turns and is dated by them; a file with copies only imports nothing; a
 * record whose forkedFrom names its own session is kept; ingest and the archive write each turn under one conversation.
 * PGLite, and Postgres with DATABASE_URL; synthetic sessions only.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { parseClaudeSessionFile } from '../src/core/transcripts/claude-code-jsonl.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { archivedPages } from './helpers/transcript-archive.ts';

const SOURCE = '2b7c9d1e-3f4a-4b5c-8d6e-7f8091a2b3c4';
const BRANCH = '9e8d7c6b-5a49-4382-9170-6f5e4d3c2b1a';
const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
const record = (sessionId: string, uuid: string, parentUuid: string | null, type: 'user' | 'assistant', text: string, timestamp: string, extra: Record<string, unknown> = {}) =>
  ({ parentUuid, isSidechain: false, userType: 'external', cwd: '/home/alice-example/project', sessionId, version: '2.1.302', entrypoint: 'cli', type,
    message: { role: type, content: type === 'user' ? text : [{ type: 'text', text }] }, uuid, timestamp, ...extra });

const SOURCE_RECORDS = [
  record(SOURCE, 's1', null, 'user', 'Draft the migration plan', '2026-11-09T09:00:00.000Z'),
  record(SOURCE, 's2', 's1', 'assistant', 'Plan: copy, verify, switch.', '2026-11-09T09:00:10.000Z'),
  record(SOURCE, 's3', 's2', 'user', 'Add a rollback step', '2026-11-09T09:05:00.000Z'),
  record(SOURCE, 's4', 's3', 'assistant', 'Added: keep the old table for a day.', '2026-11-09T09:05:10.000Z'),
];
/** /branch on 10 November: every source record copied under the branch's id, the last one restamped, then new turns. */
const BRANCH_RECORDS: Array<Record<string, unknown>> = [
  ...SOURCE_RECORDS.map((r, i) => ({
    ...r, sessionId: BRANCH, uuid: `b${i + 1}`, parentUuid: i === 0 ? null : `b${i}`,
    timestamp: i === SOURCE_RECORDS.length - 1 ? '2026-11-10T08:00:00.000Z' : r.timestamp,
    forkedFrom: { sessionId: SOURCE, messageUuid: r.uuid },
  })),
  record(BRANCH, 'b5', 'b4', 'user', 'Instead, try the dual-write approach', '2026-11-10T08:01:00.000Z'),
  record(BRANCH, 'b6', 'b5', 'assistant', 'Dual-write plan: write both, backfill, switch reads.', '2026-11-10T08:01:20.000Z'),
];

describe('Claude Code: records a branch copied from its source session', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-branch-copies-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });
  const write = (name: string, records: Array<Record<string, unknown>>) => {
    const path = join(dir, name + '.jsonl');
    writeFileSync(path, records.map(line).join(''));
    return path;
  };

  test('the import reader skips them: the branch holds its own turns and starts when it was branched', () => {
    const parsed = parseClaudeSessionFile(write(BRANCH, BRANCH_RECORDS));
    expect(parsed.sessionId).toBe(BRANCH);
    expect(parsed.turns.map(t => t.text)).toEqual(['Instead, try the dual-write approach', 'Dual-write plan: write both, backfill, switch reads.']);
    expect(parsed.startedAt).toBe('2026-11-10T08:01:00.000Z');
    expect(parsed.interactive).toBe(true);
  });

  test('a branch with no turn of its own has nothing to import, and a forkedFrom naming its own session is kept', () => {
    expect(parseClaudeSessionFile(write('copies-only', BRANCH_RECORDS.slice(0, 4))).turns).toEqual([]);
    const self = parseClaudeSessionFile(write('self', [record(BRANCH, 'x1', null, 'user', 'kept', '2026-11-10T09:00:00.000Z', { forkedFrom: { sessionId: BRANCH, messageUuid: 'x0' } })]));
    expect(self.turns.map(t => t.text)).toEqual(['kept']);
  });
});

for (const backend of testBackends()) describe(`[${backend}] a branch and its source session`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let home: string;
  let root: string;
  let files: string[];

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
    home = mkdtempSync(join(tmpdir(), 'gbrain-branch-copies-db-'));
    root = join(home, 'claude-projects');
    const project = join(root, '-home-alice-example-project');
    mkdirSync(project, { recursive: true });
    files = [join(project, SOURCE + '.jsonl'), join(project, BRANCH + '.jsonl')];
    writeFileSync(files[0]!, SOURCE_RECORDS.map(line).join(''));
    writeFileSync(files[1]!, BRANCH_RECORDS.map(line).join(''));
    return () => rmSync(home, { recursive: true, force: true });
  });

  test("transcripts ingest: the branch's page holds only its own turns, dated the day it was branched", async () => {
    await runTranscriptsIngest(engine, { paths: files, sourceId: 'default' });
    const rows = await engine.executeRaw<{ slug: string; session: string; body: string }>(
      "SELECT slug, frontmatter->'transcript_import'->>'session_id' AS session, compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default'");
    const branch = rows.find(r => r.session === BRANCH)!;
    expect(branch.slug).toContain('2026-11-10-claude-code-');
    expect(branch.body).toContain('Instead, try the dual-write approach');
    expect(branch.body).not.toContain('Draft the migration plan');
    expect(rows.find(r => r.session === SOURCE)!.body).toContain('Draft the migration plan');
  }, 120_000);

  test('the archive writes each message under one conversation', async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }]).filter(r => r.name !== 'openclaw-gateway');
    expect((await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:00:00Z'), readers })).errors).toEqual([]);
    const text = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/claude-code/')).map(p => p.body).join('\n');
    for (const turn of ['Draft the migration plan', 'Added: keep the old table for a day.', 'Instead, try the dual-write approach']) {
      expect({ turn, copies: text.split(turn).length - 1 }).toEqual({ turn, copies: 1 });
    }
  }, 120_000);

  test("a branch day archived with the copies before is rewritten without them, not kept", async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }]).filter(r => r.name !== 'openclaw-gateway');
    // The records as a reader without the rule took them: the branch's own.
    writeFileSync(files[1]!, BRANCH_RECORDS.map(({ forkedFrom: _from, ...rest }) => rest).map(line).join(''));
    await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:00:00Z'), readers });
    writeFileSync(files[1]!, BRANCH_RECORDS.map(line).join(''));
    const second = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-10T12:30:00Z'), readers });
    expect(second.days.filter(d => d.day === '2026-11-10').map(d => d.status)).toEqual(['written']);
    const branchDay = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/claude-code/2026-11-10/'))!;
    expect(branchDay.body).toContain('Instead, try the dual-write approach');
    expect(branchDay.body).not.toContain('Added: keep the old table for a day.');
  }, 120_000);
});
