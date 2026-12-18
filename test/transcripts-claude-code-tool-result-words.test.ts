/**
 * Claude Code hands some of the person's words to the model inside a tool result, never as a user line: the reason
 * typed when rejecting a tool call (after the fixed "To tell you how to proceed, the user said:", sometimes followed by
 * a fixed note) and the answers to AskUserQuestion (`User has answered your questions: "<q>"="<a>", …`). The import
 * reader rendered every tool result as `[tool result]`, so the session page and the archive lost them. Pinned here: each
 * becomes a user turn after the record's own, string or block content; a rejection without a reason, the sentence Claude
 * Code writes when the person asks to clarify, empty answers and ordinary tool output add nothing. PGLite and Postgres.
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

const SID = '3a4b5c6d-7e8f-4a9b-8c0d-1e2f3a4b5c6d';
const base = { isSidechain: false, userType: 'external', cwd: '/home/alice-example/project', sessionId: SID, version: '2.1.321', entrypoint: 'cli' };
const line = (o: Record<string, unknown>) => JSON.stringify(o) + '\n';
const REJECTED = "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). To tell you how to proceed, the user said:\n";
const prompt = (uuid: string, ts: string, text: string) => line({ ...base, parentUuid: null, type: 'user', message: { role: 'user', content: text }, uuid, timestamp: ts });
const call = (uuid: string, ts: string, id: string, name: string) => line({ ...base, parentUuid: null, type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: {} }] }, uuid, timestamp: ts });
const reply = (uuid: string, ts: string, text: string) => line({ ...base, parentUuid: null, type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, uuid, timestamp: ts });
const result = (uuid: string, ts: string, id: string, content: unknown, extra: Record<string, unknown> = {}) =>
  line({ ...base, parentUuid: null, type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, ...extra }] }, uuid, timestamp: ts });

const SESSION = [
  prompt('u1', '2026-11-12T09:00:00.000Z', 'Clean up the build directory'),
  call('a1', '2026-11-12T09:00:05.000Z', 't1', 'Bash'),
  result('r1', '2026-11-12T09:00:20.000Z', 't1', REJECTED + 'Only delete build/tmp, keep the release artifacts', { is_error: true }),
  reply('a2', '2026-11-12T09:00:25.000Z', 'Understood: only build/tmp.'),
  call('a3', '2026-11-12T09:01:00.000Z', 't2', 'AskUserQuestion'),
  result('r2', '2026-11-12T09:01:30.000Z', 't2', 'User has answered your questions: "Which branch should I deploy?"="staging", "Notify the team?"="Yes, in #deploys". You can now continue with the user\'s answers in mind.'),
  reply('a4', '2026-11-12T09:01:35.000Z', 'Deploying staging.'),
];

describe('Claude Code: the person\'s words inside a tool result', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'gbrain-tool-result-words-'));
    return () => rmSync(dir, { recursive: true, force: true });
  });
  const parse = (lines: string[]) => {
    const path = join(dir, SID + '.jsonl');
    writeFileSync(path, lines.join(''));
    return parseClaudeSessionFile(path).turns.map(t => `${t.role}: ${t.text}`);
  };

  test('a rejection reason and AskUserQuestion answers become user turns after the record\'s own', () => {
    expect(parse(SESSION)).toEqual([
      'user: Clean up the build directory',
      'assistant: [tool: Bash]',
      'user: [tool result]',
      'user: Only delete build/tmp, keep the release artifacts',
      'assistant: Understood: only build/tmp.',
      'assistant: [tool: AskUserQuestion]',
      'user: [tool result]',
      'user: "Which branch should I deploy?"="staging", "Notify the team?"="Yes, in #deploys"',
      'assistant: Deploying staging.',
    ]);
  });

  test('block content and the trailing note; nothing for a bare rejection, a clarify request, empty answers or tool output', () => {
    expect(parse([
      prompt('u1', '2026-11-12T09:00:00.000Z', 'Run the migration'),
      result('r1', '2026-11-12T09:00:10.000Z', 't1', [{ type: 'text', text: REJECTED + "try it on the copy first\n\nNote: The user's next message may contain a correction or preference." }], { is_error: true }),
      result('r2', '2026-11-12T09:00:20.000Z', 't2', "The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.", { is_error: true }),
      result('r3', '2026-11-12T09:00:30.000Z', 't3', REJECTED + 'The user wants to clarify these questions.'),
      result('r4', '2026-11-12T09:00:40.000Z', 't4', "User has answered your questions: . You can now continue with the user's answers in mind."),
      result('r5', '2026-11-12T09:00:50.000Z', 't5', 'total 0\ndrwxr-xr-x  2 alice-example staff  64 build'),
    ]).filter(t => t !== 'user: [tool result]')).toEqual(['user: Run the migration', 'user: try it on the copy first']);
  });
});

for (const backend of testBackends()) describe(`[${backend}] the session page and the archive keep them`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
  let home: string;
  let root: string;
  let file: string;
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
    home = mkdtempSync(join(tmpdir(), 'gbrain-tool-result-words-db-'));
    root = join(home, 'claude-projects');
    mkdirSync(join(root, '-home-alice-example-project'), { recursive: true });
    file = join(root, '-home-alice-example-project', SID + '.jsonl');
    writeFileSync(file, SESSION.join(''));
    return () => rmSync(home, { recursive: true, force: true });
  });

  test('transcripts ingest and an archive pass both hold the reason and the answers', async () => {
    await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' });
    const [page] = await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default' AND slug LIKE 'conversations/sessions/%'");
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const readers = fileArchiveReaders([{ format: 'claude-code', root, extension: '.jsonl' }]).filter(r => r.name !== 'openclaw-gateway');
    expect((await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-12T12:00:00Z'), readers })).errors).toEqual([]);
    const day = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/claude-code/')).map(p => p.body).join('\n');
    for (const body of [page!.body, day]) {
      expect(body).toContain('Only delete build/tmp, keep the release artifacts');
      expect(body).toContain('"Which branch should I deploy?"="staging"');
    }
  }, 120_000);
});
