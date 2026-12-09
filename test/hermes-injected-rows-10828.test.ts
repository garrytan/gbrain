import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir = '';
let sessions: ParsedSession[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-injected-10828-'));
  const dbPath = join(dir, 'state.db');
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

  const insSession = db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)');
  const insMsg = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');

  const baseTs = Math.floor(Date.parse('2026-12-08T10:00:00Z') / 1000);
  insSession.run('s-interactive', 'telegram', baseTs);

  // 1) Real user message
  insMsg.run('s-interactive', 'user', 'Check the Acme staging deploys.', baseTs + 1);
  insMsg.run('s-interactive', 'assistant', 'Dispatching two background helpers.', baseTs + 2);

  // 2) Injected async delegation reports (single, batch with id, failed task)
  insMsg.run(
    's-interactive',
    'user',
    '[ASYNC DELEGATION COMPLETE]\nOriginal goal: Audit staging logs\nResult: Alice Example rotated the cache key.',
    baseTs + 3,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[ASYNC DELEGATION BATCH COMPLETE — deleg_4683083e]\nTask 1: All 42 staging checks passed on acme-example.',
    baseTs + 4,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[ASYNC DELEGATION TASK FAILED — deleg_99999999]\nError: Subagent timed out after 300s.',
    baseTs + 5,
  );

  // 3) Standalone context compaction summaries (current, with end marker, legacy, merged prior-context)
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted into the summary below.\n\n## Active Task\nAudit staging deploys for acme-example.',
    baseTs + 6,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.\n\n## Summary\nChecked staging.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
    baseTs + 7,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT SUMMARY]: Earlier we discussed acme-example staging metrics.',
    baseTs + 8,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier user ask\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Summary body.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---',
    baseTs + 9,
  );

  // 3b) Merged prior-context compaction carrier with a real user turn appended after the end marker -> keep only the trailing user turn
  insMsg.run(
    's-interactive',
    'user',
    '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier user ask\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Summary body.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nConfirm rollback window for staging.',
    baseTs + 9.5,
  );

  // 3c) Merged prior-context row where quoted prior context contains the end marker but the summary after the delimiter has none -> drop whole row
  insMsg.run(
    's-interactive',
    'user',
    '[PRIOR CONTEXT — for reference only; not a new message]\nQuoted footer:\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\nOld request\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Summary with no end marker.',
    baseTs + 9.75,
  );

  // 4) Force-user-leading merged compaction summary followed by a REAL user turn -> keep only the real user turn
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Earlier turns were compacted.\n\n## Summary\nOld context.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nPlease deploy build 42 to staging.',
    baseTs + 10,
  );

  // 5) Real user message mentioning the bracket strings mid-sentence -> preserved verbatim
  insMsg.run(
    's-interactive',
    'user',
    'Why did [ASYNC DELEGATION COMPLETE] and [CONTEXT COMPACTION] show up in my transcript?',
    baseTs + 11,
  );

  // 5b) Real user messages starting with non-envelope bracket headings -> preserved verbatim
  insMsg.run(
    's-interactive',
    'user',
    '[ASYNC DELEGATION QUESTION] Why did the worker stop?',
    baseTs + 11.5,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[ASYNC DELEGATION ERROR HANDLING] How should I handle a timeout?',
    baseTs + 11.6,
  );
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT COMPACTION QUESTION] Can you explain the format?',
    baseTs + 11.7,
  );

  // 5c) Merged prior-context row whose trailing real user turn quotes BOTH the delimiter and footer -> preserve full user turn
  insMsg.run(
    's-interactive',
    'user',
    '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier ask\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nWhat does [END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW] mean?\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\nPlease explain.',
    baseTs + 11.8,
  );

  // 6) Compaction summary merged before a /skill invocation -> keep only the skill user instruction
  insMsg.run(
    's-interactive',
    'user',
    '[CONTEXT COMPACTION — REFERENCE ONLY] Old summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n[IMPORTANT: The user has invoked the "deploy" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: deploy\n---\nRules.\n\nThe user has provided the following instruction alongside the skill invocation: Roll out canary first',
    baseTs + 12,
  );

  insMsg.run('s-interactive', 'assistant', 'Deploying canary now.', baseTs + 13);

  // 7) Session whose ONLY role=user rows are injected delegation/compaction notices -> still keeps assistant turns, zero user turns
  insSession.run('s-injected-only', 'cli', baseTs + 100);
  insMsg.run('s-injected-only', 'user', '[ASYNC DELEGATION BATCH COMPLETE — deleg_123]\nReport only.', baseTs + 101);
  insMsg.run('s-injected-only', 'assistant', 'Noted the subagent report.', baseTs + 102);

  db.close();

  for await (const s of hermesAdapter.parse(dbPath)) {
    sessions.push(s);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('hermes injected user-role rows (#10828)', () => {
  test('drops async delegation reports and standalone compaction summaries while preserving real user turns', () => {
    const chat = sessions.find(s => s.meta.sessionId === 's-interactive')!;
    expect(chat).toBeDefined();
    const userTexts = chat.messages.filter(m => m.role === 'user').map(m => m.text);
    expect(userTexts).toEqual([
      'Check the Acme staging deploys.',
      'Confirm rollback window for staging.',
      'Please deploy build 42 to staging.',
      'Why did [ASYNC DELEGATION COMPLETE] and [CONTEXT COMPACTION] show up in my transcript?',
      '[ASYNC DELEGATION QUESTION] Why did the worker stop?',
      '[ASYNC DELEGATION ERROR HANDLING] How should I handle a timeout?',
      '[CONTEXT COMPACTION QUESTION] Can you explain the format?',
      'What does [END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW] mean?\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\nPlease explain.',
      'Roll out canary first',
    ]);
    expect(chat.messages.filter(m => m.role === 'assistant').map(m => m.text)).toEqual([
      'Dispatching two background helpers.',
      'Deploying canary now.',
    ]);
  });

  test('rendered markdown for transcripts ingest --facts contains no injected rows as User turns', () => {
    const chat = sessions.find(s => s.meta.sessionId === 's-interactive')!;
    const rendered = renderSessionParts({ session: chat, redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: 'state.db' });
    const fullMarkdown = rendered.parts.map(p => p.body).join('\n');
    expect(fullMarkdown).not.toContain('Audit staging logs');
    expect(fullMarkdown).not.toContain('All 42 staging checks passed');
    expect(fullMarkdown).not.toContain('Subagent timed out');
    expect(fullMarkdown).not.toContain('Earlier turns were compacted');
    expect(fullMarkdown).not.toContain('Earlier we discussed acme-example');
    expect(fullMarkdown).not.toContain('Summary with no end marker');
    expect(fullMarkdown).toContain('Please deploy build 42 to staging.');
    expect(fullMarkdown).toContain('[ASYNC DELEGATION QUESTION] Why did the worker stop?');
    expect(fullMarkdown).toContain('Roll out canary first');
  });

  test('session with only injected user rows keeps assistant turn and emits no user turns', () => {
    const s = sessions.find(x => x.meta.sessionId === 's-injected-only')!;
    expect(s).toBeDefined();
    expect(s.messages.filter(m => m.role === 'user')).toEqual([]);
    expect(s.messages.map(m => m.text)).toEqual(['Noted the subagent report.']);
  });
});
