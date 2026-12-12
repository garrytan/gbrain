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
  dir = mkdtempSync(join(tmpdir(), 'hermes-display-kind-11431-'));
  const dbPath = join(dir, 'state.db');
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
      started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
      role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL,
      display_kind TEXT
    );
  `);

  const insSession = db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)');
  const insMsg = db.prepare(
    'INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)',
  );

  const baseTs = Math.floor(Date.parse('2026-12-11T10:00:00Z') / 1000);
  insSession.run('s-notices', 'cli', baseTs);

  // Real user turn (display_kind = NULL)
  insMsg.run('s-notices', 'user', 'Run the deployment script.', baseTs + 1, null);
  insMsg.run('s-notices', 'assistant', 'Started background process.', baseTs + 2, null);

  // Tagged via display_kind
  insMsg.run(
    's-notices',
    'user',
    '[IMPORTANT: Background process proc_abc exited (exit code 0). Command: deploy.sh]',
    baseTs + 3,
    'process_complete',
  );
  insMsg.run(
    's-notices',
    'user',
    '[System: The active model for this chat has changed to gpt-5 via provider openai]',
    baseTs + 4,
    'model_switch',
  );
  insMsg.run(
    's-notices',
    'user',
    '[Heartbeat — recurring instruction, fires every 1d] Check CI status',
    baseTs + 5,
    'internal_notification',
  );

  // Legacy untagged rows (display_kind = NULL) caught by prefix fallback
  insMsg.run(
    's-notices',
    'user',
    '[IMPORTANT: Background process proc_xyz completed normally. Output: ok]',
    baseTs + 6,
    null,
  );
  insMsg.run(
    's-notices',
    'user',
    '[System: The active model for this chat has changed to claude-sonnet via provider anthropic]',
    baseTs + 7,
    null,
  );
  insMsg.run(
    's-notices',
    'user',
    '[System: Your previous response contained only internal reasoning and never produced a visible answer.]',
    baseTs + 8,
    null,
  );
  insMsg.run(
    's-notices',
    'user',
    '[Session was just handed off from CLI ("s-old") to this channel. The full prior conversation history is attached.]',
    baseTs + 9,
    null,
  );

  // Real user message discussing those prefixes mid-sentence -> preserved
  insMsg.run(
    's-notices',
    'user',
    'Why did [System: The active model for this chat has changed] appear earlier?',
    baseTs + 10,
    null,
  );

  db.close();
  for await (const s of hermesAdapter.parse(dbPath)) {
    sessions.push(s);
  }
});

afterAll(() => {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // Windows SQLite temp handle cleanup
  }
});

describe('hermes display_kind & synthetic notice filtering (#11431)', () => {
  test('drops synthetic display_kind rows and legacy untagged system notices while keeping real user turns', () => {
    expect(sessions).toHaveLength(1);
    const userTexts = sessions[0].messages.filter(m => m.role === 'user').map(m => m.text);
    expect(userTexts).toEqual([
      'Run the deployment script.',
      'Why did [System: The active model for this chat has changed] appear earlier?',
    ]);
  });
});
