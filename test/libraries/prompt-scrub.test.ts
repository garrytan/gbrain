import { describe, expect, test } from 'bun:test';
import { fenceLibraryExcerpt } from '../../src/core/libraries/envelope.ts';
import { LIBRARY_TEXT_REMOVED, librarySlugsInMessages, libraryUseInMessages, removeRevokedLibraryText, type ScrubMessage } from '../../src/core/libraries/prompt-scrub.ts';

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

  test('removes the reasoning a harness keeps outside the message content', () => {
    const reply = {
      role: 'assistant', content: 'People slept in tents.', reasoning_content: 'The archive says tents.', reasoning: 'tents', thinking: 'tents', details: { draft: 'tents' }, model: 'example-model', timestamp: at(4),
      tool_calls: [{ id: 'c2', type: 'function', partialJson: 'tents', function: { name: 'write', arguments: '{"text":"tents"}', parsed: { text: 'tents' } } }],
    };
    const out = removeRevokedLibraryText([...openclaw().slice(0, 4), reply], { slug: 'sf-call-1906', from: 3, lostAt: at(7) });
    expect(out[4] as unknown).toEqual({ role: 'assistant', content: LIBRARY_TEXT_REMOVED, model: 'example-model', timestamp: at(4), tool_calls: [{ id: 'c2', type: 'function', function: { name: 'write', arguments: '{}' } }] });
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

  const cut = (msgs: ScrubMessage[], from = librarySlugsInMessages(msgs).get('sf-call-1906') ?? Number.POSITIVE_INFINITY) =>
    removeRevokedLibraryText(msgs, { slug: 'sf-call-1906', from, lostAt: at(50) });
  const cit = 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef';

  test('takes the library and its citation ids out of the calls that opened it, in every call format, and keeps the question', () => {
    const args = { query: 'camps', libraries: ['sf-call-1906', 'other-paper'], citation_id: cit };
    const json = JSON.stringify(args);
    const msgs: ScrubMessage[] = [
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: args }] },
      { role: 'assistant', content: [{ type: 'tool_use', id: 'c2', name: 'mcp__gbrain__library_cite', input: args }] },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c3', type: 'function', function: { name: 'gbrain__query', arguments: json } }] },
      { role: 'assistant', content: '', toolCalls: [{ id: 'c4', name: 'gbrain__query', args }] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__query', content: [{ type: 'text', text: excerpt('sf-call-1906') }] },
    ];
    const out = cut(msgs);
    expect(JSON.stringify(out)).not.toMatch(/sf-call-1906|sn00000001/);
    expect(out[0]!.content).toEqual([{ type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: { query: 'camps', libraries: ['[omitted]', 'other-paper'], citation_id: '[omitted]' } }]);
    expect(JSON.parse(((out[2]!.tool_calls as Array<{ function: { arguments: string } }>)[0]!).function.arguments)).toMatchObject({ query: 'camps', libraries: ['[omitted]', 'other-paper'] });
  });

  test('keeps only what pairs a removed result with its call, whatever field held the text', () => {
    const extra = { details: excerpt('sf-call-1906'), result: 'tents', output: 'tents', text: 'tents', excerpt: 'tents' };
    const out = cut([
      { role: 'tool', tool_call_id: 'c1', name: 'gbrain__query', content: excerpt('sf-call-1906'), ...extra },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: excerpt('sf-call-1906'), ...extra }, { type: 'text', text: 'My own words.' }] },
    ], 0);
    expect(out).toEqual([
      { role: 'tool', tool_call_id: 'c1', name: 'gbrain__query', content: LIBRARY_TEXT_REMOVED },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c2', content: LIBRARY_TEXT_REMOVED }, { type: 'text', text: 'My own words.' }] },
    ]);
  });

  test('removes coverage notices and library lists without an excerpt, and leaves the replies around them', () => {
    const notice = '[gbrain reference_library_evidence]\n[coverage library=sf-call-1906 state=missing_issue] No scan for 1906-04-20.';
    const list = JSON.stringify({ libraries: [{ library_slug: 'sf-call-1906', title: 'Synthetic Call' }] });
    const msgs: ScrubMessage[] = [
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__query', content: [{ type: 'text', text: '{"results":[]}' }, { type: 'text', text: notice }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'gbrain__library_list', content: [{ type: 'text', text: list }] },
      { role: 'assistant', content: 'Your seat is by the window.' },
    ];
    expect(libraryUseInMessages(msgs)).toEqual({ excerpts: new Map(), reported: new Map([['sf-call-1906', 0]]), named: ['sf-call-1906'], connected: new Map() });
    const out = cut(msgs);
    expect(JSON.stringify(out)).not.toMatch(/sf-call-1906|1906-04-20|Synthetic Call/);
    expect(out[2]).toEqual(msgs[2]!);
  });

  test('removes a copy of an excerpt from any other result, in both result formats, and keeps unrelated ones', () => {
    const passage = 'The relief camp in the synthetic park held nine hundred tents by Thursday evening';
    const quote = fenceLibraryExcerpt({ librarySlug: 'sf-call-1906', citationId: cit, text: `${passage}.\nBread was "free".` });
    const msgs: ScrubMessage[] = [
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__recall', content: [{ type: 'text', text: JSON.stringify({ facts: [], library_evidence: { items: [{ library_slug: 'sf-call-1906', quote }] } }) }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'read', content: [{ type: 'text', text: `notes.md\n> ${passage.toUpperCase()}!` }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c3', content: `copied: ${passage}` }] },
      { role: 'toolResult', toolCallId: 'c4', toolName: 'read', content: [{ type: 'text', text: 'The relief camp has its own page in the user guide.' }] },
    ];
    const out = cut(msgs);
    expect(JSON.stringify(out).toLowerCase()).not.toContain('nine hundred');
    expect(out[3]).toEqual(msgs[3]!);
  });

  test('a personal page that quotes these formats names no library', () => {
    const page = 'Notes: libraries: ["react"], "library_slug": "react", Library "react" (v19)';
    expect(libraryUseInMessages([
      { role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: { query: 'react library' } }] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'gbrain__query', content: [{ type: 'text', text: JSON.stringify({ results: [{ chunk_text: page }] }) }] },
    ]).named).toEqual([]);
  });

  test('a brain without libraries names none, whatever a question or a table looks like', () => {
    const rows = 'alice\teng\t2026-01-01\tactive\tFrontend lead';
    expect(libraryUseInMessages([
      { role: 'assistant', content: [
        { type: 'toolCall', id: 'c1', name: 'gbrain__query', arguments: { query: 'our config has libraries: ["react", "vue"]' } },
        { type: 'toolCall', id: 'c2', name: 'bash', arguments: { command: 'gbrain search "libraries: [react]"' } },
      ] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'bash', content: [{ type: 'text', text: rows }] },
      { role: 'toolResult', toolCallId: 'trimmed', toolName: 'bash', content: [{ type: 'text', text: rows }] },
    ])).toEqual({ excerpts: new Map(), reported: new Map(), named: [], connected: new Map() });
  });

  test('takes a name out of a gbrain command however the command names it', () => {
    for (const command of [
      'gbrain library status sf-call-1906 --json', 'gbrain library cache evict --json "sf-call-1906"', "gbrain query 'camps' --libraries 'other-paper, sf-call-1906'",
      `gbrain call query '{"query":"camps","libraries":["other-paper","sf-call-1906"]}'`, 'gbrain query camps --libraries=sf-call-1906 && ls',
    ]) {
      const out = cut([{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command } }] }, { role: 'user', content: 'ok' }], Number.POSITIVE_INFINITY);
      expect(JSON.stringify(out)).not.toContain('sf-call-1906');
      expect(JSON.stringify(out)).toContain('gbrain');
    }
    const other = [{ role: 'assistant', content: [{ type: 'toolCall', id: 'c1', name: 'bash', arguments: { command: 'cat notes/sf-call-1906.md' } }] }];
    expect(cut(other, Number.POSITIVE_INFINITY)).toEqual(other);
  });
});
