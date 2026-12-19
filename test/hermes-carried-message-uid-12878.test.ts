import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir = '';
let sessions: ParsedSession[] = [];

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-uid-12878-'));
  const path = join(dir, 'state.db');
  const db = new Database(path);
  db.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
      started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT);
    CREATE TABLE messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT, timestamp REAL NOT NULL, message_uid TEXT);
  `);
  const base = Math.floor(Date.parse('2026-12-12T08:00:00Z') / 1000);
  db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s1', 'cli', base);
  const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)');
  ins.run('s1', 'user', 'first question', base + 1, 'u1');
  ins.run('s1', 'assistant', 'first answer', base + 2, 'u2');
  ins.run('s1', 'user', 'ok', base + 3, 'u3');
  ins.run('s1', 'user', 'ok', base + 4, 'u4'); // legitimate repeat, distinct uid
  // carried copy after in-place compression: same uid, new timestamp
  ins.run('s1', 'assistant', 'first answer', base + 50, 'u2');
  db.close();
  const gen = hermesAdapter.parse(path, {});
  for (;;) {
    const r = await gen.next();
    if (r.done) break;
    sessions.push(r.value);
  }
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

test('carried copies sharing a message_uid are imported once; distinct uids stay', () => {
  const texts = sessions[0].messages.map((m) => `${m.role}:${m.text}`);
  expect(texts).toEqual(['user:first question', 'assistant:first answer', 'user:ok', 'user:ok']);
});
