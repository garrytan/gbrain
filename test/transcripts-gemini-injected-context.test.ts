/**
 * Gemini CLI writes context of its own under the user role: every session opens with a `<session_context>` message
 * (date, OS, workspace directories, the directory tree, project memory; environmentContext.ts), and a hook's additional
 * context is wrapped in `<hook_context>`. Gemini CLI leaves user messages that start with either tag out of the history
 * it rebuilds (`isIgnoredUserContent`); the adapter imported them as the person's words, on a session it marks as the
 * owner's. Pinned here: a leading closed block is removed and what the person typed after it is kept (the first prompt
 * can share that message); a closed `<hook_context>` block is removed wherever it sits; an unclosed tag leaves nothing;
 * the session's start, owner basis and the assistant's turns are unchanged. Parser, and ingest on PGLite and Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { geminiCliAdapter } from '../src/core/transcripts/gemini-cli.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ARCHIVE_TIMEZONE_KEY, runTranscriptArchive, setArchiveEnabled, type ArchiveReader } from '../src/core/transcripts/archive.ts';
import { fileArchiveReaders } from '../src/core/transcripts/archive-readers.ts';
import { archivedPages } from './helpers/transcript-archive.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';
import { resetPgliteState, truncateCascade } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';

const SESSION = '7c1d2e3f-aaaa-4bbb-8ccc-0123456789ab';
const CONTEXT = [
  '<session_context>',
  'This is the Gemini CLI. We are setting up the context for our chat.',
  "Today's date is Thursday, November 12, 2026 (formatted according to the user's locale).",
  'My operating system is: linux',
  "The project's temporary directory is: /home/alice-example/.gemini/tmp/acme-example",
  '- **Workspace Directories:**',
  '  - /home/alice-example/acme-example',
  '- **Directory Structure:**',
  '',
  '/home/alice-example/acme-example/',
  '├───package.json',
  '└───src/',
  '</session_context>',
].join('\n');
const HOOK = '<hook_context>\nRecent commits: fix login redirect; bump deps\n</hook_context>';

const header = { sessionId: SESSION, projectHash: 'proj-acme', startTime: '2026-11-12T10:00:00.000Z', kind: 'main' };
const user = (id: string, ts: string, text: string) => ({ id, timestamp: ts, type: 'user', content: [{ text }] });
const gemini = (id: string, ts: string, text: string) => ({ id, timestamp: ts, type: 'gemini', content: [{ text }] });

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-gemini-context-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function sessionFile(records: unknown[]): string {
  const chats = join(dir, `p-${Math.random().toString(36).slice(2)}`, 'chats');
  mkdirSync(chats, { recursive: true });
  const file = join(chats, 'session-2026-11-12T10-00-7c1d2e3f.jsonl');
  writeFileSync(file, [header, ...records].map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

async function parse(file: string): Promise<ParsedSession[]> {
  const out: ParsedSession[] = [];
  const gen = geminiCliAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { out.push(step.value); step = await gen.next(); }
  return out;
}

describe('Gemini CLI: context the CLI writes under the user role', () => {
  test('the session context and a hook context of their own are left out; the session is otherwise unchanged', async () => {
    const [session] = await parse(sessionFile([
      user('c1', '2026-11-12T10:00:00.500Z', CONTEXT),
      user('k1', '2026-11-12T10:00:00.600Z', HOOK),
      user('u1', '2026-11-12T10:00:01.000Z', 'fix the login test'),
      gemini('g1', '2026-11-12T10:00:09.000Z', 'The redirect URL was stale; fixed.'),
    ]));
    expect(session!.messages.map(m => `${m.role}: ${m.text}`)).toEqual(['user: fix the login test', 'assistant: The redirect URL was stale; fixed.']);
    expect(session!.meta.ownerBasis).toBe('session_user');
    expect(session!.meta.startedAt).toBe('2026-11-12T10:00:00.000Z');
  });

  test('a prompt sharing the message with the context is kept, and a hook context after a prompt is removed', async () => {
    const [session] = await parse(sessionFile([
      user('c1', '2026-11-12T10:00:00.500Z', `${CONTEXT}\n\nwhy does the build fail?`),
      gemini('g1', '2026-11-12T10:00:05.000Z', 'A missing dependency.'),
      user('u2', '2026-11-12T10:01:00.000Z', `add it to package.json\n\n${HOOK}`),
      gemini('g2', '2026-11-12T10:01:05.000Z', 'Added.'),
    ]));
    expect(session!.messages.map(m => m.text)).toEqual(['why does the build fail?', 'A missing dependency.', 'add it to package.json', 'Added.']);
    expect(session!.messages.some(m => m.text.includes('Directory Structure') || m.text.includes('Recent commits'))).toBe(false);
  });

  test('an unclosed tag leaves nothing; text that only mentions a tag is kept', async () => {
    const [session] = await parse(sessionFile([
      user('c1', '2026-11-12T10:00:00.500Z', '<session_context>\nThis is the Gemini CLI. We are setting up the context for our chat.'),
      user('u1', '2026-11-12T10:00:01.000Z', 'what does the <session_context> tag do?'),
      gemini('g1', '2026-11-12T10:00:05.000Z', 'It carries the environment.'),
    ]));
    expect(session!.messages.map(m => m.text)).toEqual(['what does the <session_context> tag do?', 'It carries the environment.']);
  });
});

for (const backend of testBackends()) describe(`[${backend}] transcripts ingest of a Gemini CLI session`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let reset: () => Promise<void>;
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
  beforeEach(async () => { await reset(); });

  test("the page holds the person's turns, not the environment preamble", async () => {
    const file = sessionFile([
      user('c1', '2026-11-12T10:00:00.500Z', CONTEXT),
      user('u1', '2026-11-12T10:00:01.000Z', 'fix the login test'),
      gemini('g1', '2026-11-12T10:00:09.000Z', 'The redirect URL was stale; fixed.'),
    ]);
    expect((await runTranscriptsIngest(engine, { paths: [file], sourceId: 'default' })).pages.imported).toBe(1);
    const [page] = await engine.executeRaw<{ body: string }>("SELECT compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL AND source_id = 'default'");
    expect(page!.body).toContain('fix the login test');
    expect(page!.body).not.toContain('This is the Gemini CLI');
    expect(page!.body).not.toContain('package.json');
  }, 120_000);

  test('a day archived with the preamble as a user turn is rewritten without it, not kept', async () => {
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const file = sessionFile([
      user('c1', '2026-11-12T10:00:00.500Z', CONTEXT),
      user('u1', '2026-11-12T10:00:01.000Z', 'fix the login test'),
      gemini('g1', '2026-11-12T10:00:09.000Z', 'The redirect URL was stale; fixed.'),
    ]);
    // The session as a reader without this rule gave it: the preamble as the person's first turn.
    const before: ArchiveReader = {
      harness: 'gemini-cli', name: 'gemini-cli-files',
      list: async () => [{ harness: 'gemini-cli', conversationKey: SESSION, via: 'file', session: {
        meta: { harness: 'gemini-cli', sessionId: SESSION, startedAt: '2026-11-12T10:00:00.000Z', raw: { session_id: SESSION, source_path: file, mutable_clean_parse: false } },
        messages: [
          { role: 'user', timestamp: '2026-11-12T10:00:00.500Z', text: CONTEXT },
          { role: 'user', timestamp: '2026-11-12T10:00:01.000Z', text: 'fix the login test' },
          { role: 'assistant', timestamp: '2026-11-12T10:00:09.000Z', text: 'The redirect URL was stale; fixed.' },
        ] } }],
    };
    await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-12T12:00:00Z'), readers: [before] });
    expect((await archivedPages(engine)).map(p => p.body).join('\n')).toContain('This is the Gemini CLI');
    const root = join(file, '..', '..', '..');
    const readers = fileArchiveReaders([{ format: 'gemini-cli', root, extension: '.jsonl', extensions: ['.jsonl', '.json'] }]).filter(r => r.name !== 'openclaw-gateway');
    const second = await runTranscriptArchive(engine, { mode: 'run', now: new Date('2026-11-12T12:30:00Z'), readers });
    expect(second.days.filter(d => d.harness === 'gemini-cli').map(d => d.status)).toEqual(['written']);
    const text = (await archivedPages(engine)).map(p => p.body).join('\n');
    expect(text).toContain('fix the login test');
    expect(text).not.toContain('This is the Gemini CLI');
  }, 120_000);
});
