/**
 * In a Claude.ai account export, an artifact Claude wrote (a document, code, a diagram) is only a content block,
 * `{type: 'tool_use', name: 'artifacts', input: {id, title, type, language?, command, content}}`; the message's `text`
 * shows it as a placeholder or not at all, and the adapter read `text` only, so the artifact was missing from the page
 * and a message that was only an artifact was skipped. Pinned here: an artifact carrying its whole content follows the
 * message text, headed `Artifact: <title>`, a markdown document as written and anything else fenced in its language;
 * an `update` (old_str/new_str), other tool blocks and the person's messages add nothing. Parser only; synthetic exports.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-claude-export-artifacts-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

async function messages(chat_messages: unknown[]): Promise<string[]> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify([{ uuid: 'c0a8e1f2-0000-4000-8000-0000000000e1', name: 'Kyoto trip', created_at: '2026-11-22T09:00:00.000Z', chat_messages }]));
  const sessions: ParsedSession[] = [];
  const gen = claudeExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return sessions.flatMap(s => s.messages.map(m => `${m.role}: ${m.text}`));
}

const artifact = (input: Record<string, unknown>) => ({ type: 'tool_use', id: `toolu_${String(input.id)}`, name: 'artifacts', input });
const human = (uuid: string, at: string, text: string) =>
  ({ uuid, sender: 'human', created_at: at, text, content: [{ type: 'text', text }], attachments: [], files: [] });
const assistant = (uuid: string, at: string, text: string, blocks: unknown[]) =>
  ({ uuid, sender: 'assistant', created_at: at, text, content: [...(text ? [{ type: 'text', text }] : []), ...blocks], attachments: [], files: [] });

const TABLE = '| Day | Where |\n|---|---|\n| 1 | Kyoto |\n| 2 | Nara |';

describe('Claude.ai export: artifacts', () => {
  test('an artifact follows the message text; a markdown document as written, code fenced in its language', async () => {
    const code = 'def budget(days):\n    return days * 120';
    const result = await messages([
      human('h1', '2026-11-22T09:00:00.000Z', 'Plan two days in Kyoto and a budget helper'),
      assistant('a1', '2026-11-22T09:00:20.000Z', "Here's the itinerary and the helper.", [
        artifact({ id: 'plan', title: 'Itinerary', type: 'text/markdown', command: 'create', content: TABLE }),
        artifact({ id: 'budget', title: 'Budget helper', type: 'application/vnd.ant.code', language: 'python', command: 'create', content: code }),
      ]),
    ]);
    expect(result).toEqual([
      'user: Plan two days in Kyoto and a budget helper',
      `assistant: Here's the itinerary and the helper.\n\nArtifact: Itinerary\n\n${TABLE}\n\nArtifact: Budget helper\n\n\`\`\`python\n${code}\n\`\`\``,
    ]);
  });

  test('a message that was only an artifact is kept; other artifact types are fenced by type', async () => {
    const result = await messages([
      human('h1', '2026-11-22T09:00:00.000Z', 'Draw the route'),
      assistant('a1', '2026-11-22T09:00:20.000Z', '', [artifact({ id: 'route', title: 'Route', type: 'application/vnd.ant.mermaid', command: 'create', content: 'graph LR; Kyoto-->Nara' })]),
    ]);
    expect(result).toEqual(['user: Draw the route', 'assistant: Artifact: Route\n\n```mermaid\ngraph LR; Kyoto-->Nara\n```']);
  });

  test('an update, other tool blocks, thinking and the person\'s blocks add nothing', async () => {
    const result = await messages([
      { ...human('h1', '2026-11-22T09:00:00.000Z', 'Swap the days'), content: [{ type: 'text', text: 'Swap the days' }, artifact({ id: 'x', title: 'Not mine', type: 'text/markdown', command: 'create', content: 'pasted by the person' })] },
      assistant('a1', '2026-11-22T09:00:20.000Z', 'Swapped.', [
        { type: 'thinking', thinking: 'Swap rows 1 and 2.' },
        artifact({ id: 'plan', title: 'Itinerary', type: 'text/markdown', command: 'update', old_str: '| 1 | Kyoto |', new_str: '| 1 | Nara |' }),
        { type: 'tool_use', id: 'toolu_s', name: 'web_search', input: { query: 'Nara deer park hours' } },
        { type: 'tool_result', tool_use_id: 'toolu_s', content: [{ type: 'text', text: 'opening hours' }] },
      ]),
    ]);
    expect(result).toEqual(['user: Swap the days', 'assistant: Swapped.']);
  });
});
