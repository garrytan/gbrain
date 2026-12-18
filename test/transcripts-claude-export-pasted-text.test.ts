/**
 * In a Claude.ai account export, text the person pasted (or uploaded as text) is not in a message's `text`: it is an
 * attachment, `{file_name: 'paste.txt', file_size, file_type, extracted_content}`, and `files[]` lists the same name
 * again with no content. The adapter read `text` only, so the paste was missing from the page and a message that was
 * only a paste was skipped as empty, leaving the assistant answering nothing. Pinned here: each attachment with text
 * follows the typed text as a paste block gbrain's paste detector reads; a message that was only a paste is kept; a
 * file with no text, a null attachment list or null content adds nothing; and the file name cannot break the tag.
 * Parser only; synthetic exports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import { isPasteOnly, splitPastedContent } from '../src/core/transcripts/pasted-content.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

const LOG = 'ERROR 2026-11-21T08:14:03Z worker-3 job 4821 failed: connection reset by peer\nRetry 1/3 in 30s';
const paste = (extracted_content: unknown, file_name: unknown = 'paste.txt') => ({ file_name, file_size: 98, file_type: 'txt', extracted_content });

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-claude-export-paste-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function messages(chat_messages: unknown[]): Promise<Array<{ role: string; text: string }>> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify([{ uuid: 'c0a8e1f2-0000-4000-8000-0000000000d1', name: 'Worker failures', created_at: '2026-11-21T09:00:00.000Z', chat_messages }]));
  const sessions: ParsedSession[] = [];
  const gen = claudeExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return sessions.flatMap(s => s.messages.map(({ role, text }) => ({ role, text })));
}

const human = (uuid: string, at: string, text: string, extra: Record<string, unknown> = {}) =>
  ({ uuid, sender: 'human', created_at: at, text, content: [{ type: 'text', text }], attachments: [], files: [], ...extra });
const assistant = (uuid: string, at: string, text: string) =>
  ({ uuid, sender: 'assistant', created_at: at, text, content: [{ type: 'text', text }], attachments: [], files: [] });

describe('Claude.ai export: text the person pasted', () => {
  test('a message that was only a paste is kept, as a paste block', async () => {
    const result = await messages([
      human('h1', '2026-11-21T09:00:00.000Z', 'Our nightly jobs keep failing. Here is the log.'),
      assistant('a1', '2026-11-21T09:00:10.000Z', 'Please paste it.'),
      human('h2', '2026-11-21T09:01:00.000Z', '', { attachments: [paste(LOG)], files: [{ file_uuid: 'f1', file_name: 'paste.txt' }] }),
      assistant('a2', '2026-11-21T09:01:20.000Z', 'The worker loses its database connection; raise the pool timeout.'),
    ]);
    expect(result.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(result[2]!.text).toBe(`<pasted_content id="paste.txt">\n${LOG}\n</pasted_content id="paste.txt">`);
    expect(isPasteOnly(result[2]!.text)).toBe(true);
  });

  test('a paste follows the typed text, and the paste detector separates the two', async () => {
    const result = await messages([
      human('h1', '2026-11-21T09:00:00.000Z', 'Why does this fail?', { attachments: [paste(LOG), paste('pool_timeout = 5', 'worker config.ini')], files: [{ file_uuid: 'f1', file_name: 'paste.txt' }] }),
      assistant('a1', '2026-11-21T09:00:20.000Z', 'The pool timeout is too short.'),
    ]);
    expect(result[0]!.text.startsWith('Why does this fail?\n\n<pasted_content id="paste.txt">')).toBe(true);
    const split = splitPastedContent(result[0]!.text);
    expect(split.text.trim()).toBe('Why does this fail?');
    expect(split.blocks.map(b => b.trim())).toEqual([LOG, 'pool_timeout = 5']);
    expect(result[0]!.text).toContain('<pasted_content id="worker config.ini">');
  });

  test('a file the export holds no text for, a null list or null content adds nothing', async () => {
    const result = await messages([
      human('h1', '2026-11-21T09:00:00.000Z', 'What is in this screenshot?', { attachments: [{ file_name: 'screen.png', file_size: 1200, file_type: 'image/png' }], files: [{ file_uuid: 'f2', file_name: 'screen.png' }] }),
      human('h2', '2026-11-21T09:00:05.000Z', 'And this one?', { attachments: null }),
      human('h3', '2026-11-21T09:00:06.000Z', 'Or this?', { attachments: [paste(null), null, 'paste.txt', paste('   ')] }),
      { uuid: 'h4', sender: 'human', created_at: '2026-11-21T09:00:07.000Z', text: '', content: [], attachments: [{ file_name: 'report.pdf' }], files: [{ file_uuid: 'f3', file_name: 'report.pdf' }] },
      assistant('a1', '2026-11-21T09:00:30.000Z', 'I cannot see the images in this export.'),
    ]);
    expect(result).toEqual([
      { role: 'user', text: 'What is in this screenshot?' },
      { role: 'user', text: 'And this one?' },
      { role: 'user', text: 'Or this?' },
      { role: 'assistant', text: 'I cannot see the images in this export.' },
    ]);
  });

  test('a file name cannot break the paste tag', async () => {
    const result = await messages([
      human('h1', '2026-11-21T09:00:00.000Z', '', { attachments: [paste(LOG, 'notes "draft" <v2>\n.txt'), paste('second paste', 42)] }),
      assistant('a1', '2026-11-21T09:00:20.000Z', 'Noted.'),
    ]);
    expect(result[0]!.text).toContain('<pasted_content id="notes _draft_ _v2__.txt">');
    expect(result[0]!.text).toContain('<pasted_content id="attachment-2">');
    expect(splitPastedContent(result[0]!.text).blocks.map(b => b.trim())).toEqual([LOG, 'second paste']);
    expect(isPasteOnly(result[0]!.text)).toBe(true);
  });
});
