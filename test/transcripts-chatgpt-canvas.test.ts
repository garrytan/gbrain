/**
 * ChatGPT canvas: the assistant writes a document by addressing the canmore tool. `canmore.create_textdoc` carries
 * `{name, type, content}` as JSON, in `content.parts` in 2024 exports (content_type text) and in `content.text` later
 * (content_type code); a whole-document rewrite is `canmore.update_textdoc` with a single `.*` update. The adapter read
 * string parts only, so a later export lost every document the person read in the conversation, and a 2024 export
 * imported the tool call's raw JSON as the assistant's words. Pinned here: a created document is an assistant turn
 * (`Canvas: <name>`, fenced for `code/<language>`), a whole rewrite too, labelled as an edit of that document; partial
 * edits, comments, tool replies and an unreadable payload add nothing; other turns are unchanged. Parser only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chatgptExportAdapter } from '../src/core/transcripts/chatgpt-export.ts';
import type { ParsedSession } from '../src/core/transcripts/types.ts';

let dir: string;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gbrain-chatgpt-canvas-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

type Content = Record<string, unknown>;
const text = (s: string): Content => ({ content_type: 'text', parts: [s] });
const codeCall = (payload: unknown): Content => ({ content_type: 'code', language: 'json', text: JSON.stringify(payload) });
const textCall = (payload: unknown): Content => ({ content_type: 'text', parts: [JSON.stringify(payload)] });

/** One conversation whose nodes follow each other in this order; current_node is the last. */
function conversation(id: string, turns: Array<{ role: string; content: Content; recipient?: string; name?: string }>): unknown {
  const mapping: Record<string, unknown> = { root: { id: 'root', parent: null, children: ['n1'], message: null } };
  turns.forEach((t, i) => {
    mapping[`n${i + 1}`] = {
      id: `n${i + 1}`, parent: i === 0 ? 'root' : `n${i}`, children: i === turns.length - 1 ? [] : [`n${i + 2}`],
      message: { id: `m${i + 1}`, author: { role: t.role, ...(t.name ? { name: t.name } : {}) }, create_time: 1763712000 + i * 10, content: t.content, recipient: t.recipient ?? 'all' },
    };
  });
  return { id, conversation_id: id, title: 'Beta launch', create_time: 1763712000, current_node: `n${turns.length}`, mapping };
}

async function turns(conversations: unknown[]): Promise<Array<{ session: string; role: string; text: string }>> {
  const file = join(dir, `conversations-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(file, JSON.stringify(conversations));
  const sessions: ParsedSession[] = [];
  const gen = chatgptExportAdapter.parse(file);
  let step = await gen.next();
  while (!step.done) { sessions.push(step.value); step = await gen.next(); }
  return sessions.flatMap(s => s.messages.map(m => ({ session: s.meta.sessionId, role: m.role, text: m.text })));
}

const PLAN = '# Beta launch\n1. Invite 50 testers\n2. Ship weekly';
const SHORT = '# Beta launch\nInvite 50 testers, ship weekly.';

describe('ChatGPT canvas documents', () => {
  test('a created document and a whole rewrite are assistant turns; partial edits, comments and tool replies add nothing', async () => {
    const result = await turns([conversation('c1', [
      { role: 'user', content: text('Write a launch plan for the beta') },
      { role: 'assistant', recipient: 'canmore.create_textdoc', content: codeCall({ name: 'Beta launch plan', type: 'document', content: PLAN }) },
      { role: 'tool', name: 'canmore.create_textdoc', content: text("Successfully created text document 'Beta Launch Plan'") },
      { role: 'assistant', content: text('I drafted the plan in a canvas.') },
      { role: 'user', content: text('Make it shorter') },
      { role: 'assistant', recipient: 'canmore.update_textdoc', content: codeCall({ updates: [{ pattern: '.*', multiple: true, replacement: SHORT }] }) },
      { role: 'tool', name: 'canmore.update_textdoc', content: text("Successfully updated text document 'Beta Launch Plan'") },
      { role: 'assistant', content: text('Shortened.') },
      { role: 'user', content: text('Say release instead of ship') },
      { role: 'assistant', recipient: 'canmore.update_textdoc', content: codeCall({ updates: [{ pattern: 'ship', multiple: false, replacement: 'release' }] }) },
      { role: 'assistant', recipient: 'canmore.comment_textdoc', content: codeCall({ comments: [{ pattern: 'Invite', comment: 'Name the testers' }] }) },
      { role: 'assistant', content: text('Done.') },
    ])]);
    expect(result.map(({ role, text }) => `${role}: ${text}`)).toEqual([
      'user: Write a launch plan for the beta',
      `assistant: Canvas: Beta launch plan\n\n${PLAN}`,
      'assistant: I drafted the plan in a canvas.',
      'user: Make it shorter',
      `assistant: Canvas: Beta launch plan (edited)\n\n${SHORT}`,
      'assistant: Shortened.',
      'user: Say release instead of ship',
      'assistant: Done.',
    ]);
  });

  test('a 2024 export (JSON in parts) imports the document, not the raw call; a code canvas is fenced in its language', async () => {
    const script = 'def greet(name):\n    return f"hello {name}"\n# ```not a fence```';
    const result = await turns([conversation('c2', [
      { role: 'user', content: text('Write a greeting function') },
      { role: 'assistant', recipient: 'canmore.create_textdoc', content: textCall({ name: 'greet', type: 'code/python', content: script }) },
      { role: 'assistant', content: text('Here it is.') },
    ])]);
    expect(result.map(r => r.text)).toEqual(['Write a greeting function', `Canvas: greet\n\n\`\`\`\`python\n${script}\n\`\`\`\``, 'Here it is.']);
    expect(result.some(r => r.text.includes('"content"'))).toBe(false);
  });

  test('an unreadable or empty canvas payload adds nothing and does not stop the conversation', async () => {
    const result = await turns([conversation('c3', [
      { role: 'user', content: text('Draft a note') },
      { role: 'assistant', recipient: 'canmore.create_textdoc', content: { content_type: 'code', text: '{"name": "note", "content": ' } },
      { role: 'assistant', recipient: 'canmore.create_textdoc', content: codeCall({ name: 'empty', type: 'document', content: '   ' }) },
      { role: 'assistant', content: text('I could not open the canvas.') },
    ])]);
    expect(result.map(r => r.text)).toEqual(['Draft a note', 'I could not open the canvas.']);
  });
});
