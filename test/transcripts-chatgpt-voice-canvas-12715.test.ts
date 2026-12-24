/**
 * #12715, #12767: a ChatGPT export keeps what was said in voice mode as an audio_transcription part, and a canvas
 * document as a call to the canmore tool. Both were missing from the imported page, or landed on it as raw JSON.
 *
 * 1. Protects: spoken turns keep their place beside typed ones; a voice-only conversation imports; pointers to sound,
 *    images and video add nothing; a canvas document lands once and readable in both export forms; no canvas call lands
 *    as raw JSON; a reply that follows text from an attached library stays withheld in all of these forms; importing
 *    the export again completes a page an earlier release wrote, in place.
 * 2. Fails when: the reader keeps only string parts, reads a canvas call as text, or adds a turn past the library check.
 * 3. The reader alone, then the import on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../src/core/libraries/session-mark.ts';
import { chatgptExportAdapter } from '../src/core/transcripts/chatgpt-export.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import type { FileDiagnostics, ParsedSession, TranscriptAdapter } from '../src/core/transcripts/types.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const T0 = 1794470400;
const voice = (text: string, direction: 'in' | 'out') => ({ content_type: 'audio_transcription', text, direction });
const sound = { content_type: 'audio_asset_pointer', asset_pointer: 'sediment://file_0000', size_bytes: 1000, format: 'wav' };
const video = { content_type: 'real_time_user_audio_video_asset_pointer', audio_asset_pointer: sound, frames_asset_pointers: [] };
const image = { content_type: 'image_asset_pointer', asset_pointer: 'sediment://file_0001', width: 10, height: 10 };

interface Step { role: string; content: Record<string, unknown>; recipient?: string; name?: string }
const typed = (role: string, text: string): Step => ({ role, content: { content_type: 'text', parts: [text] } });
const spoken = (role: string, ...parts: unknown[]): Step => ({ role, content: { content_type: 'multimodal_text', parts } });
/** A call to the canvas tool: `new` as recent exports hold it, `old` as 2024 exports do. */
const canvas = (form: 'new' | 'old', call: string, payload: unknown): Step => {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  return { role: 'assistant', recipient: `canmore.${call}`, content: form === 'new' ? { content_type: 'code', language: 'json', text } : { content_type: 'text', parts: [text] } };
};
const rewrite = (text: string) => ({ updates: [{ pattern: '.*', multiple: true, replacement: text }] });

function conversation(id: string, title: string, steps: Step[]) {
  const mapping: Record<string, unknown> = { root: { id: 'root', parent: null, children: [], message: null } };
  steps.forEach((s, i) => {
    mapping[`n${i}`] = { id: `n${i}`, parent: i ? `n${i - 1}` : 'root', children: [], message: {
      author: { role: s.role, ...(s.name ? { name: s.name } : {}) }, recipient: s.recipient ?? 'all', create_time: T0 + i * 60, content: s.content } };
  });
  return { conversation_id: id, title, create_time: T0, current_node: `n${steps.length - 1}`, mapping };
}

let dir: string;
let seq = 0;
beforeAll(() => { dir = mkdtempSync(join(tmpdir(), 'gb-chatgpt-voice-')); });
afterAll(() => { rmSync(dir, { recursive: true, force: true }); });

function exportFile(...conversations: unknown[]): string {
  const path = join(dir, `conversations-${++seq}.json`);
  writeFileSync(path, JSON.stringify(conversations));
  return path;
}

async function turns(steps: Step[]): Promise<string[]> {
  const out: string[] = [];
  for await (const s of chatgptExportAdapter.parse(exportFile(conversation('c-1', 'Example', steps)))) out.push(...s.messages.map((m) => `${m.role}: ${m.text}`));
  return out;
}

describe('spoken turns (#12715)', () => {
  test('keep their place beside typed ones, and pointers to media add nothing', async () => {
    expect(await turns([
      typed('user', 'Plan a day in the old town.'),
      typed('assistant', 'Start at the market, then the cathedral.'),
      spoken('user', voice('Switch the cathedral for the museum.', 'in'), video),
      spoken('assistant', sound, voice('Done: market first, then the museum.', 'out')),
      spoken('user', image, 'And this photo?', voice('It shows the gate.', 'in')),
      spoken('user', image, sound, video, voice('   ', 'in'), null),
    ])).toEqual([
      'user: Plan a day in the old town.',
      'assistant: Start at the market, then the cathedral.',
      'user: Switch the cathedral for the museum.',
      'assistant: Done: market first, then the museum.',
      'user: And this photo?',
      'user: It shows the gate.',
    ]);
  });

  test('a conversation held only by voice is read', async () => {
    expect(await turns([spoken('user', voice('Book the museum for ten.', 'in')), spoken('assistant', voice('Booked.', 'out'), sound)]))
      .toEqual(['user: Book the museum for ten.', 'assistant: Booked.']);
  });
});

describe('who said it (#12715)', () => {
  test('words ChatGPT spoke are its own, also in a message filed under the user', async () => {
    expect(await turns([spoken('user', voice('What next?', 'in'), voice('The museum opens at ten.', 'out'), voice('Then lunch.', 'out')), spoken('user', voice('Good.', 'in'))]))
      .toEqual(['user: What next?', 'assistant: The museum opens at ten.\nThen lunch.', 'user: Good.']);
  });

  test('the same words as text and as speech are one turn', async () => {
    expect(await turns([spoken('assistant', 'Hi there!', voice(' Hi there! ', 'out')), spoken('user', voice('Hello.', 'in'), 'Hello.')]))
      .toEqual(['assistant: Hi there!', 'user: Hello.']);
    expect(await turns([spoken('user', 'Hi', voice('Hi', 'in'), voice('Hi', 'out'))])).toEqual(['user: Hi', 'assistant: Hi']);
  });

  test.each(['canmore', 'canmore.create_textdoc'])('what a user wrote to %s stays', async (recipient) => {
    expect(await turns([{ ...typed('user', 'Please keep these instructions.'), recipient }, typed('assistant', 'Kept.')]))
      .toEqual(['user: Please keep these instructions.', 'assistant: Kept.']);
  });
});

describe('canvas documents (#12767)', () => {
  const plan = { name: 'Launch\n plan', type: 'document', content: '# Beta launch\n1. Invite 50 testers' };

  test.each(['new', 'old'] as const)('the document is given once and readable, and so is a rewrite of all of it (%s exports)', async (form) => {
    expect(await turns([
      typed('user', 'Write a launch plan'),
      canvas(form, 'create_textdoc', plan),
      { role: 'tool', name: 'canmore.create_textdoc', content: { content_type: 'text', parts: ['Successfully created text document with textdoc_id: 1'] } },
      typed('assistant', 'I drafted the plan in a canvas.'),
      canvas(form, 'update_textdoc', rewrite('# Beta launch\nInvite 20 testers')),
    ])).toEqual([
      'user: Write a launch plan',
      'assistant: Canvas: Launch plan\n\n# Beta launch\n1. Invite 50 testers',
      'assistant: I drafted the plan in a canvas.',
      'assistant: Canvas: Launch plan (edited)\n\n# Beta launch\nInvite 20 testers',
    ]);
  });

  test.each(['new', 'old'] as const)('code gets a block that its own backticks cannot close (%s exports)', async (form) => {
    const code = '  """\n  ````\n  """\nprint(1)\n';
    expect(await turns([
      canvas(form, 'create_textdoc', { name: 'greet', type: 'code/python', content: code }),
      canvas(form, 'update_textdoc', rewrite('print(2)')),
    ])).toEqual([
      'assistant: Canvas: greet\n\n`````python\n  """\n  ````\n  """\nprint(1)\n`````',
      'assistant: Canvas: greet (edited)\n\n```python\nprint(2)\n```',
    ]);
  });

  test.each(['new', 'old'] as const)('a document that leaves a code block open stands in one, so it cannot take in the rest of the page (%s exports)', async (form) => {
    const cut = 'Run this:\n```sh\nnpm test';
    expect(await turns([canvas(form, 'create_textdoc', { name: 'Steps', type: 'document', content: cut })]))
      .toEqual([`assistant: Canvas: Steps\n\n\`\`\`\`markdown\n${cut}\n\`\`\`\``]);
  });

  test.each(['new', 'old'] as const)('a call that cannot be shown is left out, never as raw JSON (%s exports)', async (form) => {
    expect(await turns([
      typed('user', 'Start'),
      canvas(form, 'update_textdoc', rewrite('A rewrite whose document is not on this path')),
      canvas(form, 'create_textdoc', plan),
      canvas(form, 'update_textdoc', { updates: [{ pattern: 'Invite 50', multiple: false, replacement: 'Invite 20' }] }),
      canvas(form, 'update_textdoc', { updates: [{ pattern: '.*', replacement: 'a' }, { pattern: 'b', replacement: 'c' }] }),
      canvas(form, 'update_textdoc', { updates: [null] }),
      canvas(form, 'update_textdoc', { updates: 'x' }),
      canvas(form, 'comment_textdoc', { comments: [{ pattern: 'x', comment: 'Shorter?' }] }),
      canvas(form, 'create_textdoc', '{"name":"torn","type":"document","content":"cut o'),
      canvas(form, 'create_textdoc', 'null'),
      canvas(form, 'create_textdoc', { name: 'empty', type: 'document', content: ' ' }),
      { role: 'assistant', recipient: 'canmore.create_textdoc', content: { content_type: 'code' } },
      typed('assistant', 'Done.'),
    ])).toEqual([
      'user: Start',
      'assistant: Canvas (edited)\n\nA rewrite whose document is not on this path',
      'assistant: Canvas: Launch plan\n\n# Beta launch\n1. Invite 50 testers',
      'assistant: Done.',
    ]);
  });

  test('words beside a call stay with the document', async () => {
    const step = canvas('new', 'create_textdoc', plan);
    expect(await turns([{ ...step, content: { ...step.content, parts: ['Here is the plan I promised.'] } }]))
      .toEqual(['assistant: Here is the plan I promised.\n\nCanvas: Launch plan\n\n# Beta launch\n1. Invite 50 testers']);
    const json = JSON.stringify(plan);
    expect(await turns([{ ...step, content: { ...step.content, parts: [json.slice(0, 20), ` ${json.slice(20)}`] } }]))
      .toEqual(['assistant: Canvas: Launch plan\n\n# Beta launch\n1. Invite 50 testers']);
  });

  test('a rewrite after a document that cannot be read does not take the name of an earlier one', async () => {
    expect((await turns([canvas('new', 'create_textdoc', plan), canvas('new', 'create_textdoc', '{torn'), canvas('new', 'update_textdoc', rewrite('Second text'))])).at(-1))
      .toBe('assistant: Canvas (edited)\n\nSecond text');
  });

  test('a call to another tool is still not read as text', async () => {
    expect(await turns([typed('user', 'Sum it'), { role: 'assistant', recipient: 'python', content: { content_type: 'code', text: 'print(1+1)' } }])).toEqual(['user: Sum it']);
  });
});

const excerpt = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});

test.each([
  ['parts', { content_type: 'text', parts: [excerpt] }],
  ['text beside empty parts', { content_type: 'code', parts: [], text: excerpt }],
  ['result', { content_type: 'tether_quote', result: excerpt }],
])('spoken words of ChatGPT and a canvas document are withheld after library text in %s', async (_where, content) => {
  const steps = [
    typed('user', 'What did the paper say?'),
    { role: 'tool', name: 'gbrain.query', content },
    spoken('assistant', voice('There were tents.', 'out')),
    canvas('new', 'create_textdoc', { name: 'Tents', type: 'document', content: 'Tents in the park.' }),
    spoken('user', voice('What next?', 'in'), voice('More tents in the park.', 'out')),
  ];
  expect(await turns(steps)).toEqual([
    'user: What did the paper say?', ...Array(2).fill(`assistant: ${LIBRARY_REPLY_WITHHELD}`), 'user: What next?', `assistant: ${LIBRARY_REPLY_WITHHELD}`,
  ]);
  const { conversation_id: _id, ...bare } = conversation('x', 'Synthetic report of tents', steps);
  const sessions: ParsedSession[] = [];
  for await (const s of chatgptExportAdapter.parse(exportFile(bare))) sessions.push(s);
  expect(sessions).toHaveLength(1);
  expect(JSON.stringify(sessions)).not.toMatch(/tents/i);
});

describe('the id made up for a chat without one', () => {
  const idOf = async (title: string, steps: Step[]) => {
    const { conversation_id: _id, ...bare } = conversation('x', title, steps);
    for await (const s of chatgptExportAdapter.parse(exportFile(bare))) return s.meta.sessionId;
  };

  test('tells two voice-only chats in two files apart', async () => {
    expect(await idOf('New chat', [spoken('user', voice('Book a trip.', 'in'))])).not.toBe(await idOf('New chat', [spoken('user', voice('Cancel the trip.', 'in'))]));
  });

  test('does not change with a spoken question an earlier release did not read', async () => {
    const rest = [{ role: 'tool', name: 'gbrain.query', content: { content_type: 'text', parts: [excerpt] } }, typed('assistant', 'There were tents.')];
    expect(await idOf('Report', [spoken('user', voice('What did it say?', 'in')), ...rest])).toBe(await idOf('Report', [spoken('user', sound), ...rest]));
  });
});

test('a spoken reply or a canvas document that follows text from an attached library is withheld', async () => {
  expect(await turns([
    spoken('user', voice('What did the paper say?', 'in')),
    spoken('assistant', voice('Let me look.', 'out')),
    { role: 'tool', name: 'gbrain.query', content: { content_type: 'text', parts: [excerpt] } },
    spoken('assistant', voice('There were tents.', 'out')),
    canvas('new', 'create_textdoc', { name: 'Tents', type: 'document', content: 'Tents in the park.' }),
    canvas('old', 'update_textdoc', rewrite('Tents everywhere.')),
    spoken('user', voice('Thanks.', 'in')),
  ])).toEqual([
    'user: What did the paper say?', 'assistant: Let me look.',
    ...Array(3).fill(`assistant: ${LIBRARY_REPLY_WITHHELD}`), 'user: Thanks.',
  ]);
});

for (const kind of testBackends()) describe(`importing the export (${kind})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); });

  const CALL = JSON.stringify({ name: 'Day plan', type: 'document', content: 'Market, then museum.' });
  const trip = conversation('trip-1', 'Old town', [
    typed('user', 'Plan a day in the old town.'),
    canvas('old', 'create_textdoc', CALL),
    spoken('user', voice('Switch the cathedral for the museum.', 'in'), sound),
    spoken('assistant', voice('Done: the museum it is.', 'out')),
  ]);
  const talk = conversation('talk-1', 'Voice only', [spoken('user', voice('Book the museum for ten.', 'in')), spoken('assistant', voice('Booked.', 'out'))]);
  const run = (path: string, adapters?: TranscriptAdapter[]) =>
    runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', userPatternsPath: '/nonexistent-patterns.txt', ...(adapters ? { adapters } : {}) });
  const pages = () => engine.executeRaw<{ slug: string; body: string }>("SELECT slug, compiled_truth AS body FROM pages WHERE type = 'conversation' AND deleted_at IS NULL ORDER BY slug");

  /** What releases before this one read from the same file: string parts only. */
  const earlierRelease: TranscriptAdapter = {
    ...chatgptExportAdapter,
    async *parse(path: string): AsyncGenerator<ParsedSession, FileDiagnostics> {
      yield {
        meta: { harness: 'chatgpt', sessionId: 'trip-1', title: 'Old town', startedAt: new Date(T0 * 1000).toISOString(), raw: { conversation_id: 'trip-1', title: 'Old town', source_path: path }, ownerBasis: 'export_user' },
        messages: [
          { role: 'user', timestamp: new Date(T0 * 1000).toISOString(), text: 'Plan a day in the old town.' },
          { role: 'assistant', timestamp: new Date((T0 + 60) * 1000).toISOString(), text: CALL },
        ],
      };
      return { bytesRead: 1, skippedLines: 0, truncated: false, sessions: 1 };
    },
  };

  test('the same export again completes the page an earlier release wrote, and a further run changes nothing', async () => {
    const file = exportFile(trip, talk);
    await run(file, [earlierRelease]);
    const [before, ...none] = await pages();
    expect(none).toEqual([]);
    expect(before!.body).toContain('"content":"Market, then museum."');
    expect(before!.body).not.toContain('cathedral');

    const again = await run(file);
    expect(again).toMatchObject({ sessionsErrored: 0, cleanScan: true });
    expect(again.pages).toMatchObject({ imported: 2, errored: 0 });
    const after = await pages();
    expect(after).toHaveLength(2);
    const old = after.find((p) => p.slug === before!.slug)!;
    expect(old.body.split('\n').filter(Boolean)).toEqual([
      expect.stringMatching(/^\*\*User\*\* \(.*\): Plan a day in the old town\.$/),
      expect.stringMatching(/^\*\*Assistant\*\* \(.*\): Canvas: Day plan$/),
      'Market, then museum.',
      expect.stringMatching(/^\*\*User\*\* \(.*\): Switch the cathedral for the museum\.$/),
      expect.stringMatching(/^\*\*Assistant\*\* \(.*\): Done: the museum it is\.$/),
    ]);
    expect(after.find((p) => p.slug !== before!.slug)!.body).toContain('Book the museum for ten.');

    expect((await run(file)).pages).toMatchObject({ imported: 0, skipped: 2 });
    expect(await pages()).toEqual(after);
  });

  /** One chat's page, read by a phrase only that chat has. */
  const bodyWith = async (phrase: string) => (await pages()).filter((p) => p.body.includes(phrase));

  test('importing it again replaces a turn an earlier release read otherwise, and keeps one it cannot show now', async () => {
    const edit = JSON.stringify({ updates: [{ pattern: 'lamps', multiple: false, replacement: 'lanterns' }] });
    const steps = [typed('user', 'Plan the night market.'), spoken('user', 'Mind the rain.', voice('And the wind.', 'in'), 'And the lamps.'), canvas('old', 'update_textdoc', edit), typed('assistant', 'Tarps and lamps then.')];
    const earlier: TranscriptAdapter = {
      ...chatgptExportAdapter,
      async *parse(path: string): AsyncGenerator<ParsedSession, FileDiagnostics> {
        const at = (n: number) => new Date((T0 + n * 60) * 1000).toISOString();
        yield { meta: { harness: 'chatgpt', sessionId: 'market-1', title: 'Night market', startedAt: at(0), raw: { conversation_id: 'market-1', title: 'Night market', source_path: path }, ownerBasis: 'export_user' },
          messages: [{ role: 'user', timestamp: at(0), text: 'Plan the night market.' }, { role: 'user', timestamp: at(1), text: 'Mind the rain.\nAnd the lamps.' }, { role: 'assistant', timestamp: at(2), text: edit }, { role: 'assistant', timestamp: at(3), text: 'Tarps and lamps then.' }] };
        return { bytesRead: 1, skippedLines: 0, truncated: false, sessions: 1 };
      },
    };
    const file = exportFile(conversation('market-1', 'Night market', steps));
    await run(file, [earlier]);
    for (let again = 0; again < 2; again++) {
      await run(file);
      const [page, ...none] = await bodyWith('Plan the night market.');
      expect(none).toEqual([]);
      expect(page!.body.split('\n').filter(Boolean).map((line) => line.replace(/^\*\*(\w+)\*\* \(.*?\): /, '$1: '))).toEqual([
        'User: Plan the night market.', 'User: Mind the rain.', 'User: And the wind.', 'User: And the lamps.', `Assistant: ${edit}`, 'Assistant: Tarps and lamps then.']);
    }
  });

  test('a chat without an id keeps its page when a voice-only chat before it becomes readable', async () => {
    const bare = (steps: Step[]) => { const { conversation_id: _id, ...c } = conversation('x', 'New chat', steps); return c; };
    const voiceOnly = bare([spoken('user', voice('Book a kiln for Friday.', 'in'))]);
    const written = bare([typed('user', 'Cancel the pottery class.')]);
    const file = exportFile(voiceOnly, written);
    const strings: TranscriptAdapter = {
      ...chatgptExportAdapter,
      async *parse(path: string): AsyncGenerator<ParsedSession, FileDiagnostics> {
        const at = new Date(T0 * 1000).toISOString();
        const id = `chatgpt-fallback-New chat-${T0}-${at}-0`;
        yield { meta: { harness: 'chatgpt', sessionId: id, title: 'New chat', startedAt: at, raw: { conversation_id: id, title: 'New chat', source_path: path }, ownerBasis: 'export_user' }, messages: [{ role: 'user', timestamp: at, text: 'Cancel the pottery class.' }] };
        return { bytesRead: 1, skippedLines: 0, truncated: false, sessions: 1 };
      },
    };
    await run(file, [strings]);
    const [before] = await bodyWith('pottery');
    await run(file);
    expect((await bodyWith('pottery')).map((p) => p.slug)).toEqual([before!.slug]);
    const kiln = await bodyWith('kiln');
    expect(kiln).toHaveLength(1);
    expect(kiln[0]!.slug).not.toBe(before!.slug);
  });
});
