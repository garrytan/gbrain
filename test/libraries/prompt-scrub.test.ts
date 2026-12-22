import { describe, expect, test } from 'bun:test';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_TEXT_REMOVED, librarySlugsInMessages, removeRevokedLibraryText, type ScrubMessage } from '../../src/core/libraries/prompt-scrub.ts';

const excerpt = (slug: string) => fenceLibraryExcerpt({
  librarySlug: slug,
  citationId: `cit:v1:${slug}:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef`,
  text: 'Synthetic report of tents in the park.',
});
const T0 = Date.UTC(2026, 0, 2, 3, 4);
const at = (i: number) => T0 + i * 1000;

const openclaw = (): ScrubMessage[] => [
  { role: 'user', content: 'Where do I sit?', timestamp: at(0) },
  { role: 'assistant', content: [{ type: 'text', text: 'Window seat.' }], timestamp: at(1) },
  { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: { query: 'camps' } }], timestamp: at(2) },
  { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__query', content: [{ type: 'text', text: excerpt('sf-call-1906') }], details: { raw: excerpt('sf-call-1906') }, timestamp: at(3) },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'tents', signature: 'sig' }, { type: 'text', text: 'People slept in tents.' }, { type: 'toolCall', id: 'c2', name: 'write', arguments: { text: 'People slept in tents.' } }], timestamp: at(4) },
  { role: 'toolResult', toolCallId: 'c2', toolName: 'write', content: [{ type: 'text', text: 'saved 12 bytes' }], timestamp: at(5) },
  { role: 'user', content: 'What did it say?', timestamp: at(6) },
  { role: 'assistant', content: [{ type: 'text', text: 'I can no longer open that library.' }], timestamp: at(8) },
  { role: 'user', content: 'All right, thanks.', timestamp: at(9) },
  { role: 'assistant', content: [{ type: 'text', text: 'Happy to help.' }], timestamp: at(10) },
];

describe('removeRevokedLibraryText', () => {
  test('removes excerpts and the replies written before access was lost, and keeps everything else', () => {
    const msgs = openclaw();
    const from = librarySlugsInMessages(msgs).get('sf-call-1906')!;
    expect(from).toBe(3);
    const out = removeRevokedLibraryText(msgs, { slug: 'sf-call-1906', from, lostAt: at(7) });
    const json = JSON.stringify(out);
    expect(json).not.toContain('tents');
    expect(json).not.toContain('signature');
    expect(json).toContain(LIBRARY_TEXT_REMOVED);
    expect(out[0]).toEqual(msgs[0]!);
    expect(out[1]).toEqual(msgs[1]!);
    expect(out[5]).toEqual(msgs[5]!);
    expect(out[6]).toEqual(msgs[6]!);
    expect(out.slice(8)).toEqual(msgs.slice(8));
  });

  test('removes a reply that finished after the loss but may answer an earlier prompt', () => {
    const msgs: ScrubMessage[] = [...openclaw().slice(0, 4), { role: 'assistant', content: 'People slept in tents.', timestamp: at(9) }];
    expect(JSON.stringify(removeRevokedLibraryText(msgs, { slug: 'sf-call-1906', from: 3, lostAt: at(7) }))).not.toContain('tents');
  });

  test('keeps each tool call paired with its result', () => {
    const out = removeRevokedLibraryText(openclaw(), { slug: 'sf-call-1906', from: 3, lostAt: at(7) });
    expect(out[4]!.content).toContainEqual({ type: 'toolCall', id: 'c2', name: 'write', arguments: {} });
    expect(out[3]).toMatchObject({ role: 'toolResult', toolCallId: 'c1' });
  });

  test('covers Anthropic tool results held in user messages without touching the text beside them', () => {
    const msgs: ScrubMessage[] = [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'mcp__gbrain__query', input: { query: 'camps' } }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: excerpt('sf-call-1906') }, { type: 'text', text: 'My own words.' }] },
      { role: 'assistant', content: 'People slept in tents.' },
    ];
    const out = removeRevokedLibraryText(msgs, { slug: 'sf-call-1906', from: librarySlugsInMessages(msgs).get('sf-call-1906')!, lostAt: at(0) });
    expect(JSON.stringify(out)).not.toContain('tents');
    expect(out[1]!.content).toEqual([{ type: 'tool_result', tool_use_id: 't1', content: LIBRARY_TEXT_REMOVED }, { type: 'text', text: 'My own words.' }]);
  });

  test('removes a compaction summary even when it was written after access was lost', () => {
    const out = removeRevokedLibraryText([{ role: 'compactionSummary', summary: 'They slept in tents.', content: undefined, timestamp: at(9) }, { role: 'user', content: 'Go on.', timestamp: at(10) }], { slug: 'sf-call-1906', from: 0, lostAt: at(7) });
    expect(JSON.stringify(out)).not.toContain('tents');
    expect(out[1]!.content).toBe('Go on.');
  });

  test('finds nothing in a conversation without a library excerpt', () => {
    expect(librarySlugsInMessages([{ role: 'user', content: 'hi' }, { role: 'toolResult', toolName: 'read', content: excerpt('sf-call-1906') }]).size).toBe(0);
  });
});
