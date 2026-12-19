/**
 * A Claude.ai account export lists every message of a conversation in `chat_messages`, and each message names its
 * parent (`parent_message_uuid`; a root points at a sentinel id). An edited question or a regenerated answer is a
 * sibling of the one it replaced, and the export keeps both, with no pointer to the current one. The adapter imported
 * the list in order, so the replaced turns landed on the page beside the ones that replaced them. Pinned here: the
 * page holds the newest leaf and its ancestors, an export without parent ids keeps its order, and a turn with no text
 * on the path does not cut it. Parser only; synthetic exports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import type { FileDiagnostics, ParsedSession } from '../src/core/transcripts/types.ts';

const ROOT = '00000000-0000-4000-8000-000000000000';
const message = (uuid: string, parent: string | undefined, sender: 'human' | 'assistant', text: string, at: string) => ({
  uuid, text, content: text ? [{ type: 'text', text }] : [], sender, created_at: at, updated_at: at, attachments: [], files: [],
  ...(parent !== undefined ? { parent_message_uuid: parent } : {}),
});
const conversation = (uuid: string, name: string, chat_messages: unknown[]) => ({
  uuid, name, created_at: (chat_messages[0] as { created_at: string }).created_at, updated_at: '2026-11-12T00:00:00.000Z', chat_messages,
});

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-claude-export-branches-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function parse(conversations: unknown[]): Promise<ParsedSession[]> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(conversations));
  const sessions: ParsedSession[] = [];
  const gen = claudeExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  expect((step.value as FileDiagnostics).sessions).toBe(sessions.length);
  return sessions;
}
const turns = (s: ParsedSession) => s.messages.map(m => `${m.role}: ${m.text}`);

describe('Claude.ai export: edited and regenerated turns', () => {
  test('a regenerated answer replaces the one before it', async () => {
    const [s] = await parse([conversation('c0a8e1f2-0000-4000-8000-000000000001', 'Regenerated answer', [
      message('m1', ROOT, 'human', 'Which port does the staging proxy listen on?', '2026-11-10T10:00:00.000Z'),
      message('m2', 'm1', 'assistant', 'It listens on 8080.', '2026-11-10T10:00:05.000Z'),
      message('m3', 'm1', 'assistant', 'It listens on 8443; 8080 was the old port.', '2026-11-10T10:01:00.000Z'),
    ])]);
    expect(turns(s!)).toEqual(['user: Which port does the staging proxy listen on?', 'assistant: It listens on 8443; 8080 was the old port.']);
  });

  test('an edited question replaces the exchange it started', async () => {
    const [s] = await parse([conversation('c0a8e1f2-0000-4000-8000-000000000002', 'Edited question', [
      message('e1', ROOT, 'human', 'Book the review for Tuesday.', '2026-11-11T09:00:00.000Z'),
      message('e2', 'e1', 'assistant', 'Booked for Tuesday.', '2026-11-11T09:00:05.000Z'),
      message('e3', 'e2', 'human', 'Add the design team.', '2026-11-11T09:01:00.000Z'),
      message('e4', 'e3', 'assistant', 'Added the design team.', '2026-11-11T09:01:05.000Z'),
      message('e5', 'e2', 'human', 'Add the platform team.', '2026-11-11T09:03:00.000Z'),
      message('e6', 'e5', 'assistant', 'Added the platform team.', '2026-11-11T09:03:05.000Z'),
    ])]);
    expect(turns(s!)).toEqual(['user: Book the review for Tuesday.', 'assistant: Booked for Tuesday.', 'user: Add the platform team.', 'assistant: Added the platform team.']);
  });

  test('an edited first question starts a second root, and the newest one is the conversation', async () => {
    const [s] = await parse([conversation('c0a8e1f2-0000-4000-8000-000000000003', 'Two roots', [
      message('r1', ROOT, 'human', 'Draft the notice for Friday.', '2026-11-11T10:00:00.000Z'),
      message('r2', 'r1', 'assistant', 'Draft for Friday.', '2026-11-11T10:00:05.000Z'),
      message('r3', ROOT, 'human', 'Draft the notice for Monday.', '2026-11-11T10:02:00.000Z'),
      message('r4', 'r3', 'assistant', 'Draft for Monday.', '2026-11-11T10:02:05.000Z'),
    ])]);
    expect(turns(s!)).toEqual(['user: Draft the notice for Monday.', 'assistant: Draft for Monday.']);
  });

  test('a turn with no text on the path does not cut it', async () => {
    const [s] = await parse([conversation('c0a8e1f2-0000-4000-8000-000000000004', 'Attachment turn', [
      message('a1', ROOT, 'human', 'Summarise the attached plan.', '2026-11-12T08:00:00.000Z'),
      message('a2', 'a1', 'assistant', '', '2026-11-12T08:00:05.000Z'),
      message('a3', 'a2', 'human', 'And the budget?', '2026-11-12T08:01:00.000Z'),
      message('a4', 'a3', 'assistant', 'The budget is unchanged.', '2026-11-12T08:01:05.000Z'),
    ])]);
    expect(turns(s!)).toEqual(['user: Summarise the attached plan.', 'user: And the budget?', 'assistant: The budget is unchanged.']);
  });

  test('an export whose messages name no parent keeps every message in list order', async () => {
    const [s] = await parse([conversation('c0a8e1f2-0000-4000-8000-000000000005', 'Older export', [
      message('o1', undefined, 'human', 'First question.', '2026-11-12T09:00:00.000Z'),
      message('o2', undefined, 'assistant', 'First answer.', '2026-11-12T09:00:05.000Z'),
      message('o3', undefined, 'assistant', 'Second answer.', '2026-11-12T09:00:10.000Z'),
    ])]);
    expect(turns(s!)).toEqual(['user: First question.', 'assistant: First answer.', 'assistant: Second answer.']);
  });
});
