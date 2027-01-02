/**
 * #13604: `- **Lunch with Alice** (12:30)`, an item of an itinerary, an agenda or a list of chapters, looks like the
 * header of a chat export in the block layout (`- **Name** (Mon 11:18)`, the text indented below). One such line made the
 * parser read the whole chat as that layout: the messages above it were dropped, the ones below became one message by
 * "Lunch with Alice", and the page was recorded as having nothing to extract. Protects: a page that already is a chat
 * keeps its messages, speakers and times, in the whole-page parser, in the detector and stream of very large pages, for
 * its facts and for the last day the chronicle accepts; and a real block export is still read.
 * PGLite, and Postgres with DATABASE_URL; the extractor is a stub.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { lastMessageAt } from '../src/core/chronicle/extract-events.ts';
import { createPatternDetector, parseConversation } from '../src/core/conversation-parser/parse.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { redactSession, renderSessionParts } from '../src/core/transcripts/render.ts';
import type { TranscriptMessage } from '../src/core/transcripts/types.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { testBackends } from './helpers/test-backends.ts';

const DECISION = 'We moved the launch to 12 January. Plan my Thursday around that.';
const BUDGET = 'Yes, book it. The launch budget is 40,000 dollars.';

/** The page text gbrain writes for a chat whose assistant answers with these list items. */
function chatPage(items: string[], lastDay = '2026-03-05'): string {
  const at = (minute: number) => `${minute < 2 ? '2026-03-05' : lastDay}T09:0${minute}:00.000Z`;
  const messages: TranscriptMessage[] = [
    { role: 'user', timestamp: at(0), text: DECISION },
    { role: 'assistant', timestamp: at(1), text: `Here is your Thursday:\n\n${items.join('\n')}\n\nShall I book the table?` },
    { role: 'user', timestamp: at(2), text: BUDGET },
    { role: 'assistant', timestamp: at(3), text: 'Booked.' },
  ];
  return renderSessionParts(redactSession({ meta: { harness: 'chatgpt', sessionId: 'synthetic-chat-0001', title: 'Thursday' }, messages }, { patterns: [] }), { sourcePath: 'conversations.json' }).parts[0]!.body;
}

const speakers = (body: string) => parseConversation(body, { fallbackDate: '2026-03-05' }).messages.map(m => m.speaker);

function detected(body: string): string | null {
  const detector = createPatternDetector();
  for (let i = 0; i < body.length; i += 50) detector.push(body.slice(i, i + 50));
  return detector.finish();
}

describe('a list item with a time in a chat is not a message header', () => {
  test('an imported chat keeps its messages, speakers and times', () => {
    const body = chatPage(['- **Standup** (9:30)', '- **Lunch with Alice** (12:30)', '- **Dinner** (7:30 PM)']);
    const { messages, matched_pattern_id } = parseConversation(body, { fallbackDate: '2026-03-05' });
    expect(messages.map(m => m.speaker)).toEqual(['User', 'Assistant', 'User', 'Assistant']);
    expect(messages[0]!.text).toBe(DECISION);
    expect(messages[1]!.text).toContain('- **Lunch with Alice** (12:30)');
    expect(messages[2]!.timestamp).toContain('2026-03-05T09:02');
    expect(detected(body)).toBe(matched_pattern_id!);
  });

  test('a chat without times on its messages keeps them too', () => {
    const body = '**Alice Example:** When do we meet?\n**Bob Example:** This is the plan:\n- **Lunch** (12:30)\n**Alice Example:** Fine, see you there.';
    expect(speakers(body)).toEqual(['Alice Example', 'Bob Example', 'Alice Example']);
    expect(detected(body)).toBe('bold-name-no-time');
  });

  test('a chat with roles and no times keeps its messages when a text stands under every timed item', () => {
    const items = ['Breakfast', 'Standup', 'Lunch with Alice', 'Dinner'].map((what, i) => `- **${what}** (${8 + i}:00)\n  Some words about it.`).join('\n');
    for (const [me, it] of [['**You:** ', '**ChatGPT:** '], ['User: ', 'Assistant: '], ['## User\n\n', '## Assistant\n\n']]) {
      const body = `${me}${DECISION}\n${it}Here it is.\n${items}\n${me}${BUDGET}\n${it}Booked.`;
      const { messages, matched_pattern_id } = parseConversation(body, { fallbackDate: '2026-03-05' });
      expect(messages).toHaveLength(4);
      expect(messages.map(m => m.text).join(' ')).toContain('40,000');
      expect(speakers(body)).not.toContain('Breakfast');
      expect(detected(body)).toBe(matched_pattern_id!);
    }
    const block = '- **Alice Example** (Mon 11:18)\n  Hello.\n\n- **Bob Example** (Mon 11:20)\n  Thanks.';
    expect(speakers(`System: export of 12 October\n\n${block}`)).toEqual(['Alice Example', 'Bob Example']);
  });

  test('a meeting whose summary lists its chapters keeps the transcript', () => {
    expect(speakers('# Pricing review\n\n## Summary\n\nChapters:\n- **Pricing** (02:10)\n\n## Transcript\n\n**Alice Example** (00:00): Shall we start with the pricing?\n**Bob Example** (02:10): Yes, we keep the monthly plan.'))
      .toEqual(['Alice Example', 'Bob Example']);
  });

  test('the last message of a chat that ran for days sets the last day the chronicle accepts', () => {
    expect(lastMessageAt(chatPage(['- **Standup** (9:30)', '- **Lunch with Alice** (12:30)'], '2026-03-09'), '2026-03-05')?.toISOString().slice(0, 10)).toBe('2026-03-09');
  });

  test('control: a block export is still read, with a label above each day and a quoted chat line in it', () => {
    const block = '# DM with Alice\n**Channel:** general\n\n- **Alice Example** (Mon 11:18)\n  Bob wrote:\n  **Bob Example** (11:02): we ship on Friday\n\n  **Update:** agreed.\n\n**Channel:** general\n\n- **Bob Example** (Mon 11:20)\n  Thanks.';
    expect(speakers(block)).toEqual(['Alice Example', 'Bob Example']);
    expect(detected(block)).toBe('bold-paren-time');
  });

  test('control: a block export is still read when a text or a label in it looks like a message of another layout', () => {
    for (const stray of ['System: the build failed', '<https://acme-example.com/status> is up again', '## User', '**Bob Example** (11:02): we ship on Friday']) {
      const block = `# DM with Alice\n\n- **Alice Example** (Mon 11:18)\n  Look at this:\n${stray}\n\n- **Bob Example** (Mon 11:20)\n  Thanks.`;
      expect([stray, speakers(block), detected(block)]).toEqual([stray, ['Alice Example', 'Bob Example'], 'bold-paren-time']);
    }
    const bullets = ['Alice', 'Bob', 'Alice'].map((name, i) => `**Channel:** #c${i}\n\n- **${name} Example** (Mon 09:0${i})\n  - Shipped the parser.\n  - Next: the docs.`).join('\n\n') + '\nSystem: the export ended';
    expect([speakers(bullets), detected(bullets)]).toEqual([['Alice Example', 'Bob Example', 'Alice Example'], 'bold-paren-time']);
    const channels = ['eng', 'ops', 'sales'].map(name => `**Channel:** #${name}\n**Topic:** ${name} talk\n\n- **Alice Example** (Mon 11:18)\n  Hello ${name}.`).join('\n\n');
    expect([speakers(channels), detected(channels)]).toEqual([['Alice Example', 'Alice Example', 'Alice Example'], 'bold-paren-time']);
  });

  test('a chat of two turns without times keeps them beside a whole day of list items', () => {
    const day = ['Breakfast', 'Standup', 'Lunch', 'Dinner'].map((name, i) => `- **${name}** (${8 + i * 3}:00)`).join('\n');
    const body = `User: Plan my day.\nAssistant: Here it is.\n${day}\nUser: Thanks, that works.`;
    expect(speakers(body)).toEqual(['User', 'Assistant', 'User']);
    expect(detected(body)).toBe(parseConversation(body, { fallbackDate: '2026-03-05' }).matched_pattern_id!);
  });
});

for (const kind of testBackends()) describe(`${kind}: facts of a chat with one timed list item`, () => {
  let handle: Awaited<ReturnType<typeof isolatedSharedSkillsEngine>> | undefined;
  afterAll(async () => { await handle?.close(); });

  test('the extractor reads what the person said, and the page is not set aside', async () => {
    handle = await isolatedSharedSkillsEngine(kind === 'postgres' ? process.env.DATABASE_URL : undefined);
    const engine: BrainEngine = handle.engine;
    await engine.setConfig('facts.extraction_enabled', 'true');
    await engine.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    await engine.putPage('conversations/thursday', { type: 'conversation', title: 'Thursday', compiled_truth: chatPage(['- **Lunch with Alice** (12:30)']), timeline: '', frontmatter: { date: '2026-03-05' } });
    let read = '';
    const result = await runExtractConversationFactsCore(engine, {
      sourceId: 'default', types: ['conversation'], sleepMs: 0,
      extractor: async input => { read += input.turnText; return [{ fact: 'The launch is on 12 January', kind: 'fact', entity_slug: null, source: 'test', source_session: null, confidence: 1, notability: 'medium' }]; },
    });
    expect(result.pages_marked_non_extractable).toBe(0);
    expect(read).toContain('We moved the launch to 12 January');
    expect(read).toContain('The launch budget is 40,000 dollars');
    expect(result.facts_inserted).toBeGreaterThan(0);
  }, 180_000);
});
