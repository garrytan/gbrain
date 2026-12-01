/**
 * #10828: a Hermes skill invocation is stored as a role=user row holding a
 * scaffolding line plus the whole SKILL.md. Protects: that row is not imported
 * as user speech; the user's real turns and the assistant's reply are kept.
 */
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
  const path = join(dir, 'state.db');
  const db = new Database(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
      started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL);
  `);
  db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s1', 'cron', 1786057199);
  const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
  ins.run('s1', 'user',
    '[IMPORTANT: The user has invoked the "example-skill" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: example-skill\n---\nAlways prefer tabs over spaces.', 1786057200);
  ins.run('s1', 'user',
    '[IMPORTANT: The user has invoked the "other-skill" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: other-skill\n---\nNever use semicolons.\n\nThe user has provided the following instruction alongside the skill invocation: Summarize my inbox', 1786057200);
  ins.run('s1', 'assistant', 'Running the skill.', 1786057201);
  ins.run('s1', 'user', 'Thanks, looks good.', 1786057202);
  db.close();
  const gen = hermesAdapter.parse(path);
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
    sessions.push(r.value);
  }
});
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

describe('hermes skill scaffolding (#10828)', () => {
  test('skill body is not rendered as a user turn', () => {
    const userTexts = sessions.flatMap(s => s.messages).filter(m => m.role === 'user').map(m => m.text);
    expect(userTexts).toEqual(['Summarize my inbox', 'Thanks, looks good.']);
  });
  test('assistant reply is kept', () => {
    expect(sessions[0].messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
  });
});
