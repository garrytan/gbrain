import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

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
