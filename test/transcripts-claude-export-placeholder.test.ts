/**
 * In a Claude.ai account export, a message's top-level `text` is a rendering in which every block the export cannot
 * show (thinking, tool use, tool result) becomes the sentence "This block is not supported on your current device
 * yet.", usually in a code fence. The adapter imported that sentence as part of the message wherever the assistant
 * searched, ran a tool or thought. Pinned here: the sentence is removed, fenced or bare; a message that held nothing
 * else is skipped as empty; any other text, including a message whose content has blocks this adapter does not know,
 * is kept as the export wrote it. Parser only; synthetic exports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

const PLACEHOLDER = 'This block is not supported on your current device yet.';
const fenced = '```\n' + PLACEHOLDER + '\n```';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-claude-export-text-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function turns(chat_messages: unknown[]): Promise<string[]> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify([{ uuid: 'c0a8e1f2-0000-4000-8000-0000000000c1', name: 'Release notes', created_at: '2026-11-20T10:00:00.000Z', chat_messages }]));
  const sessions: ParsedSession[] = [];
  const gen = claudeExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return sessions.flatMap(s => s.messages.map(m => `${m.role}: ${m.text}`));
}

describe('Claude.ai export: the placeholder for blocks the export cannot show', () => {
  test('fenced placeholders between the text are removed', async () => {
    const result = await turns([
      { uuid: 'h1', sender: 'human', created_at: '2026-11-20T10:00:00.000Z', text: 'What changed in the 2.0 release?', content: [{ type: 'text', text: 'What changed in the 2.0 release?' }] },
      { uuid: 'a1', sender: 'assistant', created_at: '2026-11-20T10:00:20.000Z',
        text: `Let me look that up.\n\n${fenced}\n\n${fenced}\n\nThe 2.0 release drops the legacy importer and adds offline sync.`,
        content: [
          { type: 'thinking', thinking: 'The user wants the changelog.' },
          { type: 'text', text: 'Let me look that up.' },
          { type: 'tool_use', id: 't1', name: 'web_search', input: { query: '2.0 release notes' } },
          { type: 'tool_result', tool_use_id: 't1', name: 'web_search', content: [{ type: 'text', text: 'release notes page' }] },
          { type: 'text', text: 'The 2.0 release drops the legacy importer and adds offline sync.' },
        ] },
    ]);
    expect(result).toEqual([
      'user: What changed in the 2.0 release?',
      'assistant: Let me look that up.\n\nThe 2.0 release drops the legacy importer and adds offline sync.',
    ]);
  });

  test('a bare placeholder is removed, and a message that held only placeholders is skipped', async () => {
    expect(await turns([
      { uuid: 'q1', sender: 'human', created_at: '2026-11-20T12:00:00.000Z', text: 'Run the numbers.' },
      { uuid: 'q2', sender: 'assistant', created_at: '2026-11-20T12:00:05.000Z', text: fenced, content: [{ type: 'tool_use', id: 't2', name: 'repl', input: { code: '1 + 1' } }] },
      { uuid: 'q3', sender: 'assistant', created_at: '2026-11-20T12:00:09.000Z', text: `${PLACEHOLDER}\nThe total is 2.` },
    ])).toEqual(['user: Run the numbers.', 'assistant: The total is 2.']);
  });

  test('any other text is kept as written, whatever blocks the content holds', async () => {
    expect(await turns([
      { uuid: 'v1', sender: 'human', created_at: '2026-11-20T13:00:00.000Z', text: 'Remind me to call the venue.', content: [{ type: 'voice_note', title: 'Note' }] },
      { uuid: 'v2', sender: 'assistant', created_at: '2026-11-20T13:00:05.000Z', text: 'Noted:\n\n```\ncall the venue\n```', content: [] },
    ])).toEqual(['user: Remind me to call the venue.', 'assistant: Noted:\n\n```\ncall the venue\n```']);
  });
});
