import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir = '';
let sessions: ParsedSession[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-skill-'));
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

  // Interactive session with:
  // 1) bare skill invocation (no user instruction) -> dropped
  // 2) skill invocation whose SKILL.md quotes the marker phrase -> last-marker keeps only real user text
  // 3) ordinary assistant and user turns -> kept
  const baseTs = Math.floor(Date.parse('2026-11-29T10:00:00Z') / 1000);
  insSession.run('s-chat', 'telegram', baseTs);
  insMsg.run(
    's-chat',
    'user',
    '[IMPORTANT: The user has invoked the "example-skill" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: example-skill\n---\nAlways prefer tabs over spaces.',
    baseTs + 1,
  );
  insMsg.run(
    's-chat',
    'user',
    '[IMPORTANT: The user has invoked the "meta-skill" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: meta-skill\n---\nExample note:\n\nThe user has provided the following instruction alongside the skill invocation: FAKE SKILL EXAMPLE\n\nMore skill rules here.\n\nThe user has provided the following instruction alongside the skill invocation: Summarize my open tasks',
    baseTs + 2,
  );
  insMsg.run('s-chat', 'assistant', 'Running the skill.', baseTs + 3);
  insMsg.run('s-chat', 'user', 'Thanks, looks good.', baseTs + 4);

  // Cron session: remainder after the marker is the automated job prompt, not user speech -> dropped
  insSession.run('s-cron', 'cron', baseTs + 100);
  insMsg.run(
    's-cron',
    'user',
    '[IMPORTANT: The user has invoked the "nightly-brief" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: nightly-brief\n---\nRules.\n\nThe user has provided the following instruction alongside the skill invocation: [CRON JOB] Run the scheduled digest with format A',
    baseTs + 101,
  );
  insMsg.run('s-cron', 'assistant', 'Digest sent.', baseTs + 102);
  db.close();

  for await (const s of hermesAdapter.parse(dbPath)) {
    sessions.push(s);
  }
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('hermes skill scaffolding (#10828)', () => {
  test('interactive chat strips skill body using last marker and drops bare invocations', () => {
    const chat = sessions.find(s => s.meta.sessionId === 's-chat')!;
    const userTexts = chat.messages.filter(m => m.role === 'user').map(m => m.text);
    expect(userTexts).toEqual(['Summarize my open tasks', 'Thanks, looks good.']);
    expect(chat.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  });

  test('cron session drops skill-invocation job prompt instead of attributing it to the user', () => {
    const cron = sessions.find(s => s.meta.sessionId === 's-cron')!;
    expect(cron.messages.filter(m => m.role === 'user')).toEqual([]);
    expect(cron.messages.map(m => m.role)).toEqual(['assistant']);
  });
});
