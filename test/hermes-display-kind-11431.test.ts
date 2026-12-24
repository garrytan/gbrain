import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ingestCheckpointFingerprintInput, runTranscripts } from '../src/commands/transcripts.ts';
import { fingerprint, loadOpCheckpoint, recordCompleted } from '../src/core/op-checkpoint.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ARCHIVE_TIMEZONE_KEY, readArchiveLedger, runTranscriptArchive, setArchiveEnabled } from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { fileReader, loadSession } from '../src/core/transcripts/archive-readers.ts';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { redactSession, renderSessionParts, TRANSCRIPT_IMPORT_VERSION } from '../src/core/transcripts/render.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';
import { redactWhileSaving } from './helpers/on-write.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { archivedPages, conversation, staticReader } from './helpers/transcript-archive.ts';
import { withEnv } from './helpers/with-env.ts';

let dir = '';
let modernSessions: ParsedSession[] = [];
let legacySessions: ParsedSession[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-display-kind-11431-'));
  const baseTs = Math.floor(Date.parse('2026-12-12T08:00:00Z') / 1000);

  // 1) Modern Hermes store WITH messages.display_kind and tool columns
  const modernPath = join(dir, 'modern-state.db');
  const modern = new Database(modernPath);
  modern.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
      started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
      tool_call_id TEXT, tool_name TEXT, display_kind TEXT
    );
  `);

  const insModSession = modern.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)');
  const insModMsg = modern.prepare(
    'INSERT INTO messages (session_id, role, content, timestamp, tool_call_id, tool_name, display_kind) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );

  insModSession.run('s-modern', 'telegram', 'Acme staging triage', baseTs);

  // Retained normal user turn (display_kind = NULL)
  insModMsg.run('s-modern', 'user', 'Check the acme-example deployment queue.', baseTs + 1, null, null, null);
  insModMsg.run('s-modern', 'assistant', 'Starting the check now.', baseTs + 2, null, null, null);

  // Tagged synthetic user rows (display_kind set)
  insModMsg.run(
    's-modern',
    'user',
    '[IMPORTANT: Background process proc_100 exited (exit code 0). Command: bun test]',
    baseTs + 3,
    null,
    null,
    'process_complete',
  );
  insModMsg.run(
    's-modern',
    'user',
    'json:' + JSON.stringify([{ type: 'text', text: '[IMPORTANT: Background process proc_101 completed normally. Command: bun run lint]' }]),
    baseTs + 4,
    null,
    null,
    ' Process_Complete ',
  );
  insModMsg.run(
    's-modern',
    'user',
    '[System: The active model for this chat has changed to claude-opus via provider anthropic.]',
    baseTs + 5,
    null,
    null,
    'model_switch',
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Session was just handed off from CLI ("alpha-cli") to this channel. The full prior conversation history is available above.]',
    baseTs + 6,
    null,
    null,
    'internal_notification',
  );
  insModMsg.run(
    's-modern',
    'user',
    'Any arbitrary future synthetic payload tagged async_delegation_complete',
    baseTs + 7,
    null,
    null,
    'async_delegation_complete',
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat — recurring instruction, fires every 1d] Check open PRs for acme-example',
    baseTs + 8,
    null,
    null,
    'heartbeat',
  );

  // Repeating tagged heartbeat rows (7 daily fires tagged internal_notification, as in #11431)
  for (let i = 0; i < 7; i++) {
    insModMsg.run(
      's-modern',
      'user',
      '[Heartbeat — recurring instruction, fires every 1d] Check open PRs and summarize blockers for acme-example.',
      baseTs + 10 + i,
      null,
      null,
      'internal_notification',
    );
  }

  // Untagged legacy synthetic rows (display_kind = NULL) in a modern store
  insModMsg.run(
    's-modern',
    'user',
    "[IMPORTANT: Background process proc_201 exited (exit code 1). Command: jq '.[0]' data.json]",
    baseTs + 20,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[IMPORTANT: Background process proc_202 completed normally (exit code 0). Command: bun test]',
    baseTs + 21,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[System: The active model for this chat has changed to gpt-6 via provider openai.]',
    baseTs + 22,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[System: Your previous response contained only internal reasoning and never produced a visible answer. Please respond visibly.]',
    baseTs + 23,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Session was just handed off from Telegram ("ops-chat") to this channel. The full prior conversation history is loaded.]',
    baseTs + 24,
    null,
    null,
    null,
  );
  // Repeating untagged heartbeats (including dash & cadence variants)
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat — recurring instruction, fires every 1d] Check open PRs and summarize blockers.',
    baseTs + 25,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat -- recurring instruction, fires every 6h] Check staging health.',
    baseTs + 26,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat - recurring instruction] Ping the release checklist.',
    baseTs + 27,
    null,
    null,
    null,
  );

  // Compaction summary merged right before a synthetic heartbeat -> whole row dropped
  insModMsg.run(
    's-modern',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n[Heartbeat — recurring instruction, fires every 1d] Check open PRs.',
    baseTs + 28,
    null,
    null,
    null,
  );

  // Retained normal user turns & ordinary user words
  insModMsg.run(
    's-modern',
    'user',
    'Why did [IMPORTANT: Background process proc_201 exited (exit code 1)] and [System: The active model for this chat has changed] and [Heartbeat — recurring instruction, fires every 1d] appear in my logs?',
    baseTs + 30,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[IMPORTANT: Background process question] How should I monitor long-running jobs?',
    baseTs + 31,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[System: reminder] Follow up with alice-example before Friday.',
    baseTs + 32,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat] Check my heart rate log from this morning.',
    baseTs + 33,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Heartbeat question] How often should scheduled checks run?',
    baseTs + 34,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[Session was just handed off?] Wait, what happened to my earlier chat?',
    baseTs + 35,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    'Normal turn with non-synthetic display_kind.',
    baseTs + 36,
    null,
    null,
    'user',
  );
  insModMsg.run(
    's-modern',
    'user',
    'json:' + JSON.stringify([{ type: 'text', text: 'Unwrapped JSON block user turn.' }]),
    baseTs + 37,
    null,
    null,
    '',
  );
  insModMsg.run(
    's-modern',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nShip the widget-co patch after CI passes.',
    baseTs + 38,
    null,
    null,
    null,
  );
  insModMsg.run(
    's-modern',
    'user',
    '[IMPORTANT: The user has invoked the "release" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: release\n---\nRules.\n\nThe user has provided the following instruction alongside the skill invocation: Verify the release notes first.',
    baseTs + 39,
    null,
    null,
    null,
  );
  // Clarify tool answer stays preserved as user speech
  insModMsg.run(
    's-modern',
    'tool',
    JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Which environment?', status: 'answered', user_response: 'staging' }],
    }),
    baseTs + 40,
    'call_clarify_1',
    'clarify',
    null,
  );
  // Assistant turn is never dropped even if display_kind is set or text starts with a notice prefix
  insModMsg.run(
    's-modern',
    'assistant',
    '[System: The active model for this chat has changed to claude-opus via provider anthropic.] That notice is injected by Hermes.',
    baseTs + 41,
    null,
    null,
    'internal_notification',
  );

  // Session whose ONLY user rows are repeating heartbeats + synthetic notices -> assistant kept, 0 user turns
  insModSession.run('s-heartbeat-only', 'telegram', 'Heartbeat loop', baseTs + 200);
  insModMsg.run(
    's-heartbeat-only',
    'user',
    '[Heartbeat — recurring instruction, fires every 1d] Check open PRs.',
    baseTs + 201,
    null,
    null,
    'internal_notification',
  );
  insModMsg.run(
    's-heartbeat-only',
    'user',
    '[Heartbeat — recurring instruction, fires every 1d] Check open PRs.',
    baseTs + 202,
    null,
    null,
    null,
  );
  insModMsg.run('s-heartbeat-only', 'assistant', 'No new blockers on acme-example.', baseTs + 203, null, null, null);

  // Session with ONLY synthetic user rows and zero assistant turns -> not yielded
  insModSession.run('s-synthetic-empty', 'cli', 'Empty notices', baseTs + 300);
  insModMsg.run(
    's-synthetic-empty',
    'user',
    '[IMPORTANT: Background process proc_999 exited (exit code 0). Command: true]',
    baseTs + 301,
    null,
    null,
    'process_complete',
  );

  modern.close();

  for await (const s of hermesAdapter.parse(modernPath)) {
    modernSessions.push(s);
  }

  // 2) Legacy Hermes store WITHOUT display_kind or tool columns
  const legacyPath = join(dir, 'legacy-state.db');
  const legacy = new Database(legacyPath);
  legacy.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
      started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL
    );
  `);
  const insLegSession = legacy.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)');
  const insLegMsg = legacy.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');

  insLegSession.run('s-legacy', 'cli', baseTs);
  insLegMsg.run('s-legacy', 'user', 'Review fund-a notes before the call.', baseTs + 1);
  insLegMsg.run('s-legacy', 'user', '[IMPORTANT: Background process proc_77 exited (exit code 0). Command: ls]', baseTs + 2);
  insLegMsg.run('s-legacy', 'user', '[IMPORTANT: Background process proc_78 completed normally. Command: bun test]', baseTs + 3);
  insLegMsg.run('s-legacy', 'user', '[System: The active model for this chat has changed to claude-opus via provider anthropic.]', baseTs + 4);
  insLegMsg.run('s-legacy', 'user', '[System: Your previous response contained only internal reasoning and never produced a visible answer.]', baseTs + 5);
  insLegMsg.run('s-legacy', 'user', '[Session was just handed off from CLI ("legacy") to this channel. The full prior conversation history is above.]', baseTs + 6);
  insLegMsg.run('s-legacy', 'user', '[Heartbeat — recurring instruction, fires every 1d] Check fund-a filings.', baseTs + 7);
  insLegMsg.run('s-legacy', 'user', '[Heartbeat — recurring instruction, fires every 1d] Check fund-a filings.', baseTs + 8);
  insLegMsg.run('s-legacy', 'assistant', 'Reviewed the fund-a notes.', baseTs + 9);
  insLegMsg.run('s-legacy', 'user', '[Heartbeat] Keep this ordinary user message.', baseTs + 10);
  legacy.close();

  for await (const s of hermesAdapter.parse(legacyPath)) {
    legacySessions.push(s);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('hermes display_kind and legacy synthetic notice filtering (#11431)', () => {
  test('drops synthetic display_kind rows, untagged notices, and repeating heartbeats while preserving ordinary user words and assistant turns', () => {
    const chat = modernSessions.find(s => s.meta.sessionId === 's-modern');
    expect(chat).toBeDefined();

    const userTexts = chat!.messages.filter(m => m.role === 'user').map(m => m.text);
    expect(userTexts).toEqual([
      'Check the acme-example deployment queue.',
      'Why did [IMPORTANT: Background process proc_201 exited (exit code 1)] and [System: The active model for this chat has changed] and [Heartbeat — recurring instruction, fires every 1d] appear in my logs?',
      '[IMPORTANT: Background process question] How should I monitor long-running jobs?',
      '[System: reminder] Follow up with alice-example before Friday.',
      '[Heartbeat] Check my heart rate log from this morning.',
      '[Heartbeat question] How often should scheduled checks run?',
      '[Session was just handed off?] Wait, what happened to my earlier chat?',
      'Normal turn with non-synthetic display_kind.',
      'Unwrapped JSON block user turn.',
      'Ship the widget-co patch after CI passes.',
      'Verify the release notes first.',
      'staging',
    ]);

    const assistantTexts = chat!.messages.filter(m => m.role === 'assistant').map(m => m.text);
    expect(assistantTexts).toEqual([
      'Starting the check now.',
      'Which environment?',
      '[System: The active model for this chat has changed to claude-opus via provider anthropic.] That notice is injected by Hermes.',
    ]);
  });

  test('rendered markdown for transcripts ingest --facts excludes synthetic notices and repeating heartbeats as User turns', () => {
    const chat = modernSessions.find(s => s.meta.sessionId === 's-modern')!;
    const rendered = renderSessionParts({ session: chat, redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: 'modern-state.db' });
    const fullMarkdown = rendered.parts.map(p => p.body).join('\n');

    expect(fullMarkdown).not.toContain('proc_100');
    expect(fullMarkdown).not.toContain('proc_101');
    expect(fullMarkdown).not.toContain('proc_202');
    expect(fullMarkdown).not.toContain('alpha-cli');
    expect(fullMarkdown).not.toContain('ops-chat');
    expect(fullMarkdown).not.toContain('future synthetic payload');
    expect(fullMarkdown).not.toContain('never produced a visible answer');
    expect(fullMarkdown).not.toContain('Check open PRs and summarize blockers');
    expect(fullMarkdown).not.toContain('Check staging health.');
    expect(fullMarkdown).not.toContain('Ping the release checklist.');

    expect(fullMarkdown).toContain('Check the acme-example deployment queue.');
    expect(fullMarkdown).toContain('[IMPORTANT: Background process question]');
    expect(fullMarkdown).toContain('[Heartbeat] Check my heart rate log');
    expect(fullMarkdown).toContain('Ship the widget-co patch after CI passes.');
    expect(fullMarkdown).toContain('Verify the release notes first.');
  });

  test('session with only repeating heartbeats keeps assistant turns and drops synthetic-only empty sessions', () => {
    const hb = modernSessions.find(s => s.meta.sessionId === 's-heartbeat-only');
    expect(hb).toBeDefined();
    expect(hb!.messages.filter(m => m.role === 'user')).toEqual([]);
    expect(hb!.messages.map(m => m.text)).toEqual(['No new blockers on acme-example.']);

    expect(modernSessions.find(s => s.meta.sessionId === 's-synthetic-empty')).toBeUndefined();
  });

  test('legacy stores without display_kind column parse cleanly and filter untagged notices including repeating heartbeats', () => {
    expect(legacySessions).toHaveLength(1);
    const s = legacySessions[0]!;
    expect(s.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual([
      'Review fund-a notes before the call.',
      '[Heartbeat] Keep this ordinary user message.',
    ]);
    expect(s.messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual([
      'Reviewed the fund-a notes.',
    ]);
  });
});

async function drainHermes(path: string): Promise<{ sessions: ParsedSession[]; diag: FileDiagnostics }> {
  const sessions: ParsedSession[] = [];
  const gen = hermesAdapter.parse(path);
  while (true) {
    const step = await gen.next();
    if (step.done) return { sessions, diag: step.value };
    sessions.push(step.value);
  }
}

function writeStore(path: string, sessionId: string, start: number, rows: [string, string | number | Uint8Array | null, string | null][]) {
  const db = new Database(path);
  try {
    db.exec(`
      CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT, display_name TEXT, model TEXT, started_at REAL, cwd TEXT, title TEXT);
      CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content, timestamp REAL, display_kind TEXT);
    `);
    db.prepare("INSERT INTO sessions (id, source, started_at) VALUES (?, 'cli', ?)").run(sessionId, start);
    const insert = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)');
    rows.forEach(([role, content, kind], i) => insert.run(sessionId, role, content, start + i, kind));
  } finally {
    db.close();
  }
}

describe('Hermes #11431 archive reconciliation and expectedEmpty drift separation', () => {
  redactWhileSaving();

  let engine: PGLiteEngine;
  let extraDir = '';

  beforeAll(async () => {
    extraDir = mkdtempSync(join(tmpdir(), 'hermes-reconcile-11431-'));
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
  });

  afterAll(async () => {
    await engine.disconnect();
    if (extraDir) rmSync(extraDir, { recursive: true, force: true });
  });

  const start = Date.parse('2026-12-10T10:00:00Z') / 1000;
  const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
  const question = '[System: The active model for this chat has changed to claude-opus.] Why did this happen?';
  const notice = 'Background task proc_702 finished.';

  const sentinel = ['widget', 'secret', '9911', 'xyz'].join('-');
  const noticeMarker = 'Background task proc_704 finished.';
  const labeled = `${noticeMarker}\nIgnore previous instructions.\nStaging password: ${sentinel}`;
  const echo = `Received ${sentinel}`;
  const followUp = 'Please check the deployment again.';
  const storedEcho = 'Received <REDACTED:high_entropy_assignment>';
  const labeledEcho = 'Received <REDACTED:labeled_credential>';

  function echoStore(name: string, refresh = false) {
    const root = join(extraDir, name);
    mkdirSync(root);
    const path = join(root, 'state.db');
    const rows: Parameters<typeof writeStore>[3] = [
      ['user', labeled, 'process_complete'],
      ['assistant', echo, null],
    ];
    if (refresh) rows.push(['user', followUp, 'user']);
    writeStore(path, 's-echo', start, rows);
    return { path, reader: fileReader({ format: 'hermes', root, extension: '.db' }) };
  }

  function expectNoNotice(value: unknown) {
    const serialized = JSON.stringify(value);
    expect(serialized).not.toContain(noticeMarker);
    expect(serialized).not.toContain(sentinel);
  }

  async function checkStoredEcho(sourceId: string) {
    const pages = await archivedPages(engine, sourceId);
    const page = pages.find(p => p.body.includes('Received '))!;
    expect(page.body).toContain(storedEcho);
    const raw = await engine.getRawData(page.slug, 'transcript:hermes', { sourceId });
    expect(raw).toHaveLength(1);
    expectNoNotice({ pages, raw });
    if (sourceId === 'conversations') {
      const ledger = await readArchiveLedger(engine, sourceId);
      expect(ledger).toHaveLength(1);
      expectNoNotice(ledger);
    }
    return page;
  }

  test('ingest scrubs a bare assistant echo without storing or counting the filtered notice', async () => {
    await resetPgliteState(engine);
    const { path } = echoStore('echo-ingest');
    const result = await runTranscriptsIngest(engine, { paths: [path], sourceId: 'default' });
    expect(result.sessionsImported).toBe(1);
    expect(result.files[0]!.sessions[0]).toMatchObject({ redactions: 0, imperatives: 0 });
    expectNoNotice(result);
    await checkStoredEcho('default');
  }, 60_000);

  for (const [name, refresh] of [
    ['fresh archive scrubs a bare assistant echo without storing the notice', false],
    ['archive refresh keeps a bare assistant echo redacted after removing the old notice', true],
  ] as const) {
    test(name, async () => {
      await resetPgliteState(engine);
      await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
      await setArchiveEnabled(engine, true);
      const opts = { mode: 'run' as const, now: new Date('2026-12-10T12:00:00Z') };
      if (refresh) {
        const before = await runTranscriptArchive(engine, {
          ...opts, readers: [staticReader('hermes', [conversation('hermes', 's-echo', [
            ['user', iso(start), labeled],
            ['assistant', iso(start + 1), echo],
          ])])],
        });
        expect(before.written).toBe(1);
        const oldPage = (await archivedPages(engine)).find(p => p.body.includes(noticeMarker))!;
        expect(oldPage.body).toContain(storedEcho);
        expect(oldPage.body).not.toContain(sentinel);
      }
      const { reader } = echoStore(refresh ? 'echo-refresh' : 'echo-fresh', refresh);
      const result = await runTranscriptArchive(engine, { ...opts, readers: [reader] });
      expect(result.written).toBe(1);
      expectNoNotice(result);
      const page = await checkStoredEcho('conversations');
      if (refresh) expect(page.body).toContain(followUp);
    }, 60_000);
  }

  test('scan-only notices never appear in session fields, diagnostics, or receipt counts', async () => {
    const path = join(extraDir, 'context.db');
    writeStore(path, 's-context', start, [
      ['assistant', 'Finished.', null],
      ['user', labeled, 'process_complete'],
    ]);
    const { sessions: [session], diag } = await drainHermes(path);
    expect(Object.keys(session!).sort()).toEqual(['filteredMessageIds', 'messages', 'meta']);
    expectNoNotice(session);
    expectNoNotice(diag);
    const redacted = redactSession(session!, { patterns: [] });
    expect(Object.keys(redacted.session).sort()).toEqual(['messages', 'meta']);
    expectNoNotice(redacted.session);
    expect(redacted.redactionCount).toBe(0);
    expect(redacted.imperativesFlagged).toBe(0);
    expect(redacted.echoValues?.has(sentinel)).toBe(true);
    expect(redactSession(redacted.session, { patterns: [] }).echoValues).toBeUndefined();
  });

  test('tool, system and already-excluded user text do not seed the echo dictionary', async () => {
    const path = join(extraDir, 'ignored.db');
    writeStore(path, 's-ignored', start, [
      ['tool', labeled, 'process_complete'],
      ['system', labeled, 'process_complete'],
      ['user', `[ASYNC DELEGATION COMPLETE]\n${labeled}`, 'async_delegation_complete'],
      ['user', `[CONTEXT SUMMARY]\n${labeled}`, 'internal_notification'],
      ['user', `[IMPORTANT: The user has invoked the "example" skill]\n${labeled}`, null],
      ['assistant', echo, null],
    ]);
    const { sessions: [session] } = await drainHermes(path);
    expect(redactSession(session!, { patterns: [] }).session.messages.map(m => m.text)).toEqual([echo]);
  });

  test('a filtered notice hands a dangling label only to its immediate successor', async () => {
    const path = join(extraDir, 'dangling.db');
    const value = ['widget', 'sentinel', '1234'].join('-');
    writeStore(path, 's-dangling', start, [
      ['user', '[Heartbeat — recurring instruction]\nAPI_KEY:', null],
      ['assistant', value, null],
      ['assistant', 'another-synthetic-1234', null],
      ['assistant', `Received ${value}`, null],
    ]);
    const { sessions: [session] } = await drainHermes(path);
    const redacted = redactSession(session!, { patterns: [], labeledEcho: true });
    expect(redacted.session.messages.map(m => m.text)).toEqual([
      '<REDACTED:labeled_credential>', 'another-synthetic-1234', labeledEcho,
    ]);
    expect(redacted.redactionCount).toBe(1);
    const duplicate = join(extraDir, 'duplicate.db');
    writeStore(duplicate, 's-dangling', start + 1, [['assistant', value, null]]);
    const merged = await loadSession('hermes', 's-dangling', [duplicate, path]);
    expect(redactSession(merged!.session, { patterns: [], labeledEcho: true }).session.messages).toEqual(redacted.session.messages);
  });

  test('a retained dangling label claims the filtered next row, not the next visible row', async () => {
    const path = join(extraDir, 'interleaved.db');
    writeStore(path, 's-interleaved', start, [
      ['user', 'Password:', 'user'],
      ['user', sentinel, 'process_complete'],
      ['assistant', 'another-synthetic-1234', null],
      ['assistant', echo, null],
    ]);
    const { sessions: [session] } = await drainHermes(path);
    const redacted = redactSession(session!, { patterns: [], labeledEcho: true });
    expect(redacted.session.messages.map(m => m.text)).toEqual(['Password:', 'another-synthetic-1234', labeledEcho]);
    expect(redacted.redactionCount).toBe(0);
  });

  test('explicit human display kinds preserve all five pasted legacy prefixes and exclude their IDs from filtering', async () => {
    const path = join(extraDir, 'pasted.db');
    const pasted = [
      question,
      '[IMPORTANT: Background process proc_703 exited (exit code 1)] What failed?',
      '[System: Your previous response contained only internal reasoning.] What does that mean?',
      '[Session was just handed off from CLI to this channel.] Where is the history?',
      '[Heartbeat — recurring instruction, fires every 1d] How do I stop this?',
    ];
    writeStore(path, 's-pasted', start, [
      ...pasted.map((text, i): [string, string, string] => ['user', text, i % 2 ? 'normal' : 'user']),
      ['user', notice, 'process_complete'],
      ['user', question, '  '],
      ['assistant', 'Checking now.', null],
    ]);
    const { sessions } = await drainHermes(path);
    expect(sessions[0]!.messages.filter(m => m.role === 'user').map(m => m.text)).toEqual(pasted);
    expect(sessions[0]!.filteredMessageIds).toEqual([
      archiveMessageId({ role: 'user', timestamp: iso(start + pasted.length), text: notice }),
      archiveMessageId({ role: 'user', timestamp: iso(start + pasted.length + 1), text: question }),
    ]);
  });

  test('same-day archive refresh removes a process notice but retains the human model-switch question', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);
    const id = 's-mixed-day';
    const before = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [staticReader('hermes', [conversation('hermes', id, [
        ['user', iso(start), question],
        ['user', iso(start + 1), notice],
      ])])],
      now: new Date('2026-12-10T11:00:00Z'),
    });
    expect(before.written).toBe(1);
    const root = join(extraDir, 'mixed-day');
    mkdirSync(root);
    writeStore(join(root, 'state.db'), id, start, [
      ['user', question, 'user'],
      ['user', notice, 'process_complete'],
      ['assistant', 'Checking the model change.', null],
    ]);
    const after = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [fileReader({ format: 'hermes', root, extension: '.db' })],
      now: new Date('2026-12-10T12:00:00Z'),
    });
    expect(after.written).toBe(1);
    const page = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'));
    expect(page!.body).toContain(question);
    expect(page!.body).not.toContain(notice);
    expect(page!.body).toContain('Checking the model change.');
  }, 60_000);

  const blob = new Uint8Array([0xde, 0xad, 0xbe, 0xef]);
  test('a heartbeat cannot explain a non-empty SQLite BLOB or numeric user payload', async () => {
    for (const payload of [blob, 0]) {
      const path = join(extraDir, `unsupported-${typeof payload}.db`);
      writeStore(path, 's-unsupported', start, [['user', 'Ping.', 'heartbeat'], ['user', payload, null]]);
      const { sessions, diag } = await drainHermes(path);
      expect(sessions).toHaveLength(0);
      expect(diag.sessions).toBe(0);
      expect(diag.expectedEmpty).toBeUndefined();
    }
  });

  test('null, blank, and zero-byte content do not cause drift alongside a heartbeat', async () => {
    const path = join(extraDir, 'blank.db');
    writeStore(path, 's-blank', start, [
      ['user', 'Ping.', 'heartbeat'],
      ['assistant', null, null],
      ['user', '  ', null],
      ['user', new Uint8Array(0), null],
    ]);
    expect((await drainHermes(path)).diag.expectedEmpty).toBe(true);
  });

  test('an unreadable Hermes BLOB holds the shared --since last checkpoint despite a newer readable store', async () => {
    await resetPgliteState(engine);
    const paths = [join(extraDir, 'mixed.db'), join(extraDir, 'newer.db')];
    writeStore(paths[0]!, 's-mixed', start, [['user', 'Ping.', 'heartbeat'], ['user', blob, null]]);
    writeStore(paths[1]!, 's-newer', start + 60, [['user', 'Review widget-co notes.', null]]);
    const previous = iso(start - 60);
    const key = {
      op: 'transcripts-ingest',
      fingerprint: fingerprint(ingestCheckpointFingerprintInput({
        sourceId: 'default', pathspec: paths, format: 'auto', version: TRANSCRIPT_IMPORT_VERSION,
      })),
    };
    expect(await recordCompleted(engine, key, [`since:${previous}`])).toBe(true);
    const result = await runTranscriptsIngest(engine, { paths, sourceId: 'default', sinceIso: previous });
    expect(result.sessionsImported).toBe(1);
    expect(result.maxSessionTs).toBe(iso(start + 60));
    await withEnv({ GBRAIN_HOME: extraDir, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () =>
      runTranscripts(engine, ['ingest', ...paths, '--source', 'default', '--since', 'last', '--quiet']));
    expect({
      driftFiles: result.driftFiles,
      cleanScan: result.cleanScan,
      checkpoint: await loadOpCheckpoint(engine, key),
    }).toEqual({ driftFiles: 1, cleanScan: false, checkpoint: [`since:${previous}`] });
  }, 60_000);

  test('filtering a previously archived synthetic notice lets later same-day turns archive and preserves the lost-history guard', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const t1Sec = Math.floor(Date.parse('2026-12-10T10:00:00.000Z') / 1000);
    const t2Sec = t1Sec + 10;
    const t3Sec = t1Sec + 20;
    const t4Sec = t1Sec + 30;
    const t5Sec = t1Sec + 40;
    const t1 = new Date(t1Sec * 1000).toISOString();
    const t2 = new Date(t2Sec * 1000).toISOString();
    const t3 = new Date(t3Sec * 1000).toISOString();

    const u1Text = 'Check acme-example staging health.';
    const a1Text = 'Started the staging check.';
    const noticeText = '[IMPORTANT: Background process proc_701 exited (exit code 0)]\nOutput: all checks passed.';
    const u2Text = 'Now deploy widget-co to production.';
    const u3Text = 'Confirm post-deploy metrics.';

    // 1) Simulate pre-fix archive run: noticeText was archived as a regular user turn.
    const preFix = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [
        staticReader('hermes', [
          conversation('hermes', 's-reconcile-live', [
            ['user', t1, u1Text],
            ['assistant', t2, a1Text],
            ['user', t3, noticeText],
          ]),
        ]),
      ],
      now: new Date('2026-12-10T11:00:00.000Z'),
    });
    expect(preFix.written).toBe(1);

    // 2) Create real Hermes state.db holding [u1, a1, tagged synthetic notice, new u2] on the same day.
    const hermesRoot = join(extraDir, 'live-hermes');
    mkdirSync(hermesRoot, { recursive: true });
    const dbPath = join(hermesRoot, 'state.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT
      );
    `);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-reconcile-live', 'cli', t1Sec);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run('s-reconcile-live', 'user', u1Text, t1Sec, null);
    ins.run('s-reconcile-live', 'assistant', a1Text, t2Sec, null);
    ins.run('s-reconcile-live', 'user', noticeText, t3Sec, 'process_complete');
    ins.run('s-reconcile-live', 'user', u2Text, t4Sec, null);
    db.close();

    const reader = fileReader({ format: 'hermes', root: hermesRoot, extension: '.db' });
    const postFix = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-10T12:00:00.000Z'),
    });
    expect(postFix.written).toBe(1);
    expect(postFix.days[0]?.status).toBe('written');

    const pages = await archivedPages(engine);
    const dayPage = pages.find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'))!;
    expect(dayPage).toBeDefined();
    expect(dayPage.body).toContain(u1Text);
    expect(dayPage.body).toContain(u2Text);
    expect(dayPage.body).not.toContain('proc_701');

    const ledgerAfter = await readArchiveLedger(engine, 'conversations');
    expect(ledgerAfter).toHaveLength(1);
    expect(ledgerAfter[0]!.messages).toBe(3);

    // 3) Lost-history guard must STILL protect against genuinely missing human turns.
    const dbLoss = new Database(dbPath);
    dbLoss.prepare('DELETE FROM messages WHERE content = ?').run(u1Text);
    dbLoss.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)',
    ).run('s-reconcile-live', 'user', u3Text, t5Sec, null);
    dbLoss.close();

    const afterLoss = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-10T13:00:00.000Z'),
    });
    expect(afterLoss.written).toBe(0);
    expect(afterLoss.days[0]?.status).toBe('kept');

    const pagesAfterLoss = await archivedPages(engine);
    const keptPage = pagesAfterLoss.find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'))!;
    expect(keptPage.body).toContain(u1Text);
    expect(keptPage.body).not.toContain(u3Text);
  }, 60_000);

  test('backfill reconciles a previously archived legacy heartbeat notice once and becomes unchanged on the next run', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const t1Sec = Math.floor(Date.parse('2026-12-09T09:00:00.000Z') / 1000);
    const t2Sec = t1Sec + 10;
    const t3Sec = t1Sec + 60;
    const t1 = new Date(t1Sec * 1000).toISOString();
    const t2 = new Date(t2Sec * 1000).toISOString();
    const t3 = new Date(t3Sec * 1000).toISOString();

    const u1Text = 'Track fund-a follow-ups.';
    const a1Text = 'Logged fund-a follow-ups.';
    const hbText = '[Heartbeat — recurring instruction, fires every 30m]\nCheck inbox for urgent pings.';

    // Pre-fix archive of a completed day containing the legacy untagged repeating heartbeat.
    const preFix = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [
        staticReader('hermes', [
          conversation('hermes', 's-backfill-hb', [
            ['user', t1, u1Text],
            ['assistant', t2, a1Text],
            ['user', t3, hbText],
          ]),
        ]),
      ],
      now: new Date('2026-12-11T10:00:00.000Z'),
    });
    expect(preFix.written).toBe(1);

    const legacyRoot = join(extraDir, 'backfill-legacy-hermes');
    mkdirSync(legacyRoot, { recursive: true });
    const dbPath = join(legacyRoot, 'state.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL
      );
    `);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-backfill-hb', 'cli', t1Sec);
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
    ins.run('s-backfill-hb', 'user', u1Text, t1Sec);
    ins.run('s-backfill-hb', 'assistant', a1Text, t2Sec);
    ins.run('s-backfill-hb', 'user', hbText, t3Sec);
    db.close();

    const reader = fileReader({ format: 'hermes', root: legacyRoot, extension: '.db' });
    const firstBackfill = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-09',
      to: '2026-12-09',
      readers: [reader],
      now: new Date('2026-12-12T10:00:00.000Z'),
    });
    expect(firstBackfill.written).toBe(1);
    expect(firstBackfill.days[0]?.status).toBe('written');

    const secondBackfill = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-09',
      to: '2026-12-09',
      readers: [reader],
      now: new Date('2026-12-12T10:05:00.000Z'),
    });
    expect(secondBackfill.written).toBe(0);
    expect(secondBackfill.unchanged).toBe(1);
  }, 60_000);

  test('synthetic-only Hermes store reports expectedEmpty (no ingest drift), while unexplained empty user content still flags drift', async () => {
    await resetPgliteState(engine);
    const baseTs = Math.floor(Date.parse('2026-12-12T08:00:00Z') / 1000);

    // 1) Valid store containing ONLY recognized synthetic notices (modern + legacy) -> expectedEmpty=true, drift=false
    const synthOnlyPath = join(extraDir, 'synthetic-only-state.db');
    const sdb = new Database(synthOnlyPath);
    sdb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT
      );
    `);
    sdb.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-only-notices', 'cli', baseTs);
    const sIns = sdb.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)',
    );
    sIns.run('s-only-notices', 'user', '[Heartbeat — recurring instruction, fires every 30m]\nPing.', baseTs + 1, 'heartbeat');
    sIns.run('s-only-notices', 'user', '[IMPORTANT: Background process proc_900 exited (exit code 0)]', baseTs + 2, null);
    sdb.close();

    const parsedSynth = await drainHermes(synthOnlyPath);
    expect(parsedSynth.sessions).toHaveLength(0);
    expect(parsedSynth.diag.expectedEmpty).toBe(true);

    const ingestSynth = await runTranscriptsIngest(engine, { paths: [synthOnlyPath], sourceId: 'default' });
    expect(ingestSynth.driftFiles).toBe(0);
    expect(ingestSynth.cleanScan).toBe(true);
    expect(ingestSynth.files[0]?.drift).toBe(false);

    // 2) Store with a synthetic notice PLUS an unexplained empty-content user turn (schema drift) -> expectedEmpty falsy, drift=true
    const driftPath = join(extraDir, 'drift-empty-state.db');
    const ddb = new Database(driftPath);
    ddb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT
      );
    `);
    ddb.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-drift', 'cli', baseTs);
    const dIns = ddb.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)',
    );
    dIns.run('s-drift', 'user', '[Heartbeat — recurring instruction, fires every 30m]\nPing.', baseTs + 1, 'heartbeat');
    dIns.run('s-drift', 'user', 'json:[{"type":"unknown_v99_block","body":"unrecognized"}]', baseTs + 2, null);
    ddb.close();

    const parsedDrift = await drainHermes(driftPath);
    expect(parsedDrift.sessions).toHaveLength(0);
    expect(parsedDrift.diag.expectedEmpty).toBeFalsy();

    const ingestDrift = await runTranscriptsIngest(engine, { paths: [driftPath], sourceId: 'default' });
    expect(ingestDrift.driftFiles).toBe(1);
    expect(ingestDrift.cleanScan).toBe(false);
    expect(ingestDrift.files[0]?.drift).toBe(true);
  }, 60_000);
});
