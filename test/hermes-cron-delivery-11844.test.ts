import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { renderSessionParts } from '../src/core/transcripts/render.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir = '';
let withColumn: ParsedSession[] = [];
let withoutColumn: ParsedSession[] = [];

const CRON_REPORT = '[Cron delivery: weekly-pr-digest] Open PRs for acme-example: 4. Blocked: none.';

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-cron-delivery-11844-'));
  const baseTs = Math.floor(Date.parse('2026-12-14T08:00:00Z') / 1000);

  // Store with messages.display_kind: the cron row has display_kind NULL, as in #11844.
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
  modern.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)').run('s-cron', 'telegram', 'Weekly digests', baseTs);
  const ins = modern.prepare('INSERT INTO messages (session_id, role, content, timestamp, display_kind) VALUES (?, ?, ?, ?, ?)');
  ins.run('s-cron', 'user', 'Summarize the acme-example queue for me.', baseTs + 1, null);
  ins.run('s-cron', 'assistant', 'Four PRs are open.', baseTs + 2, null);
  ins.run('s-cron', 'user', CRON_REPORT, baseTs + 3, null);
  ins.run('s-cron', 'user', 'json:' + JSON.stringify([{ type: 'text', text: '[Cron delivery: nightly-backup-check] All backups ran.' }]), baseTs + 4, null);
  ins.run('s-cron', 'user', 'Why did [Cron delivery: weekly-pr-digest] show up in my chat?', baseTs + 5, null);
  ins.run('s-cron', 'user', '[Cron delivery question] When does the weekly job run?', baseTs + 6, null);
  modern.close();
  for await (const s of hermesAdapter.parse(modernPath)) withColumn.push(s);

  // Older store without the display_kind column.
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
  legacy.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-old', 'cli', baseTs);
  const insOld = legacy.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
  insOld.run('s-old', 'user', 'Check fund-a filings.', baseTs + 1);
  insOld.run('s-old', 'user', CRON_REPORT, baseTs + 2);
  insOld.run('s-old', 'assistant', 'Filings checked.', baseTs + 3);
  legacy.close();
  for await (const s of hermesAdapter.parse(legacyPath)) withoutColumn.push(s);
});

afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('hermes cron deliveries are not user turns (#11844)', () => {
  test('a cron delivery stored as an untagged user row is dropped, while user words that mention it stay', () => {
    const chat = withColumn.find((s) => s.meta.sessionId === 's-cron')!;
    expect(chat.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual([
      'Summarize the acme-example queue for me.',
      'Why did [Cron delivery: weekly-pr-digest] show up in my chat?',
      '[Cron delivery question] When does the weekly job run?',
    ]);
    expect(chat.messages.filter((m) => m.role === 'assistant').map((m) => m.text)).toEqual(['Four PRs are open.']);
  });

  test('stores without the display_kind column drop it too', () => {
    const chat = withoutColumn.find((s) => s.meta.sessionId === 's-old')!;
    expect(chat.messages.filter((m) => m.role === 'user').map((m) => m.text)).toEqual(['Check fund-a filings.']);
  });

  test('the rendered page for --facts has no cron report under User', () => {
    const chat = withColumn.find((s) => s.meta.sessionId === 's-cron')!;
    const rendered = renderSessionParts({ session: chat, redactionCount: 0, imperativesFlagged: 0 }, { sourcePath: 'modern-state.db' });
    const text = JSON.stringify(rendered);
    expect(text).not.toContain('Open PRs for acme-example: 4');
    expect(text).not.toContain('All backups ran');
  });
});
