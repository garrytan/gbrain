import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import {
  ARCHIVE_TIMEZONE_KEY,
  readArchiveLedger,
  runTranscriptArchive,
  setArchiveEnabled,
} from '../src/core/transcripts/archive.ts';
import { archiveMessageId } from '../src/core/transcripts/archive-message-id.ts';
import { fileReader, loadSession } from '../src/core/transcripts/archive-readers.ts';
import { hermesAdapter } from '../src/core/transcripts/hermes.ts';
import { createHermesSnapshotPool } from '../src/core/transcripts/hermes-snapshot.ts';
import { redactSession } from '../src/core/transcripts/render.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { archivedPages, conversation, staticReader, type Turn } from './helpers/transcript-archive.ts';

async function drainHermes(path: string, sessionId?: string): Promise<{ sessions: ParsedSession[]; diag: FileDiagnostics }> {
  const gen = hermesAdapter.parse(path, sessionId !== undefined ? { sessionId } : {});
  const sessions: ParsedSession[] = [];
  for (;;) {
    const step = await gen.next();
    if (step.done) return { sessions, diag: step.value };
    sessions.push(step.value);
  }
}

function iso(epochSec: number): string {
  return new Date(Math.round(epochSec * 1000)).toISOString();
}

function createModernHermesDb(dbPath: string): Database {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE sessions (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      display_name TEXT,
      model TEXT,
      parent_session_id TEXT,
      started_at REAL NOT NULL,
      ended_at REAL,
      cwd TEXT,
      title TEXT
    );
    CREATE TABLE messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL REFERENCES sessions(id),
      role TEXT NOT NULL,
      content TEXT,
      tool_call_id TEXT,
      tool_name TEXT,
      timestamp REAL NOT NULL,
      _compressed_summary INTEGER NOT NULL DEFAULT 0,
      active INTEGER NOT NULL DEFAULT 1,
      compacted INTEGER NOT NULL DEFAULT 0,
      display_kind TEXT,
      message_uid TEXT
    );
  `);
  return db;
}

let dir = '';
let engine: PGLiteEngine;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'hermes-dedup-12878-'));
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(dir, { recursive: true, force: true });
});

describe('Hermes compression deduplication and rotated continuation sessions (#12878)', () => {
  test('(a) legacy DB without message_uid, _compressed_summary, or parent_session_id imports cleanly and keeps repeated text', async () => {
    const dbPath = join(dir, 'legacy-minimal.db');
    const db = new Database(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T08:00:00.000Z') / 1000);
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
    db.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)').run(
      's-legacy-min',
      'cli',
      'Legacy Acme review',
      baseTs,
    );
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
    ins.run('s-legacy-min', 'user', 'Continue.', baseTs + 1);
    ins.run('s-legacy-min', 'assistant', 'Checked acme-example step 1.', baseTs + 2);
    ins.run('s-legacy-min', 'user', 'Continue.', baseTs + 3);
    ins.run('s-legacy-min', 'assistant', 'Checked acme-example step 2.', baseTs + 4);
    db.close();

    const { sessions, diag } = await drainHermes(dbPath);
    expect(diag.partialError).toBeUndefined();
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.messages.map(m => [m.role, m.text])).toEqual([
      ['user', 'Continue.'],
      ['assistant', 'Checked acme-example step 1.'],
      ['user', 'Continue.'],
      ['assistant', 'Checked acme-example step 2.'],
    ]);
  });

  test('(b) _compressed_summary rows are filtered for both user and assistant without poisoning real turns sharing the same message_uid', async () => {
    const dbPath = join(dir, 'summary-shared-uid.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T09:00:00.000Z') / 1000);

    db.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)').run(
      's-summary-uid',
      'cli',
      'Summary UID collision test',
      baseTs,
    );
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );

    // 1. Summary comes BEFORE real turn with identical message_uid (no legacy bracket prefix)
    ins.run('s-summary-uid', 'user', '## Goal\nCompacted summary of acme-example work.', baseTs + 1, 1, 'uid-shared-1');
    ins.run('s-summary-uid', 'user', 'Verify acme-example staging metrics.', baseTs + 2, 0, 'uid-shared-1');

    // 2. Real assistant turn comes BEFORE generated assistant summary sharing its message_uid
    ins.run('s-summary-uid', 'assistant', 'Staging metrics look green for acme-example.', baseTs + 3, 0, 'uid-shared-2');
    ins.run('s-summary-uid', 'assistant', 'Summary of assistant replies so far.', baseTs + 4, 1, 'uid-shared-2');

    // 3. Assistant _compressed_summary=1 quoting the end marker + trailing text must be dropped unconditionally
    const assistantQuotingEndMarker =
      'Summary quoting footer:\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nTrailing summary notes that must not leak.';
    ins.run('s-summary-uid', 'assistant', assistantQuotingEndMarker, baseTs + 4.5, 1, 'uid-asst-end-quote');

    // 4. Merged _compressed_summary=1 row carrying a real trailing user turn after the end-of-summary marker (no legacy bracket prefix)
    const mergedNewTurn =
      'Compacted context summary without legacy heading.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nRun the widget-co release checklist.';
    ins.run('s-summary-uid', 'user', mergedNewTurn, baseTs + 5, 1, 'uid-merged-new');
    ins.run('s-summary-uid', 'assistant', 'Running the widget-co release checklist now.', baseTs + 6, 0, 'uid-a-after-merged');

    // 5. Merged prior-context _compressed_summary=1 row carrying a trailing user turn after delimiter + end marker
    const mergedPriorContext =
      '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier ask\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\nSummary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nConfirm final rollout window.';
    ins.run('s-summary-uid', 'user', mergedPriorContext, baseTs + 7, 1, 'uid-merged-prior');
    db.close();

    const { sessions } = await drainHermes(dbPath);
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;
    expect(session.messages.map(m => [m.role, m.text])).toEqual([
      ['user', 'Verify acme-example staging metrics.'],
      ['assistant', 'Staging metrics look green for acme-example.'],
      ['user', 'Run the widget-co release checklist.'],
      ['assistant', 'Running the widget-co release checklist now.'],
      ['user', 'Confirm final rollout window.'],
    ]);

    const filtered = new Set(session.filteredMessageIds ?? []);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 1), text: '## Goal\nCompacted summary of acme-example work.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 4), text: 'Summary of assistant replies so far.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 5), text: mergedNewTurn }))).toBe(true);
    // Kept turn IDs must NOT appear in filteredMessageIds
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 5), text: 'Run the widget-co release checklist.' }))).toBe(false);

    // Also verify older DB WITH message_uid but WITHOUT _compressed_summary never collapses a real turn sharing a UID with an unmatched summary
    const noFlagPath = join(dir, 'uid-without-summary-col.db');
    const ndb = new Database(noFlagPath);
    ndb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL, message_uid TEXT
      );
    `);
    ndb.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-no-flag', 'cli', baseTs);
    const nIns = ndb.prepare('INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)');
    nIns.run('s-no-flag', 'user', 'Summary of earlier discussion.', baseTs + 1, 'uid-shared-legacy');
    nIns.run('s-no-flag', 'user', 'Actual follow-up question for fund-a.', baseTs + 2, 'uid-shared-legacy');
    ndb.close();

    const noFlagParsed = await drainHermes(noFlagPath);
    expect(noFlagParsed.sessions[0]!.messages.map(m => m.text)).toEqual([
      'Summary of earlier discussion.',
      'Actual follow-up question for fund-a.',
    ]);

    // Store containing only _compressed_summary=1 rows reports expectedEmpty (no ingest drift)
    const sumOnlyPath = join(dir, 'summary-only.db');
    const sdb = createModernHermesDb(sumOnlyPath);
    sdb.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-sum-only', 'cli', baseTs);
    sdb.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-sum-only', 'assistant', 'Standalone summary without legacy heading.', baseTs + 1, 1, 'uid-sum-only');
    sdb.close();
    const sumOnlyParsed = await drainHermes(sumOnlyPath);
    expect(sumOnlyParsed.sessions).toHaveLength(0);
    expect(sumOnlyParsed.diag.expectedEmpty).toBe(true);
  });

  test('(c) in-place compression deduplicates carried copies (plain, wrapped/unwrapped, trimmed UID, clarify) while keeping legitimate repeats', async () => {
    const dbPath = join(dir, 'in-place-compression.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T10:00:00.000Z') / 1000);

    db.prepare('INSERT INTO sessions (id, source, title, started_at) VALUES (?, ?, ?, ?)').run(
      's-inplace',
      'cli',
      'In-place compression test',
      baseTs,
    );
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp, _compressed_summary, active, compacted, display_kind, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    );

    // 11 user + 11 assistant original turns (includes two legitimate repeated "Continue." user turns with distinct UIDs)
    for (let i = 1; i <= 11; i++) {
      const userText = i === 3 || i === 7 ? 'Continue.' : `User turn ${i} for widget-co.`;
      const asstText = `Assistant reply ${i} for widget-co.`;
      ins.run('s-inplace', 'user', userText, null, null, baseTs + i * 10, 0, i <= 7 ? 0 : 1, i <= 7 ? 1 : 0, null, `uid-u-${i}`);
      ins.run('s-inplace', 'assistant', asstText, null, null, baseTs + i * 10 + 5, 0, i <= 7 ? 0 : 1, i <= 7 ? 1 : 0, null, `uid-a-${i}`);
    }

    // Clarify tool row + carried copy with trimmed message_uid at a newer timestamp
    const clarifyPayload = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Which environment?', status: 'answered', user_response: 'staging' }],
    });
    ins.run('s-inplace', 'tool', clarifyPayload, 'call-c-1', 'clarify', baseTs + 120, 0, 0, 1, null, 'uid-clarify-1');

    // Original wrapped user turn (wrapped first, then carried unwrapped later)
    const wrappedFirst =
      '[CONTEXT COMPACTION — REFERENCE ONLY] Old summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nConfirm canary rollout.';
    ins.run('s-inplace', 'user', wrappedFirst, null, null, baseTs + 125, 1, 1, 0, null, 'uid-u-wrap-first');

    // Skill-scaffolding wrapped user turn (normalized to instruction, then carried unwrapped)
    const skillWrapped =
      '[IMPORTANT: The user has invoked the "release" skill, indicating they want you to follow its instructions. The full skill content is loaded below.]\n---\nname: release\n---\nRules.\n\nThe user has provided the following instruction alongside the skill invocation: Verify the canary metrics.';
    ins.run('s-inplace', 'user', skillWrapped, null, null, baseTs + 127, 0, 1, 0, null, 'uid-u-skill');

    // Two legitimate identical messages with whitespace-only UIDs (must NOT be collapsed)
    ins.run('s-inplace', 'user', 'Ack.', null, null, baseTs + 130, 0, 1, 0, null, '   ');
    ins.run('s-inplace', 'user', 'Ack.', null, null, baseTs + 131, 0, 1, 0, null, '   ');

    // Compaction artifacts appended at newer timestamps:
    // 1 generated summary (non-legacy format, _compressed_summary = 1)
    ins.run('s-inplace', 'assistant', '## Session Summary\nDiscussed widget-co across 11 turns.', null, null, baseTs + 200, 1, 1, 0, null, 'uid-summary-1');
    // 4 carried assistant replies (including whitespace-padded message_uid)
    ins.run('s-inplace', 'assistant', 'Assistant reply 8 for widget-co.', null, null, baseTs + 201, 0, 1, 0, null, '  uid-a-8  ');
    ins.run('s-inplace', 'assistant', 'Assistant reply 9 for widget-co.', null, null, baseTs + 202, 0, 1, 0, null, 'uid-a-9');
    ins.run('s-inplace', 'assistant', 'Assistant reply 10 for widget-co.', null, null, baseTs + 203, 0, 1, 0, null, 'uid-a-10');
    ins.run('s-inplace', 'assistant', 'Assistant reply 11 for widget-co.', null, null, baseTs + 204, 0, 1, 0, null, 'uid-a-11');
    // Carried wrapped copy of original unwrapped user turn 11
    const wrappedCarryOfU11 =
      '[CONTEXT COMPACTION — REFERENCE ONLY] Summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nUser turn 11 for widget-co.';
    ins.run('s-inplace', 'user', wrappedCarryOfU11, null, null, baseTs + 205, 1, 1, 0, null, 'uid-u-11');
    // Carried unwrapped copy of wrappedFirst
    ins.run('s-inplace', 'user', 'Confirm canary rollout.', null, null, baseTs + 206, 0, 1, 0, null, 'uid-u-wrap-first');
    // Carried plain copy of skillWrapped (dedup must run AFTER normalizeHermesUserBody)
    ins.run('s-inplace', 'user', 'Verify the canary metrics.', null, null, baseTs + 206.5, 0, 1, 0, null, 'uid-u-skill');
    // Carried copy of clarify row with whitespace-padded UID
    ins.run('s-inplace', 'tool', clarifyPayload, 'call-c-1', 'clarify', baseTs + 207, 0, 1, 0, null, ' uid-clarify-1 ');
    // Carried synthetic notice (must still be filtered as synthetic notice)
    ins.run('s-inplace', 'user', '[Heartbeat — recurring instruction, fires every 1d] Check widget-co queue.', null, null, baseTs + 208, 0, 1, 0, 'heartbeat', 'uid-hb-1');
    db.close();

    const { sessions } = await drainHermes(dbPath);
    expect(sessions).toHaveLength(1);
    const session = sessions[0]!;

    // 22 original turns + 2 clarify turns + 1 wrappedFirst + 1 skillWrapped + 2 "Ack." = 28
    expect(session.messages).toHaveLength(28);
    expect(session.messages.filter(m => m.text === 'Verify the canary metrics.')).toHaveLength(1);
    expect(session.messages.filter(m => m.text === 'Continue.')).toHaveLength(2);
    expect(session.messages.filter(m => m.text === 'Ack.')).toHaveLength(2);
    expect(session.messages.filter(m => m.text === 'Assistant reply 8 for widget-co.')).toHaveLength(1);
    expect(session.messages.filter(m => m.text === 'User turn 11 for widget-co.')).toHaveLength(1);
    expect(session.messages.filter(m => m.text === 'Confirm canary rollout.')).toHaveLength(1);
    expect(session.messages.filter(m => m.text === 'staging')).toHaveLength(1);
    expect(session.messages.some(m => m.text.includes('Session Summary'))).toBe(false);
    expect(session.messages.some(m => m.text.includes('Heartbeat'))).toBe(false);

    // Original timestamps preserved (not replaced by carried timestamps)
    expect(session.messages.find(m => m.text === 'Assistant reply 8 for widget-co.')!.timestamp).toBe(iso(baseTs + 85));
    expect(session.messages.find(m => m.text === 'Confirm canary rollout.')!.timestamp).toBe(iso(baseTs + 125));
    // Clarify provenance not duplicated
    expect(session.meta.raw?.clarify_0_question).toBe('Which environment?');
    expect(session.meta.raw?.clarify_1_question).toBeUndefined();

    // Filtered IDs record carried copies (both raw wrapped and stripped forms), summary, and carried clarify rows
    const filtered = new Set(session.filteredMessageIds ?? []);
    expect(filtered.has(archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 200), text: '## Session Summary\nDiscussed widget-co across 11 turns.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 201), text: 'Assistant reply 8 for widget-co.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 205), text: wrappedCarryOfU11 }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 205), text: 'User turn 11 for widget-co.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 206), text: 'Confirm canary rollout.' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 207), text: 'Which environment?' }))).toBe(true);
    expect(filtered.has(archiveMessageId({ role: 'user', timestamp: iso(baseTs + 207), text: 'staging' }))).toBe(true);
  });

  test('(d) rotated continuation parent_session_id chains deduplicate across sessions while preserving unique turns, forks, and cycles', async () => {
    const dbPath = join(dir, 'rotated-chains.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T11:00:00.000Z') / 1000);

    const insSess = db.prepare(
      'INSERT INTO sessions (id, source, title, parent_session_id, started_at) VALUES (?, ?, ?, ?, ?)',
    );
    const insMsg = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );

    // 4-session rotation chain (Reproduction 2 shape: 22 distinct turns across 4 linked sessions)
    // Intentionally give s-rot-2 an earlier started_at than s-rot-1 to verify topological parent-before-child ordering
    insSess.run('s-rot-1', 'cli', 'Acme rotation 1', null, baseTs + 10);
    insSess.run('s-rot-2', 'cli', 'Acme rotation 2', 's-rot-1', baseTs + 5);
    insSess.run('s-rot-3', 'cli', 'Acme rotation 3', 's-rot-2', baseTs + 300);
    insSess.run('s-rot-4', 'cli', 'Acme rotation 4', 's-rot-3', baseTs + 600);

    const insToolMsg = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const rotClarify = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Target region?', status: 'answered', user_response: 'west' }],
    });

    // S1: 17 original messages (M1..M17) + 1 clarify tool row
    for (let i = 1; i <= 17; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insMsg.run('s-rot-1', role, `Turn ${i} in rotation chain.`, baseTs + i * 5, 0, `rot-uid-${i}`);
    }
    insToolMsg.run('s-rot-1', 'tool', rotClarify, 'call-rot-1', 'clarify', baseTs + 90, 0, 'rot-clarify-1');

    // S2: 1 summary + 8 carried from S1 (M10..M17 with new timestamps) + carried clarify + 3 new (M18..M20)
    insMsg.run('s-rot-2', 'assistant', 'Rotation 1->2 summary.', baseTs + 150, 1, 'rot-sum-2');
    insToolMsg.run('s-rot-2', 'tool', rotClarify, 'call-rot-1', 'clarify', baseTs + 151, 0, 'rot-clarify-1');
    for (let i = 10; i <= 17; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insMsg.run('s-rot-2', role, `Turn ${i} in rotation chain.`, baseTs + 150 + i, 0, `rot-uid-${i}`);
    }
    for (let i = 18; i <= 20; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insMsg.run('s-rot-2', role, `Turn ${i} in rotation chain.`, baseTs + 200 + i, 0, `rot-uid-${i}`);
    }
    // S3: 1 summary + 7 carried (M14..M20, spanning S1 and S2) + 1 new (M21)
    insMsg.run('s-rot-3', 'user', 'Rotation 2->3 summary.', baseTs + 350, 1, 'rot-sum-3');
    for (let i = 14; i <= 20; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insMsg.run('s-rot-3', role, `Turn ${i} in rotation chain.`, baseTs + 350 + i, 0, `rot-uid-${i}`);
    }
    insMsg.run('s-rot-3', 'user', 'Turn 21 in rotation chain.', baseTs + 400, 0, 'rot-uid-21');
    // S4: 1 summary + 7 carried (M15..M21) + 1 new (M22)
    insMsg.run('s-rot-4', 'assistant', 'Rotation 3->4 summary.', baseTs + 650, 1, 'rot-sum-4');
    for (let i = 15; i <= 21; i++) {
      const role = i % 2 === 1 ? 'user' : 'assistant';
      insMsg.run('s-rot-4', role, `Turn ${i} in rotation chain.`, baseTs + 650 + i, 0, `rot-uid-${i}`);
    }
    insMsg.run('s-rot-4', 'assistant', 'Turn 22 in rotation chain.', baseTs + 700, 0, 'rot-uid-22');

    // Forked children sharing parent s-fork-root: sibling branches must not deduplicate each other
    insSess.run('s-fork-root', 'cli', 'Fork root', null, baseTs + 1000);
    insSess.run('s-fork-a', 'cli', 'Fork A', 's-fork-root', baseTs + 1100);
    insSess.run('s-fork-b', 'cli', 'Fork B', 's-fork-root', baseTs + 1200);
    insMsg.run('s-fork-root', 'user', 'Shared prompt.', baseTs + 1001, 0, 'fork-uid-1');
    insMsg.run('s-fork-a', 'user', 'Shared prompt.', baseTs + 1101, 0, 'fork-uid-1');
    insMsg.run('s-fork-a', 'user', 'Proceed with option A.', baseTs + 1102, 0, 'fork-uid-branch');
    insMsg.run('s-fork-b', 'user', 'Shared prompt.', baseTs + 1201, 0, 'fork-uid-1');
    insMsg.run('s-fork-b', 'user', 'Proceed with option A.', baseTs + 1202, 0, 'fork-uid-branch');

    // Graph safety: dangling parent, self-parent, and mutual cycle
    insSess.run('s-dangling', 'cli', 'Dangling', 'missing-parent-id', baseTs + 2000);
    insMsg.run('s-dangling', 'user', 'Dangling turn.', baseTs + 2001, 0, 'dang-1');
    insSess.run('s-self', 'cli', 'Self', 's-self', baseTs + 2100);
    insMsg.run('s-self', 'user', 'Self turn.', baseTs + 2101, 0, 'self-1');
    insSess.run('s-cyc-a', 'cli', 'Cycle A', 's-cyc-b', baseTs + 2200);
    insSess.run('s-cyc-b', 'cli', 'Cycle B', 's-cyc-a', baseTs + 2210);
    insSess.run('s-cyc-tail', 'cli', 'Cycle Tail', 's-cyc-b', baseTs + 2220);
    insMsg.run('s-cyc-a', 'user', 'Cycle A turn.', baseTs + 2201, 0, 'cyc-a-1');
    insMsg.run('s-cyc-b', 'user', 'Cycle A turn.', baseTs + 2211, 0, 'cyc-a-1');
    insMsg.run('s-cyc-b', 'assistant', 'Cycle B unique.', baseTs + 2212, 0, 'cyc-b-1');
    insMsg.run('s-cyc-tail', 'user', 'Cycle A turn.', baseTs + 2221, 0, 'cyc-a-1');
    insMsg.run('s-cyc-tail', 'assistant', 'Cycle B unique.', baseTs + 2222, 0, 'cyc-b-1');
    insMsg.run('s-cyc-tail', 'user', 'Cycle Tail unique.', baseTs + 2223, 0, 'cyc-tail-1');
    db.close();

    const { sessions, diag } = await drainHermes(dbPath);
    expect(diag.partialError).toBeUndefined();

    const byId = new Map(sessions.map(s => [s.meta.sessionId, s]));
    // 17 dialogue turns + 2 clarify turns (assistant question + user answer) = 19
    expect(byId.get('s-rot-1')!.messages).toHaveLength(19);
    expect(byId.get('s-rot-2')!.messages.map(m => m.text)).toEqual([
      'Turn 18 in rotation chain.',
      'Turn 19 in rotation chain.',
      'Turn 20 in rotation chain.',
    ]);
    expect(byId.get('s-rot-3')!.messages.map(m => m.text)).toEqual(['Turn 21 in rotation chain.']);
    expect(byId.get('s-rot-4')!.messages.map(m => m.text)).toEqual(['Turn 22 in rotation chain.']);

    const rotAll = ['s-rot-1', 's-rot-2', 's-rot-3', 's-rot-4'].flatMap(id => byId.get(id)!.messages.map(m => m.text));
    expect(rotAll).toHaveLength(24);
    expect(new Set(rotAll).size).toBe(24);

    // Targeted loadSession (opts.sessionId path used by archive-readers.ts) must match full scan identically!
    for (const sid of ['s-rot-1', 's-rot-2', 's-rot-3', 's-rot-4', 's-fork-a', 's-fork-b', 's-cyc-a', 's-cyc-b', 's-cyc-tail']) {
      const loaded = await loadSession('hermes', sid, [dbPath]);
      expect(loaded).not.toBeNull();
      expect(loaded!.session.messages).toEqual(byId.get(sid)!.messages);
      expect(new Set(loaded!.session.filteredMessageIds ?? [])).toEqual(new Set(byId.get(sid)!.filteredMessageIds ?? []));
    }

    // Sibling forks keep their own unique turns while dropping root's carried prompt
    expect(byId.get('s-fork-a')!.messages.map(m => m.text)).toEqual(['Proceed with option A.']);
    expect(byId.get('s-fork-b')!.messages.map(m => m.text)).toEqual(['Proceed with option A.']);

    // Graph edge cases terminate cleanly and preserve unique turns
    expect(byId.get('s-dangling')!.messages.map(m => m.text)).toEqual(['Dangling turn.']);
    expect(byId.get('s-self')!.messages.map(m => m.text)).toEqual(['Self turn.']);
    expect(byId.get('s-cyc-a')!.messages.map(m => m.text)).toEqual(['Cycle A turn.']);
    expect(byId.get('s-cyc-b')!.messages.map(m => m.text)).toEqual(['Cycle B unique.']);
    expect(byId.get('s-cyc-tail')!.messages.map(m => m.text)).toEqual(['Cycle Tail unique.']);
  });

  test('(d2) legacy rotated chain with parent_session_id but no message_uid deduplicates exact parent clones while keeping distinct-timestamp repeats', async () => {
    const dbPath = join(dir, 'legacy-rotated-no-uid.db');
    const db = new Database(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T12:00:00.000Z') / 1000);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL
      );
    `);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('leg-p', 'cli', null, baseTs);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('leg-c', 'cli', 'leg-p', baseTs + 60);
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
    ins.run('leg-p', 'user', 'Continue.', baseTs + 1);
    ins.run('leg-p', 'assistant', 'Done step 1.', baseTs + 2);
    // Exact carried clone (same role, timestamp, text) -> dropped
    ins.run('leg-c', 'assistant', 'Done step 1.', baseTs + 2);
    // Legitimate repeated "Continue." at a new timestamp -> preserved
    ins.run('leg-c', 'user', 'Continue.', baseTs + 70);
    db.close();

    const { sessions } = await drainHermes(dbPath);
    const child = sessions.find(s => s.meta.sessionId === 'leg-c')!;
    expect(child.messages.map(m => [m.role, m.text])).toEqual([['user', 'Continue.']]);
    expect(child.filteredMessageIds).toContain(archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 2), text: 'Done step 1.' }));
  });

  test('(e1) monotonic backfill re-run on already-archived in-place compressed day rewrites cleanly and allows later same-day turns without freezing', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const t1 = Math.floor(Date.parse('2026-12-10T10:00:00.000Z') / 1000);
    const t2 = t1 + 10;
    const t3 = t1 + 20;
    const t4 = t1 + 30;
    const t5 = t1 + 40;
    const t6 = t1 + 50;
    const t7 = t1 + 60;
    const t8 = t1 + 70;

    const u1 = 'Audit acme-example billing queue.';
    const a1 = 'Audited acme-example billing queue: zero failures.';
    const summaryText = '## Summary\nBilling queue audited.';
    const u2 = 'Ship the widget-co canary now.';
    const a2 = 'Widget-co canary deployed.';
    const u3 = 'Confirm post-deploy alerts.';

    // 1. Seed pre-fix archived day holding original turns + carried assistant copy + wrapped carried user copy + generated summary + carried clarify
    const wrappedCarryU1 =
      '[CONTEXT COMPACTION — REFERENCE ONLY] Summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n' + u1;
    const preFixTurns: Turn[] = [
      ['user', iso(t1), u1],
      ['assistant', iso(t2), a1],
      ['assistant', iso(t3), 'Which cluster?'],
      ['user', iso(t3), 'us-west'],
      ['assistant', iso(t4), summaryText],
      ['assistant', iso(t5), a1],
      ['user', iso(t5 + 2), u1],
      ['assistant', iso(t6), 'Which cluster?'],
      ['user', iso(t6), 'us-west'],
    ];
    const seeded = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [staticReader('hermes', [conversation('hermes', 's-mono-inplace', preFixTurns)])],
      now: new Date('2026-12-10T11:00:00.000Z'),
    });
    expect(seeded.written).toBe(1);

    // 2. Real Hermes state.db matching those exact rows with message_uid + _compressed_summary
    const root = join(dir, 'mono-inplace');
    mkdirSync(root, { recursive: true });
    const dbPath = join(root, 'state.db');
    const db = createModernHermesDb(dbPath);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-mono-inplace', 'cli', t1);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const clarifyJson = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Which cluster?', status: 'answered', user_response: 'us-west' }],
    });
    ins.run('s-mono-inplace', 'user', u1, null, null, t1, 0, 'uid-m-u1');
    ins.run('s-mono-inplace', 'assistant', a1, null, null, t2, 0, 'uid-m-a1');
    ins.run('s-mono-inplace', 'tool', clarifyJson, 'call-m-1', 'clarify', t3, 0, 'uid-m-clarify');
    ins.run('s-mono-inplace', 'assistant', summaryText, null, null, t4, 1, 'uid-m-sum');
    ins.run('s-mono-inplace', 'assistant', a1, null, null, t5, 0, 'uid-m-a1');
    ins.run('s-mono-inplace', 'user', wrappedCarryU1, null, null, t5 + 2, 1, 'uid-m-u1');
    ins.run('s-mono-inplace', 'tool', clarifyJson, 'call-m-1', 'clarify', t6, 0, 'uid-m-clarify');
    db.close();

    const reader = fileReader({ format: 'hermes', root, extension: '.db' });

    // 3. Post-fix backfill rewrites cleanly (must NOT be frozen as 'kept')
    const backfill1 = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-10',
      to: '2026-12-10',
      readers: [reader],
      now: new Date('2026-12-10T11:10:00.000Z'),
    });
    expect(backfill1.written).toBe(1);
    expect(backfill1.days[0]?.status).toBe('written');

    const pageAfterBackfill = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'))!;
    expect(pageAfterBackfill.body.split(a1).length - 1).toBe(1);
    expect(pageAfterBackfill.body.split('us-west').length - 1).toBe(1);
    expect(pageAfterBackfill.body).not.toContain('Billing queue audited.');

    const ledger1 = await readArchiveLedger(engine, 'conversations');
    expect(ledger1).toHaveLength(1);
    expect(ledger1[0]!.messages).toBe(4);

    // 4. Second backfill is unchanged
    const backfill2 = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-10',
      to: '2026-12-10',
      readers: [reader],
      now: new Date('2026-12-10T11:15:00.000Z'),
    });
    expect(backfill2.written).toBe(0);
    expect(backfill2.unchanged).toBe(1);

    // 5. Append new turns on the SAME day -> must keep archiving (NOT frozen)
    const dbGrow = new Database(dbPath);
    const insGrow = dbGrow.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    insGrow.run('s-mono-inplace', 'user', u2, t7, 0, 'uid-m-u2');
    insGrow.run('s-mono-inplace', 'assistant', a2, t8, 0, 'uid-m-a2');
    dbGrow.close();

    const liveRun = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-10T12:00:00.000Z'),
    });
    expect(liveRun.written).toBe(1);
    expect(liveRun.days[0]?.status).toBe('written');

    const pageAfterGrow = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'))!;
    expect(pageAfterGrow.body).toContain(u2);
    expect(pageAfterGrow.body).toContain(a2);
    expect(pageAfterGrow.body.split(a1).length - 1).toBe(1);

    // 6. An original turn missing from the store stays on the page, and the new turn is added
    const dbLoss = new Database(dbPath);
    dbLoss.prepare('DELETE FROM messages WHERE message_uid = ?').run('uid-m-u1');
    dbLoss.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-mono-inplace', 'user', u3, t8 + 10, 0, 'uid-m-u3');
    dbLoss.close();

    const afterLoss = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-10T13:00:00.000Z'),
    });
    expect(afterLoss.written).toBe(1);
    expect(afterLoss.days[0]?.status).toBe('written');
    const pageAfterLoss = (await archivedPages(engine)).find(p => p.slug.startsWith('conversations/hermes/2026-12-10/'))!;
    for (const text of [u1, a1, u2, a2, u3]) expect(pageAfterLoss.body).toContain(text);
    expect(pageAfterLoss.body).not.toContain('Billing queue audited.');
  }, 60_000);

  test('(e2) monotonic backfill reconciles already-archived rotated continuation pages and preserves subsequent same-day turns', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const t = Math.floor(Date.parse('2026-12-10T14:00:00.000Z') / 1000);

    // 1. Seed pre-fix archive for rotated sessions s-r1 and s-r2 (s-r2 has carried copies + summary + unique turns)
    const seeded = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [
        staticReader('hermes', [
          conversation('hermes', 's-r1', [
            ['user', iso(t + 1), 'Draft the fund-a memo.'],
            ['assistant', iso(t + 2), 'Drafted the fund-a memo.'],
          ]),
          conversation('hermes', 's-r2', [
            ['assistant', iso(t + 10), 'Summary of fund-a memo draft.'],
            ['user', iso(t + 11), 'Draft the fund-a memo.'],
            ['assistant', iso(t + 12), 'Drafted the fund-a memo.'],
            ['user', iso(t + 13), 'Add the Q4 appendix.'],
            ['assistant', iso(t + 14), 'Added the Q4 appendix.'],
          ]),
        ]),
      ],
      now: new Date('2026-12-10T14:30:00.000Z'),
    });
    expect(seeded.written).toBe(2);

    // 2. Real Hermes state.db with parent_session_id link s-r2 -> s-r1
    const root = join(dir, 'mono-rotated');
    mkdirSync(root, { recursive: true });
    const dbPath = join(root, 'state.db');
    const db = createModernHermesDb(dbPath);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('s-r1', 'cli', null, t);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('s-r2', 'cli', 's-r1', t + 10);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run('s-r1', 'user', 'Draft the fund-a memo.', t + 1, 0, 'r-uid-1');
    ins.run('s-r1', 'assistant', 'Drafted the fund-a memo.', t + 2, 0, 'r-uid-2');
    ins.run('s-r2', 'assistant', 'Summary of fund-a memo draft.', t + 10, 1, 'r-sum-2');
    ins.run('s-r2', 'user', 'Draft the fund-a memo.', t + 11, 0, 'r-uid-1');
    ins.run('s-r2', 'assistant', 'Drafted the fund-a memo.', t + 12, 0, 'r-uid-2');
    ins.run('s-r2', 'user', 'Add the Q4 appendix.', t + 13, 0, 'r-uid-3');
    ins.run('s-r2', 'assistant', 'Added the Q4 appendix.', t + 14, 0, 'r-uid-4');
    db.close();

    const reader = fileReader({ format: 'hermes', root, extension: '.db' });

    // 3. Backfill reconciles s-r2 cleanly without freezing or losing unique turns
    const reconciled = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-10',
      to: '2026-12-10',
      readers: [reader],
      now: new Date('2026-12-10T14:35:00.000Z'),
    });
    expect(reconciled.written).toBe(1);
    expect(reconciled.unchanged).toBe(1);

    const pages = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/hermes/2026-12-10/'));
    expect(pages).toHaveLength(2);
    const combinedBody = pages.map(p => p.body).join('\n');
    expect(combinedBody.split('Draft the fund-a memo.').length - 1).toBe(1);
    expect(combinedBody.split('Drafted the fund-a memo.').length - 1).toBe(1);
    expect(combinedBody.split('Add the Q4 appendix.').length - 1).toBe(1);
    expect(combinedBody.split('Added the Q4 appendix.').length - 1).toBe(1);
    expect(combinedBody).not.toContain('Summary of fund-a memo draft.');

    // 4. Subsequent same-day turn in s-r2 keeps archiving cleanly
    const dbMore = new Database(dbPath);
    dbMore.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('s-r2', 'user', 'Send final memo to alice-example.', t + 20, 0, 'r-uid-5');
    dbMore.close();

    const afterNewTurn = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-10T15:00:00.000Z'),
    });
    expect(afterNewTurn.written).toBe(1);
    const pagesAfter = (await archivedPages(engine)).filter(p => p.slug.startsWith('conversations/hermes/2026-12-10/'));
    const combinedAfter = pagesAfter.map(p => p.body).join('\n');
    expect(combinedAfter).toContain('Send final memo to alice-example.');
    expect(combinedAfter.split('Draft the fund-a memo.').length - 1).toBe(1);
  }, 60_000);

  test('(f) dropped carried turns, carried clarify rows, and dropped summaries preserve ScanOnlyTurns secret redaction (bare-echo + dangling-label)', async () => {
    const dbPath = join(dir, 'rotated-redaction.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T16:00:00.000Z') / 1000);

    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('s-sec-1', 'cli', null, baseTs);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('s-sec-2', 'cli', 's-sec-1', baseTs + 60);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    );
    const secretVal = ['widget', 'secret', '9911', 'xyz'].join('-');
    const clarifyBareSecret = ['clarify', 'bare', '7744', 'abc'].join('-');
    const danglingNextSecret = ['dangling', 'next', '5522', 'qrs'].join('-');
    const summarySecret = ['summary', 'only', '3311', 'mno'].join('-');
    const clarifyPayload = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Deploy token:', status: 'answered', user_response: clarifyBareSecret }],
    });

    // Parent contains inline-labeled secret, clarify with dangling-label question -> bare answer, and a dangling-label turn
    ins.run('s-sec-1', 'user', 'Staging password: ' + secretVal, null, null, baseTs + 1, 0, 'sec-u1');
    ins.run('s-sec-1', 'tool', clarifyPayload, 'call-sec-1', 'clarify', baseTs + 2, 0, 'sec-c1');
    ins.run('s-sec-1', 'assistant', 'Staging password:', null, null, baseTs + 3, 0, 'sec-a-dangling');

    // Rotated child has a dropped _compressed_summary holding a labeled secret, carried inline secret, carried clarify (dangling question -> bare secret),
    // and carried dangling-label turn immediately before a kept bare secret turn, plus an echo of all three secrets
    ins.run('s-sec-2', 'assistant', '## Summary\nCache api_key: ' + summarySecret, null, null, baseTs + 60, 1, 'sec-sum');
    ins.run('s-sec-2', 'user', 'Staging password: ' + secretVal, null, null, baseTs + 61, 0, 'sec-u1');
    ins.run('s-sec-2', 'tool', clarifyPayload, 'call-sec-1', 'clarify', baseTs + 62, 0, 'sec-c1');
    ins.run('s-sec-2', 'assistant', 'Staging password:', null, null, baseTs + 63, 0, 'sec-a-dangling');
    ins.run('s-sec-2', 'user', danglingNextSecret, null, null, baseTs + 64, 0, 'sec-u-bare-next');
    ins.run(
      's-sec-2',
      'assistant',
      'Received ' + secretVal + ', ' + clarifyBareSecret + ', and ' + summarySecret + ' successfully.',
      null,
      null,
      baseTs + 65,
      0,
      'sec-a2',
    );
    db.close();

    const loaded = await loadSession('hermes', 's-sec-2', [dbPath]);
    expect(loaded).not.toBeNull();
    expect(loaded!.session.messages).toHaveLength(2);
    const redacted = redactSession(loaded!.session, { patterns: [] });
    const allRedactedText = redacted.session.messages.map(m => m.text).join('\n');
    expect(allRedactedText).not.toContain(secretVal);
    expect(allRedactedText).not.toContain(clarifyBareSecret);
    expect(allRedactedText).not.toContain(danglingNextSecret);
    expect(allRedactedText).not.toContain(summarySecret);
    expect(redacted.session.messages[0]!.text).toContain('<REDACTED:');
    expect(redacted.session.messages[1]!.text).toContain('<REDACTED:');
  });

  test('(g) legacy rotated clarify clone without message_uid and carry-only child expectedEmpty work cleanly', async () => {
    const dbPath = join(dir, 'legacy-clarify-and-carry-only.db');
    const db = new Database(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T17:00:00.000Z') / 1000);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, tool_call_id TEXT, tool_name TEXT, timestamp REAL NOT NULL
      );
    `);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('lc-p', 'cli', null, baseTs);
    db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)').run('lc-c', 'cli', 'lc-p', baseTs + 60);
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, tool_call_id, tool_name, timestamp) VALUES (?, ?, ?, ?, ?, ?)');
    const clarifyJson = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Region?', status: 'answered', user_response: 'east' }],
    });
    ins.run('lc-p', 'tool', clarifyJson, 'call-lc-1', 'clarify', baseTs + 5);
    // Exact cloned clarify row in child with NO message_uid column and NO new unique turns
    ins.run('lc-c', 'tool', clarifyJson, 'call-lc-1', 'clarify', baseTs + 5);
    db.close();

    const childOnly = await drainHermes(dbPath, 'lc-c');
    expect(childOnly.sessions).toHaveLength(0);
    expect(childOnly.diag.expectedEmpty).toBe(true);
  });

  test('(h) pooled snapshot reuses O(N) Euler-tour forest index across deep chains (>=66), skips leaf caching, and covers legacy exact-key lookups and cycle tails', async () => {
    const dbPath = join(dir, 'deep-pooled-chain.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T18:00:00.000Z') / 1000);
    const depth = 66;
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    const insMsg = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    for (let d = 0; d < depth; d++) {
      const sid = 'chain-' + d;
      const pid = d === 0 ? null : 'chain-' + (d - 1);
      insSess.run(sid, 'cli', pid, baseTs + d * 100);
      for (let carry = Math.max(0, d - 2); carry < d; carry++) {
        insMsg.run(sid, 'user', 'Unique turn ' + carry, baseTs + d * 100 + carry, 0, 'chain-uid-' + carry);
      }
      // Also carry chain-0 into chain-65 to exercise deep Euler-tour ancestor interval lookup
      if (d === depth - 1) {
        insMsg.run(sid, 'user', 'Unique turn 0', baseTs + d * 100 + 25, 0, 'chain-uid-0');
      }
      insMsg.run(sid, 'user', 'Unique turn ' + d, baseTs + d * 100 + 50, 0, 'chain-uid-' + d);
    }

    // 2-node cycle + 33-node tail: cycle-broken Euler-tour forest handles deep cycle tails cleanly
    insSess.run('ct-cyc-a', 'cli', 'ct-cyc-b', baseTs + 90_000);
    insSess.run('ct-cyc-b', 'cli', 'ct-cyc-a', baseTs + 90_010);
    insMsg.run('ct-cyc-a', 'user', 'Cycle root turn', baseTs + 90_001, 0, 'ct-u-root');
    for (let i = 0; i < 33; i++) {
      const sid = 'ct-tail-' + i;
      const pid = i === 0 ? 'ct-cyc-b' : 'ct-tail-' + (i - 1);
      insSess.run(sid, 'cli', pid, baseTs + 91_000 + i * 10);
      insMsg.run(sid, 'user', 'Cycle tail turn ' + i, baseTs + 91_001 + i * 10, 0, 'ct-u-' + i);
    }
    db.close();

    const pool = createHermesSnapshotPool();
    try {
      const { handle } = pool.acquire(dbPath, { cap: 64 * 1024 * 1024 });
      const origQuery = handle.db.query.bind(handle.db);
      const wrappedStmts = new WeakSet<object>();
      const queriedMessageSessions: string[] = [];
      (handle.db as unknown as { query: typeof origQuery }).query = ((sql: string) => {
        const stmt = origQuery(sql);
        if (sql.includes('FROM messages WHERE session_id = ?') && !wrappedStmts.has(stmt)) {
          wrappedStmts.add(stmt);
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            queriedMessageSessions.push(String(args[0]));
            return origAll(...(args as []));
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof origQuery;

      for (let d = 0; d < depth; d++) {
        const loaded = await loadSession('hermes', 'chain-' + d, [dbPath], { snapshotPool: pool });
        expect(loaded).not.toBeNull();
        expect(loaded!.session.messages.map(m => m.text)).toEqual(['Unique turn ' + d]);
      }
      expect(queriedMessageSessions).toHaveLength(depth);
      const cache = handle.getSessionDedupCache();
      expect(cache.forest).not.toBeNull();
      expect(cache.parsedParents.has('chain-0')).toBe(true);
      expect(cache.parsedParents.has('chain-64')).toBe(true);
      // Leaf session chain-65 has no child, so it must NOT be cached in parsedParents
      expect(cache.parsedParents.has('chain-65')).toBe(false);
      // Stored keys are fixed-length 32-hex SHA-256 digests, never raw message bodies
      expect(cache.uidKeyTins.size).toBe(depth - 1);
      for (const digest of cache.uidKeyTins.keys()) {
        expect(digest).toMatch(/^[0-9a-f]{32}$/);
      }

      // Cycle-tail load works cleanly through the cycle-broken forest
      const tailLoaded = await loadSession('hermes', 'ct-tail-32', [dbPath], { snapshotPool: pool });
      expect(tailLoaded!.session.messages.map(m => m.text)).toEqual(['Cycle tail turn 32']);
      expect(cache.parsedParents.has('ct-tail-32')).toBe(false);
    } finally {
      pool.close();
    }

    // Legacy no-message_uid rotated chain past depth 32 exercises hasAncestorExactKey Euler-tour lookup
    const legPath = join(dir, 'legacy-deep-exact.db');
    const ldb = new Database(legPath);
    ldb.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL NOT NULL
      );
    `);
    const insLS = ldb.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    const insLM = ldb.prepare('INSERT INTO messages (session_id, role, content, timestamp) VALUES (?, ?, ?, ?)');
    for (let d = 0; d < 35; d++) {
      insLS.run('ld-' + d, 'cli', d === 0 ? null : 'ld-' + (d - 1), baseTs + d * 10);
      insLM.run('ld-' + d, 'user', 'Legacy turn ' + d, baseTs + d * 10 + 1);
      if (d === 34) {
        // Exact clone of ld-0 turn carried across 34 rotated descendants
        insLM.run('ld-34', 'user', 'Legacy turn 0', baseTs + 1);
      }
    }
    ldb.close();
    const legLoaded = await loadSession('hermes', 'ld-34', [legPath]);
    expect(legLoaded!.session.messages.map(m => m.text)).toEqual(['Legacy turn 34']);
  });

  test('(i) ancestor SQLITE_CORRUPT read failure caches failedSessions on shared pool, rejects strict loadSession, and keeps unrelated healthy sessions working', async () => {
    const dbPath = join(dir, 'corrupt-ancestor.db');
    const db = createModernHermesDb(dbPath);
    const baseTs = Math.floor(Date.parse('2026-12-10T19:00:00.000Z') / 1000);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    insSess.run('corrupt-p', 'cli', null, baseTs);
    insSess.run('corrupt-c', 'cli', 'corrupt-p', baseTs + 60);
    insSess.run('corrupt-c2', 'cli', 'corrupt-p', baseTs + 120);
    insSess.run('healthy-s', 'cli', null, baseTs + 180);
    const ins = db.prepare('INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)');
    ins.run('corrupt-p', 'user', 'Original parent turn.', baseTs + 1, 0, 'corrupt-u1');
    ins.run('corrupt-c', 'user', 'Original parent turn.', baseTs + 61, 0, 'corrupt-u1');
    ins.run('corrupt-c', 'assistant', 'Child unique turn.', baseTs + 62, 0, 'corrupt-a1');
    ins.run('corrupt-c2', 'user', 'Sibling unique turn.', baseTs + 121, 0, 'corrupt-u2');
    ins.run('healthy-s', 'user', 'Unrelated healthy turn.', baseTs + 181, 0, 'healthy-u1');
    db.close();

    const pool = createHermesSnapshotPool();
    try {
      const { handle } = pool.acquire(dbPath, { cap: 64 * 1024 * 1024 });
      const origQuery = handle.db.query.bind(handle.db);
      const wrappedStmts = new WeakSet<object>();
      let corruptParentQueries = 0;
      (handle.db as unknown as { query: typeof origQuery }).query = ((sql: string) => {
        const stmt = origQuery(sql);
        if (sql.includes('FROM messages WHERE session_id = ?') && !wrappedStmts.has(stmt)) {
          wrappedStmts.add(stmt);
          const origAll = stmt.all.bind(stmt);
          stmt.all = ((...args: unknown[]) => {
            if (args[0] === 'corrupt-p') {
              corruptParentQueries++;
              throw Object.assign(new Error('database disk image is malformed'), { code: 'SQLITE_CORRUPT' });
            }
            return origAll(...(args as []));
          }) as typeof stmt.all;
        }
        return stmt;
      }) as typeof origQuery;

      // 1. First targeted loadSession on corrupt-c throws strict error
      await expect(loadSession('hermes', 'corrupt-c', [dbPath], { snapshotPool: pool })).rejects.toThrow('corrupt-p');
      expect(corruptParentQueries).toBe(1);

      // 2. Repeated loadSession on corrupt-c and sibling corrupt-c2 hit cached failedSessions without re-querying corrupt-p
      await expect(loadSession('hermes', 'corrupt-c', [dbPath], { snapshotPool: pool })).rejects.toThrow('corrupt-p');
      await expect(loadSession('hermes', 'corrupt-c2', [dbPath], { snapshotPool: pool })).rejects.toThrow('corrupt-p');
      expect(corruptParentQueries).toBe(1);

      // 3. Unrelated healthy session on the exact same pool loads cleanly
      const healthy = await loadSession('hermes', 'healthy-s', [dbPath], { snapshotPool: pool });
      expect(healthy).not.toBeNull();
      expect(healthy!.session.messages.map(m => m.text)).toEqual(['Unrelated healthy turn.']);

      // 4. Full scan also suppresses corrupt-p descendants and yields only healthy-s while surfacing partialError
      const gen = hermesAdapter.parse(dbPath, { snapshotPool: pool });
      const sessions: ParsedSession[] = [];
      let diag!: FileDiagnostics;
      for (;;) {
        const step = await gen.next();
        if (step.done) { diag = step.value; break; }
        sessions.push(step.value);
      }
      expect(sessions.map(s => s.meta.sessionId)).toEqual(['healthy-s']);
      expect(diag.partialError).toContain('corrupt-p');
      expect(corruptParentQueries).toBe(1);
    } finally {
      pool.close();
    }
  });

  // ── (j) _compressed_summary=1 bare-echo redaction across standard, merged, assistant summaries + dangling-label isolation ──
  const baseTs = Math.floor(Date.parse('2026-12-16T09:00:00Z') / 1000);
  test('(j) _compressed_summary=1 standard, merged, and assistant summaries seed bare-echo redaction without dangling-label bleed', async () => {
    const dbPath = join(dir, 'compressed-summary-echo.db');
    const db = createModernHermesDb(dbPath);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    insSess.run('s-summary-echo', 'cli', null, baseTs);
    insSess.run('s-dangling-iso', 'cli', null, baseTs + 100);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );

    const stdSecret = ['acme', 'std', 'summary', '7711'].join('-');
    const mergedSecret = ['acme', 'merged', 'summary', '8822'].join('-');
    const assistantSecret = ['acme', 'asst', 'summary', '9933'].join('-');

    ins.run(
      's-summary-echo',
      'user',
      '[CONTEXT COMPACTION — REFERENCE ONLY] Summary.\napi_key: ' + stdSecret,
      baseTs + 1,
      1,
      null,
    );
    ins.run(
      's-summary-echo',
      'user',
      'Compacted summary.\npassword: ' +
        mergedSecret +
        '\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nRun the release checklist.',
      baseTs + 2,
      1,
      'uid-merged-turn',
    );
    ins.run(
      's-summary-echo',
      'assistant',
      '[CONTEXT SUMMARY] Assistant notes.\naccess_token: ' + assistantSecret,
      baseTs + 3,
      1,
      null,
    );
    ins.run(
      's-summary-echo',
      'assistant',
      'Checked ' + stdSecret + ' and ' + mergedSecret + ' and ' + assistantSecret + ' cleanly.',
      baseTs + 4,
      0,
      'uid-echo-reply',
    );

    const benignFirstLine = 'buildtoken4499xyz';
    ins.run('s-dangling-iso', 'user', benignFirstLine + '\nSummary body without secrets.', baseTs + 101, 1, null);
    ins.run('s-dangling-iso', 'user', 'We mentioned ' + benignFirstLine + ' earlier.', baseTs + 102, 0, 'iso-1');
    ins.run('s-dangling-iso', 'user', 'Please rotate the API key:', baseTs + 103, 0, 'iso-2');
    db.close();

    const loadedEcho = await loadSession('hermes', 's-summary-echo', [dbPath]);
    expect(loadedEcho).not.toBeNull();
    expect(loadedEcho!.session.messages.map((m) => m.text)).toEqual([
      'Run the release checklist.',
      'Checked ' + stdSecret + ' and ' + mergedSecret + ' and ' + assistantSecret + ' cleanly.',
    ]);
    const redactedEcho = redactSession(loadedEcho!.session, { patterns: [] });
    const echoJoined = redactedEcho.session.messages.map((m) => m.text).join('\n');
    expect(echoJoined).not.toContain(stdSecret);
    expect(echoJoined).not.toContain(mergedSecret);
    expect(echoJoined).not.toContain(assistantSecret);
    expect(redactedEcho.session.messages[0]!.text).toBe('Run the release checklist.');

    const loadedIso = await loadSession('hermes', 's-dangling-iso', [dbPath]);
    expect(loadedIso).not.toBeNull();
    const redactedIso = redactSession(loadedIso!.session, { patterns: [] });
    expect(redactedIso.session.messages[0]!.text).toBe('We mentioned ' + benignFirstLine + ' earlier.');

    // 6. Earlier _compressed_summary=1 must NOT steal a trailing dangling label from a
    // trailing filtered notice after the last kept turn.
    const trailingSecret = ['widget', 'trailing', '9911'].join('-');
    const trailingDbPath = join(dir, 'summary-before-trailing-notice.db');
    const tdb = createModernHermesDb(trailingDbPath);
    tdb.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-trail', 'cli', baseTs);
    const tins = tdb.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, display_kind, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    tins.run('s-trail', 'assistant', 'Earlier compacted summary.', baseTs + 1, 1, null, null);
    tins.run('s-trail', 'assistant', 'Echo: ' + trailingSecret, baseTs + 2, 0, null, 't-echo');
    tins.run('s-trail', 'user', 'Staging password:', baseTs + 3, 0, null, 't-label');
    tins.run('s-trail', 'user', trailingSecret, baseTs + 4, 0, 'process_complete', null);
    tdb.close();

    const loadedTrail = await loadSession('hermes', 's-trail', [trailingDbPath]);
    expect(loadedTrail).not.toBeNull();
    const redactedTrail = redactSession(loadedTrail!.session, { patterns: [] });
    expect(redactedTrail.session.messages.map((m) => m.text)).toEqual([
      'Echo: <REDACTED:labeled_credential>',
      'Staging password:',
    ]);
  });

  // ── (k) NULL / non-positive timestamp duplicates must not suppress valid-timestamp turns ──
  test('(k) NULL and non-positive timestamp duplicates sort after valid timestamps and preserve real turns', async () => {
    const dbPath = join(dir, 'null-ts-order.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT, parent_session_id TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT,
        message_uid TEXT, _compressed_summary INTEGER DEFAULT 0
      );
    `);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-null-ts', 'cli', baseTs);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run('s-null-ts', 'user', 'Keep this real turn.', null, 'uid-real-1');
    ins.run('s-null-ts', 'assistant', 'Keep this real reply.', 0, 'uid-real-2');
    ins.run('s-null-ts', 'user', 'Keep this real turn.', baseTs + 10, 'uid-real-1');
    ins.run('s-null-ts', 'assistant', 'Keep this real reply.', baseTs + 20, 'uid-real-2');
    db.close();

    const loaded = await loadSession('hermes', 's-null-ts', [dbPath]);
    expect(loaded).not.toBeNull();
    expect(loaded!.session.messages).toHaveLength(2);
    expect(loaded!.session.messages[0]).toMatchObject({
      role: 'user',
      timestamp: iso(baseTs + 10),
      text: 'Keep this real turn.',
    });
    expect(loaded!.session.messages[1]).toMatchObject({
      role: 'assistant',
      timestamp: iso(baseTs + 20),
      text: 'Keep this real reply.',
    });
    const keptId1 = archiveMessageId({ role: 'user', timestamp: iso(baseTs + 10), text: 'Keep this real turn.' });
    const keptId2 = archiveMessageId({ role: 'assistant', timestamp: iso(baseTs + 20), text: 'Keep this real reply.' });
    expect(loaded!.session.filteredMessageIds ?? []).not.toContain(keptId1);
    expect(loaded!.session.filteredMessageIds ?? []).not.toContain(keptId2);
  });

  // ── (l) Nested compaction wrappers and negative PRIOR CONTEXT guards on _compressed_summary=1 ──
  test('(l) unwraps nested compaction wrappers inside _compressed_summary=1 and drops malformed PRIOR CONTEXT rows', async () => {
    const dbPath = join(dir, 'nested-and-guards.db');
    const db = createModernHermesDb(dbPath);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('s-nested', 'cli', baseTs);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run('s-nested', 'user', 'Deploy widget-api to staging.', baseTs + 1, 0, 'uid-deploy');
    ins.run(
      's-nested',
      'user',
      '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier notes.\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\nSummary block.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Inner summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nDeploy widget-api to staging.',
      baseTs + 2,
      1,
      'uid-deploy',
    );
    ins.run(
      's-nested',
      'user',
      '[PRIOR CONTEXT — for reference only; not a new message]\nEarlier notes.\n\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\n\nSummary block.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n[CONTEXT COMPACTION — REFERENCE ONLY] Inner summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nVerify smoke metrics.',
      baseTs + 3,
      1,
      'uid-smoke',
    );
    ins.run(
      's-nested',
      'user',
      '[PRIOR CONTEXT — for reference only; not a new message]\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\nShould not leak without delimiter.',
      baseTs + 4,
      1,
      null,
    );
    ins.run(
      's-nested',
      'user',
      '[PRIOR CONTEXT — for reference only; not a new message]\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n[END OF PRIOR CONTEXT — COMPACTION SUMMARY BELOW]\nPure summary with no trailing turn.',
      baseTs + 5,
      1,
      null,
    );
    db.close();

    const { sessions } = await drainHermes(dbPath);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.messages.map((m) => m.text)).toEqual([
      'Deploy widget-api to staging.',
      'Verify smoke metrics.',
    ]);
  });

  // ── (m) Multi-chain Euler-tour forest isolation + shared-UID sibling branches without thrashing ──
  test('(m) isolates multi-chain Euler-tour subtrees with shared UIDs across sibling branches and skips leaf caching', async () => {
    const dbPath = join(dir, 'multi-chain-forest.db');
    const db = createModernHermesDb(dbPath);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    const insMsg = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)',
    );
    for (let c = 0; c < 17; c++) {
      const chainBase = baseTs + c * 1000;
      for (let d = 0; d < 34; d++) {
        const sid = `ev-c${c}-d${d}`;
        const rawPid = d === 0 ? null : c === 0 && d === 33 ? `  ev-c${c}-d${d - 1}  ` : `ev-c${c}-d${d - 1}`;
        insSess.run(sid, 'cli', rawPid, chainBase + d * 10);
        if (d === 0) {
          // Deliberately reuse the same message_uid across sibling chains to verify Euler-tour ancestor bounds
          insMsg.run(sid, 'user', 'Shared root turn', chainBase + 1, 'shared-root-uid');
          insMsg.run(sid, 'user', `Root turn for chain ${c}`, chainBase + 2, `ev-uid-${c}-root`);
        } else if (d === 33) {
          insMsg.run(sid, 'user', 'Shared root turn', chainBase + 1, 'shared-root-uid');
          insMsg.run(sid, 'user', `Root turn for chain ${c}`, chainBase + 2, `ev-uid-${c}-root`);
          insMsg.run(sid, 'user', `Leaf turn for chain ${c}`, chainBase + d * 10 + 1, `ev-uid-${c}-leaf`);
        } else {
          insMsg.run(sid, 'user', `Mid turn ${c}-${d}`, chainBase + d * 10 + 1, `ev-uid-${c}-${d}`);
        }
      }
    }
    insSess.run('ev-c0-extra-leaf', 'cli', 'ev-c0-d32', baseTs + 20000);
    insMsg.run('ev-c0-extra-leaf', 'user', 'Shared root turn', baseTs + 1, 'shared-root-uid');
    insMsg.run('ev-c0-extra-leaf', 'user', 'Root turn for chain 0', baseTs + 2, 'ev-uid-0-root');
    insMsg.run('ev-c0-extra-leaf', 'user', 'Extra leaf turn after forest build', baseTs + 20001, 'ev-uid-0-extra');
    db.close();

    const pool = createHermesSnapshotPool();
    try {
      const { handle } = pool.acquire(dbPath, { cap: 64 * 1024 * 1024 });
      for (let c = 0; c < 17; c++) {
        // Every chain root keeps its own 'Shared root turn' (sibling roots do NOT suppress each other)
        const root = await loadSession('hermes', `ev-c${c}-d0`, [dbPath], { snapshotPool: pool });
        expect(root!.session.messages.map((m) => m.text)).toEqual(['Shared root turn', `Root turn for chain ${c}`]);
        const leaf = await loadSession('hermes', `ev-c${c}-d33`, [dbPath], { snapshotPool: pool });
        expect(leaf).not.toBeNull();
        expect(leaf!.session.messages.map((m) => m.text)).toEqual([`Leaf turn for chain ${c}`]);
      }
      const cache = handle.getSessionDedupCache();
      expect(cache.forest?.referencedParentIds.has('ev-c0-d32')).toBe(true);
      expect(cache.parsedParents.has('ev-c0-d32')).toBe(true);
      expect(cache.parsedParents.has('ev-c0-d33')).toBe(false);

      const extraLeaf = await loadSession('hermes', 'ev-c0-extra-leaf', [dbPath], { snapshotPool: pool });
      expect(extraLeaf).not.toBeNull();
      expect(extraLeaf!.session.messages.map((m) => m.text)).toEqual(['Extra leaf turn after forest build']);
    } finally {
      pool.close();
    }
  });

  // ── (n) Carried-only empty session reports accurate zeroSessionsReason ──
  test('(n) reports carried-copy zeroSessionsReason when a targeted child has only deduplicated carried rows', async () => {
    const dbPath = join(dir, 'carried-only-empty.db');
    const db = createModernHermesDb(dbPath);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    insSess.run('co-parent', 'cli', null, baseTs);
    insSess.run('co-child', 'cli', 'co-parent', baseTs + 60);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, message_uid) VALUES (?, ?, ?, ?, ?)',
    );
    ins.run('co-parent', 'user', 'Parent only turn.', baseTs + 1, 'co-uid-1');
    ins.run('co-child', 'user', 'Parent only turn.', baseTs + 1, 'co-uid-1');
    db.close();

    const gen = hermesAdapter.parse(dbPath, { sessionId: 'co-child' });
    const sessions: ParsedSession[] = [];
    let diag!: FileDiagnostics;
    for (;;) {
      const step = await gen.next();
      if (step.done) { diag = step.value; break; }
      sessions.push(step.value);
    }
    expect(sessions).toHaveLength(0);
    expect(diag.expectedEmpty).toBe(true);
    expect(diag.zeroSessionsReason).toBe('all turns in store were deduplicated carried copies');
  });

  // ── (o) Undated ancestor rows must not suppress dated continuation turns or clarify answers ──
  test('(o) undated ancestor rows do not suppress dated child dialogue or clarify turns while still deduplicating undated duplicates', async () => {
    const dbPath = join(dir, 'undated-ancestor-vs-dated-child.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT, parent_session_id TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT,
        message_uid TEXT, _compressed_summary INTEGER DEFAULT 0
      );
    `);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    insSess.run('ua-parent', 'cli', null, baseTs);
    insSess.run('ua-child', 'cli', 'ua-parent', baseTs + 60);
    insSess.run('ua-grandchild', 'cli', 'ua-child', baseTs + 120);
    insSess.run('ua-sibling', 'cli', 'ua-parent', baseTs + 180);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, tool_call_id, tool_name, message_uid) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
    const clarifyJson = JSON.stringify({
      outcome: 'submitted',
      responses: [{ question: 'Pick target env?', status: 'answered', user_response: 'staging' }],
    });
    // Parent has undated (NULL / 0) user, assistant, and clarify rows
    ins.run('ua-parent', 'user', 'Run smoke test.', null, null, null, 'ua-u1');
    ins.run('ua-parent', 'assistant', 'Smoke test passed.', 0, null, null, 'ua-a1');
    ins.run('ua-parent', 'tool', clarifyJson, null, 'tc-1', 'clarify', 'ua-c1');
    // Child carries the same UIDs WITH valid positive timestamps + a unique same-day turn
    ins.run('ua-child', 'user', 'Run smoke test.', baseTs + 61, null, null, 'ua-u1');
    ins.run('ua-child', 'assistant', 'Smoke test passed.', baseTs + 62, null, null, 'ua-a1');
    ins.run('ua-child', 'tool', clarifyJson, baseTs + 63, 'tc-1', 'clarify', 'ua-c1');
    ins.run('ua-child', 'user', 'Proceed to canary.', baseTs + 64, null, null, 'ua-u2');
    // Grandchild carries dated and undated copies of the child's turns + a unique turn
    ins.run('ua-grandchild', 'user', 'Run smoke test.', baseTs + 61, null, null, 'ua-u1');
    ins.run('ua-grandchild', 'assistant', 'Smoke test passed.', 0, null, null, 'ua-a1');
    ins.run('ua-grandchild', 'tool', clarifyJson, baseTs + 63, 'tc-1', 'clarify', 'ua-c1');
    ins.run('ua-grandchild', 'user', 'Canary looks healthy.', baseTs + 125, null, null, 'ua-u3');
    // Sibling of child carries an undated duplicate of parent + a unique dated turn
    ins.run('ua-sibling', 'user', 'Run smoke test.', null, null, null, 'ua-u1');
    ins.run('ua-sibling', 'user', 'Sibling unique turn.', baseTs + 181, null, null, 'ua-u4');
    db.close();

    // Full scan & targeted loadSession parity
    const full = await drainHermes(dbPath);
    const byId = new Map(full.sessions.map((s) => [s.meta.sessionId, s]));
    const childFull = byId.get('ua-child')!;
    const childTargeted = (await loadSession('hermes', 'ua-child', [dbPath]))!.session;
    const expectedChildTexts = ['Run smoke test.', 'Smoke test passed.', 'Pick target env?', 'staging', 'Proceed to canary.'];
    expect(childFull.messages.map((m) => m.text)).toEqual(expectedChildTexts);
    expect(childTargeted.messages.map((m) => m.text)).toEqual(expectedChildTexts);
    const datedSmokeId = archiveMessageId({ role: 'user', timestamp: iso(baseTs + 61), text: 'Run smoke test.' });
    const datedClarifyId = archiveMessageId({ role: 'user', timestamp: iso(baseTs + 63), text: 'staging' });
    expect(childFull.filteredMessageIds ?? []).not.toContain(datedSmokeId);
    expect(childFull.filteredMessageIds ?? []).not.toContain(datedClarifyId);
    expect(childTargeted.filteredMessageIds ?? []).not.toContain(datedSmokeId);

    // Grandchild deduplicates both dated and undated copies once child seeded dated uidKeys
    const gcFull = byId.get('ua-grandchild')!;
    const gcTargeted = (await loadSession('hermes', 'ua-grandchild', [dbPath]))!.session;
    expect(gcFull.messages.map((m) => m.text)).toEqual(['Canary looks healthy.']);
    expect(gcTargeted.messages.map((m) => m.text)).toEqual(['Canary looks healthy.']);

    // Sibling deduplicates undated duplicate from parent while keeping its unique dated turn
    const sibFull = byId.get('ua-sibling')!;
    const sibTargeted = (await loadSession('hermes', 'ua-sibling', [dbPath]))!.session;
    expect(sibFull.messages.map((m) => m.text)).toEqual(['Sibling unique turn.']);
    expect(sibTargeted.messages.map((m) => m.text)).toEqual(['Sibling unique turn.']);
  });

  // ── (p) Undated dropped rows reconcile cleanly through filteredMessageIds without tripping lost-history guard ──
  test('(p) undated dropped summaries and carried duplicates emit filteredMessageIds so runTranscriptArchive does not freeze existing archived days', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const root = join(dir, 'undated-reconcile');
    mkdirSync(root, { recursive: true });
    const dbPath = join(root, 'state.db');
    const dayBase = Math.floor(Date.parse('2026-12-12T10:00:00.000Z') / 1000);
    const undatedSummary = '## Context Summary\nOld undated summary that was archived pre-fix.';

    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT,
        message_uid TEXT, _compressed_summary INTEGER DEFAULT 0
      );
    `);
    const insSess = db.prepare('INSERT INTO sessions (id, source, parent_session_id, started_at) VALUES (?, ?, ?, ?)');
    insSess.run('ur-parent', 'cli', null, dayBase);
    insSess.run('ur-child', 'cli', 'ur-parent', dayBase + 60);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run('ur-parent', 'user', 'Undated carried turn.', null, 0, 'ur-u1');
    ins.run('ur-parent', 'assistant', 'Parent dated reply.', dayBase + 10, 0, 'ur-a1');
    // Child has: an undated _compressed_summary=1, an undated carried duplicate of ur-u1, and a kept dated turn
    ins.run('ur-child', 'user', undatedSummary, null, 1, 'ur-sum');
    ins.run('ur-child', 'user', 'Undated carried turn.', 0, 0, 'ur-u1');
    ins.run('ur-child', 'user', 'Fresh child turn after fix.', dayBase + 120, 0, 'ur-u2');
    db.close();

    const expectedSummaryId = archiveMessageId({ role: 'user', timestamp: '', text: undatedSummary });
    const expectedCarriedId = archiveMessageId({ role: 'user', timestamp: '', text: 'Undated carried turn.' });

    const loaded = (await loadSession('hermes', 'ur-child', [dbPath]))!.session;
    expect(loaded.messages.map((m) => m.text)).toEqual(['Fresh child turn after fix.']);
    expect(loaded.filteredMessageIds ?? []).toContain(expectedSummaryId);
    expect(loaded.filteredMessageIds ?? []).toContain(expectedCarriedId);

    // 1. Seed a pre-fix archived day containing parent + child with the undated summary and undated carried duplicate
    const preFixParent = conversation('hermes', 'ur-parent', [
      ['user', '', 'Undated carried turn.'],
      ['assistant', iso(dayBase + 10), 'Parent dated reply.'],
    ]);
    const preFixChild = conversation('hermes', 'ur-child', [
      ['user', '', undatedSummary],
      ['user', '', 'Undated carried turn.'],
      ['user', iso(dayBase + 120), 'Fresh child turn after fix.'],
    ]);
    const seeded = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [staticReader('hermes', [preFixParent, preFixChild])],
      now: new Date('2026-12-12T11:00:00.000Z'),
    });
    expect(seeded.written).toBe(2);

    // 2. Post-fix backfill reconciles ur-child cleanly (must NOT freeze as 'kept')
    const reader = fileReader({ format: 'hermes', root, extension: '.db' });
    const backfill = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-12',
      to: '2026-12-12',
      readers: [reader],
      now: new Date('2026-12-12T11:10:00.000Z'),
    });
    expect(backfill.written).toBe(1);
    expect(backfill.unchanged).toBe(1);

    const pagesAfterBackfill = (await archivedPages(engine)).filter((p) =>
      p.slug.startsWith('conversations/hermes/2026-12-12/'),
    );
    expect(pagesAfterBackfill).toHaveLength(2);
    const combinedBody = pagesAfterBackfill.map((p) => p.body).join('\n');
    expect(combinedBody).toContain('Fresh child turn after fix.');
    expect(combinedBody).not.toContain('Old undated summary that was archived pre-fix.');
    expect(combinedBody.split('Undated carried turn.').length - 1).toBe(1);

    // 3. Subsequent live turn on the same day archives cleanly (day is not frozen)
    const dbGrow = new Database(dbPath);
    dbGrow
      .prepare('INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)')
      .run('ur-child', 'assistant', 'Live follow-up reply.', dayBase + 180, 0, 'ur-a2');
    dbGrow.close();

    const liveRun = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-12T11:20:00.000Z'),
    });
    expect(liveRun.written).toBe(1);
    const pagesAfterGrow = (await archivedPages(engine)).filter((p) =>
      p.slug.startsWith('conversations/hermes/2026-12-12/'),
    );
    expect(pagesAfterGrow.map((p) => p.body).join('\n')).toContain('Live follow-up reply.');
  });

  // ── (q) Trailing dated ScanOnlyTurns notice preserves dangling-label redaction when undated rows coexist ──
  test('(q) trailing dated dropped notice stays bound to dated dangling label when undated rows exist', async () => {
    const dbPath = join(dir, 'trailing-dated-notice-with-undated.db');
    const db = new Database(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, display_name TEXT, model TEXT,
        parent_session_id TEXT, started_at REAL NOT NULL, ended_at REAL, cwd TEXT, title TEXT
      );
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL,
        role TEXT NOT NULL, content TEXT, timestamp REAL,
        tool_call_id TEXT, tool_name TEXT, display_kind TEXT,
        message_uid TEXT, _compressed_summary INTEGER DEFAULT 0
      );
    `);
    const t = Math.floor(Date.parse('2026-12-13T10:00:00.000Z') / 1000);
    const trailingSecret = ['widget', 'trailing', '9911'].join('-');
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('tdn-1', 'cli', t);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('tdn-2', 'cli', t + 100);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, display_kind, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    // Session 1: undated row + dated echo + dated dangling label + trailing dated dropped notice holding bare secret
    ins.run('tdn-1', 'assistant', 'Earlier undated note.', null, null, 'tdn-u0');
    ins.run('tdn-1', 'assistant', 'Echo: ' + trailingSecret, t + 2, null, 'tdn-a1');
    ins.run('tdn-1', 'user', 'Staging password:', t + 3, null, 'tdn-u1');
    ins.run('tdn-1', 'user', trailingSecret, t + 4, 'process_complete', 'tdn-n1');

    // Session 2: undated benign bare value + dated turn + trailing dated dropped notice ending in a dangling label
    ins.run('tdn-2', 'user', 'benign-undated-line', null, null, 'tdn2-u0');
    ins.run('tdn-2', 'assistant', 'Dated response.', t + 102, null, 'tdn2-a1');
    ins.run('tdn-2', 'user', 'Staging password:', t + 103, 'process_complete', 'tdn2-n1');
    db.close();

    // Both loadSession and direct drainHermes must redact the echoed secret and order undated before dated
    for (const s1 of [
      (await loadSession('hermes', 'tdn-1', [dbPath]))!.session,
      (await drainHermes(dbPath, 'tdn-1')).sessions[0]!,
    ]) {
      expect(s1.messages[0]!.text).toBe('Earlier undated note.');
      expect(s1.messages[0]!.timestamp).toBe('');
      const redacted = redactSession(s1, { patterns: [] });
      const combined = redacted.session.messages.map((m) => m.text).join('\n');
      expect(combined).not.toContain(trailingSecret);
      expect(combined).toContain('<REDACTED:');
    }

    // Trailing dated dangling-label notice must NOT bleed onto the undated message at index 0
    for (const s2 of [
      (await loadSession('hermes', 'tdn-2', [dbPath]))!.session,
      (await drainHermes(dbPath, 'tdn-2')).sessions[0]!,
    ]) {
      const redacted = redactSession(s2, { patterns: [] });
      expect(redacted.session.messages[0]!.text).toBe('benign-undated-line');
    }
  });

  // ── (r) Nested compaction wrappers on _compressed_summary=1 reconcile without freezing archived days ──
  test('(r) double-wrapped _compressed_summary=1 user rows emit legacy single-stripped IDs in filteredMessageIds so backfill does not freeze the day', async () => {
    await resetPgliteState(engine);
    await engine.setConfig(ARCHIVE_TIMEZONE_KEY, 'UTC');
    await setArchiveEnabled(engine, true);

    const root = join(dir, 'nested-wrapper-reconcile');
    mkdirSync(root, { recursive: true });
    const dbPath = join(root, 'state.db');
    const t = Math.floor(Date.parse('2026-12-14T10:00:00.000Z') / 1000);

    const innerKept =
      '[CONTEXT COMPACTION — REFERENCE ONLY]\nInner summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\nContinue the canary rollout.';
    const doubleKept =
      '[CONTEXT COMPACTION — REFERENCE ONLY]\nOuter summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n' +
      innerKept;
    const innerDropOnly = '[CONTEXT COMPACTION — REFERENCE ONLY]\nStandalone inner summary with no trailing text.';
    const doubleDropOnly =
      '[CONTEXT COMPACTION — REFERENCE ONLY]\nOuter summary.\n\n--- END OF CONTEXT SUMMARY — respond to the message below, not the summary above ---\n\n' +
      innerDropOnly;

    const db = createModernHermesDb(dbPath);
    db.prepare('INSERT INTO sessions (id, source, started_at) VALUES (?, ?, ?)').run('nw-1', 'cli', t);
    const ins = db.prepare(
      'INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)',
    );
    ins.run('nw-1', 'user', doubleDropOnly, t + 1, 1, 'nw-u1');
    ins.run('nw-1', 'user', doubleKept, t + 2, 1, 'nw-u2');
    ins.run('nw-1', 'assistant', 'Canary rollout proceeding.', t + 3, 0, 'nw-a1');
    db.close();

    // 1. Seed pre-fix archived day holding what origin/master emitted (single-stripped innerKept + innerDropOnly)
    const preFix = conversation('hermes', 'nw-1', [
      ['user', iso(t + 1), innerDropOnly],
      ['user', iso(t + 2), innerKept],
      ['assistant', iso(t + 3), 'Canary rollout proceeding.'],
    ]);
    const seeded = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [staticReader('hermes', [preFix])],
      now: new Date('2026-12-14T10:30:00.000Z'),
    });
    expect(seeded.written).toBe(1);

    // 2. Post-fix backfill reconciles cleanly (must NOT freeze as 'kept')
    const reader = fileReader({ format: 'hermes', root, extension: '.db' });
    const backfill = await runTranscriptArchive(engine, {
      mode: 'backfill',
      from: '2026-12-14',
      to: '2026-12-14',
      readers: [reader],
      now: new Date('2026-12-14T10:40:00.000Z'),
    });
    expect(backfill.written).toBe(1);
    expect(backfill.days[0]?.status).toBe('written');

    const pageAfter = (await archivedPages(engine)).find((p) => p.slug.startsWith('conversations/hermes/2026-12-14/'))!;
    expect(pageAfter.body).toContain('Continue the canary rollout.');
    expect(pageAfter.body).not.toContain('Standalone inner summary with no trailing text.');
    expect(pageAfter.body).not.toContain('Inner summary.');

    // 3. Subsequent live turn on the same day archives cleanly
    const dbMore = new Database(dbPath);
    dbMore
      .prepare('INSERT INTO messages (session_id, role, content, timestamp, _compressed_summary, message_uid) VALUES (?, ?, ?, ?, ?, ?)')
      .run('nw-1', 'user', 'Verify canary dashboards.', t + 60, 0, 'nw-u3');
    dbMore.close();

    const live = await runTranscriptArchive(engine, {
      mode: 'run',
      readers: [reader],
      now: new Date('2026-12-14T10:50:00.000Z'),
    });
    expect(live.written).toBe(1);
    const pageGrow = (await archivedPages(engine)).find((p) => p.slug.startsWith('conversations/hermes/2026-12-14/'))!;
    expect(pageGrow.body).toContain('Verify canary dashboards.');
  });
});
