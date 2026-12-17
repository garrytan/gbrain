/**
 * Archive runs read a Hermes store one conversation at a time. Protects: a parse asked for one session reads only
 * that one, and one run takes a single snapshot of the store instead of one per conversation.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as hermes from '../src/core/transcripts/hermes.ts';
const { hermesAdapter } = hermes;

const dirs: string[] = [];
afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });

function store(): { path: string; add: (id: string) => void } {
  const dir = mkdtempSync(join(tmpdir(), 'hermes-run-'));
  dirs.push(dir);
  const path = join(dir, 'state.db');
  const db = new Database(path);
  db.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, title TEXT, display_name TEXT, started_at REAL, cwd TEXT, model TEXT, source TEXT)');
  db.exec('CREATE TABLE messages (id INTEGER PRIMARY KEY, session_id TEXT, role TEXT, content TEXT, timestamp REAL)');
  db.close();
  const add = (id: string) => {
    const w = new Database(path);
    w.query('INSERT INTO sessions VALUES (?,?,?,?,?,?,?)').run(id, id, null, 1_772_000_000, null, null, 'cli');
    w.query('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?,?,?,?)').run(id, 'user', 'alice-example status report', 1_772_000_000);
    w.close();
  };
  return { path, add };
}

async function ids(path: string, sessionId?: string, snapshots?: Map<string, string>): Promise<string[]> {
  const found: string[] = [];
  for await (const s of hermesAdapter.parse(path, { sessionId, snapshots })) found.push(s.meta.sessionId);
  return found.sort();
}

describe('hermes reads inside one archive run', () => {
  test('sessionId narrows the parse to that session', async () => {
    const s = store();
    s.add('one'); s.add('two');
    expect(await ids(s.path)).toEqual(['one', 'two']);
    expect(await ids(s.path, 'two')).toEqual(['two']);
    expect(await ids(s.path, 'absent')).toEqual([]);
  });

  test('a run keeps its first snapshot; a parse without the holder reads the store again', async () => {
    const s = store();
    s.add('one');
    const withHolder = (hermes as { withHermesSnapshots?: (run: (h: Map<string, string>) => Promise<void>) => Promise<void> }).withHermesSnapshots;
    expect(typeof withHolder).toBe('function');
    await withHolder?.(async (held) => {
      expect(await ids(s.path, undefined, held)).toEqual(['one']);
      s.add('two');
      expect(await ids(s.path, undefined, held)).toEqual(['one']);
    });
    expect(await ids(s.path)).toEqual(['one', 'two']);
  });
});
