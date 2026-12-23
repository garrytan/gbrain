/**
 * An account export in an unusual form gets the same library check as a usual one.
 *
 * 1. Protects: importing a Claude or ChatGPT export saves no reply, title or id that can repeat an attached library,
 *    whatever order or field the tool result has; a conversation whose gbrain read can't be followed from call to
 *    result is left unsaved and named, on a brain with a library or when it shows one itself, and is saved as before
 *    otherwise; the words of a person stay as they are.
 * 2. Fails when: a reader trusts the order of the file, looks for a result in one field only, or puts a withheld title
 *    in the conversation's id.
 * 3. The real import of made-up exports on PGLite, and on Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { LIBRARIES_ATTACHED_KEY } from '../src/core/engine-sql/libraries.ts';
import { fenceLibraryExcerpt } from '../src/core/libraries/envelope.ts';
import { LIBRARY_REPLY_WITHHELD } from '../src/core/libraries/session-mark.ts';
import { runTranscripts } from '../src/commands/transcripts.ts';
import { claudeExportAdapter } from '../src/core/transcripts/claude-export.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { testBackends } from './helpers/test-backends.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withOnWrite } from './helpers/on-write.ts';

const EXCERPT = fenceLibraryExcerpt({
  librarySlug: 'sf-call-1906',
  citationId: 'cit:v1:sf-call-1906:0123456789abcdef:newspaper-ocr:sn00000001%3A1906-04-19%3Ap1#raw_bytes=0-120;slice=0123456789abcdef',
  text: 'Synthetic report of tents in the park.',
});
const NOTICE = '```\nThis block is not supported on your current device yet.\n```';
const ASKED = 'What did the paper say?';
const REPLY = 'People slept in tents.';
const TITLE = 'Tents after the quake';
const LEAK = /tents/i;
const at = (i: number) => new Date(Date.UTC(2026, 10, 20, 10, i)).toISOString();

type Block = Record<string, unknown>;
const said = (text: string): Block => ({ type: 'text', text });
const call = (input: unknown = {}, name = 'query', id: string | null = 't1'): Block => ({ type: 'tool_use', id, name, input });
const result = (text: string, name: string | null = 'query', id: string | null = 't1'): Block => ({ type: 'tool_result', tool_use_id: id, ...(name ? { name } : {}), content: [said(text)] });
const row = (sender: string, minute: number | null, text: string, ...content: Block[]) => ({ uuid: `m-${sender}-${minute}`, sender, ...(minute === null ? {} : { created_at: at(minute) }), text, content });
const question = row('human', 0, ASKED, said(ASKED));
const reply = row('assistant', 3, REPLY, said(REPLY));
const claude = (rows: unknown[], more: Block = { uuid: 'c-1' }) => ({ ...more, name: TITLE, created_at: at(0), chat_messages: rows });

const deep = (args: unknown) => ({ one: { two: { three: { four: { five: { six: args } } } } } });

const START = Date.UTC(2026, 10, 20, 10) / 1000;
interface Step { role: string; content: unknown; recipient?: string; name?: string }
const typed = (role: string, text: string): Step => ({ role, content: { content_type: 'text', parts: [text] } });
function chatgpt(steps: Step[], more: Block = { conversation_id: 'g-1' }) {
  return { ...more, title: TITLE, create_time: START, current_node: `n${steps.length - 1}`, mapping: Object.fromEntries(steps.map((s, i) => [`n${i}`, {
    id: `n${i}`, parent: i ? `n${i - 1}` : null, children: [], message: { author: { role: s.role, ...(s.name ? { name: s.name } : {}) }, recipient: s.recipient ?? 'all', create_time: START + i * 60, content: s.content },
  }])) };
}
const read = (args: unknown = {}, recipient = 'gbrain.query'): Step => ({ role: 'assistant', recipient, content: { content_type: 'code', language: 'json', text: JSON.stringify(args) } });
const returned = (content: unknown, name = 'gbrain.query'): Step => ({ role: 'tool', name, content });

describe.each(testBackends())('%s', (kind) => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let dir: string;
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gb-export-tools-'));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); close = () => engine.disconnect(); }
  }, 120_000);
  afterAll(async () => { await close?.(); rmSync(dir, { recursive: true, force: true }); });
  beforeEach(async () => { await engine.executeRaw('DELETE FROM pages'); await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true'); });

  async function imported(conversation: unknown, dryRun = false) {
    const path = join(dir, 'conversations.json');
    writeFileSync(path, JSON.stringify([conversation]));
    const r = await runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', dryRun });
    const pages = await engine.executeRaw<{ slug: string; title: string; body: string; raw: string; front: string }>(
      "SELECT p.slug, p.title, p.compiled_truth AS body, p.frontmatter::text AS front, coalesce(r.data::text, '') AS raw FROM pages p LEFT JOIN raw_data r ON r.page_id = p.id WHERE p.type = 'conversation' AND p.deleted_at IS NULL ORDER BY p.slug");
    return { r, pages, session: r.files[0]!.sessions[0] };
  }

  /** The page keeps the question and nothing that can repeat the library. */
  async function expectWithheld(conversation: unknown) {
    const { r, pages } = await imported(conversation);
    expect(r.sessionsErrored).toBe(0);
    expect(pages).toHaveLength(1);
    expect(pages[0]!.body).toContain(ASKED);
    expect(pages[0]!.body).toContain(LIBRARY_REPLY_WITHHELD);
    expect(JSON.stringify(pages)).not.toMatch(LEAK);
  }
  async function expectRefused(conversation: unknown) {
    const { r, pages, session } = await imported(conversation);
    expect(pages).toEqual([]);
    expect(session).toMatchObject({ code: 'tool_results_missing', error: expect.stringContaining('not saved: the file') });
    expect(r).toMatchObject({ cleanScan: false, sessionsErrored: 1 });
  }
  /** Library use shows in the conversation, so it isn't saved on any brain. */
  async function expectAlwaysRefused(conversation: unknown) {
    await expectRefused(conversation);
    await engine.setConfig(LIBRARIES_ATTACHED_KEY, '');
    await expectRefused(conversation);
    await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
  }
  async function expectKept(conversation: unknown) {
    const { r, pages } = await imported(conversation);
    expect(r.sessionsErrored).toBe(0);
    expect(pages[0]!.body).toContain(REPLY);
    expect(pages[0]!.title).toBe(TITLE);
  }

  describe('Claude', () => {
    const asked = row('assistant', 1, '', call(), result(EXCERPT));

    test('without an id, a withheld title is not in the id the import makes up either', async () => {
      await expectWithheld(claude([question, asked, reply], {}));
    });

    test.each([
      ['the reply stands before the result in the file', [question, reply, asked]],
      ['the result stands before its call in the file, and carries only the id', [question, row('assistant', 2, '', result(EXCERPT, null)), row('assistant', 1, '', call()), reply]],
      ['a later result stands first', [question, row('assistant', 5, '', call({}, 'query', 't2'), result(EXCERPT, 'query', 't2')), reply, asked]],
      ['the times differ only past the millisecond', [question, { ...reply, created_at: '2026-11-20T10:02:00.001997Z' }, { ...asked, created_at: '2026-11-20T10:02:00.001002Z' }]],
      ['the result carries no time', [question, reply, row('assistant', null, '', call(), result(EXCERPT))]],
      ['the reply carries no time', [question, row('assistant', null, REPLY, said(REPLY)), asked]],
      ['the result is in a message of another sender', [question, row('assistant', 1, '', call()), row('tool', 2, '', result(EXCERPT)), reply]],
    ])('the reply is withheld when %s', async (_what, rows) => {
      await expectWithheld(claude(rows));
    });

    test('the secret scan reads a withheld reply and title, also when the file has another order', () => withOnWrite('redact', async () => {
      const secret = 'q7Rk2ZpX9vLm4TnB8sWc';
      const repeat = row('human', 5, `The last one was ${secret}.`);
      for (const conversation of [claude([question, row('assistant', 3, `Password: ${secret}`), asked, repeat]), { ...claude([question, asked, reply, repeat]), name: `Password: ${secret}` }]) {
        const { pages } = await imported(conversation);
        expect(pages[0]!.body).toContain('The last one was <REDACTED:');
        expect(JSON.stringify(pages)).not.toContain(secret);
        await engine.executeRaw('DELETE FROM pages');
      }
    }));

    test('one library result that two tools claim is never saved', async () => {
      await expectAlwaysRefused(claude([question, asked, reply, row('assistant', 4, '', call({}, 'view'), result('A file', 'view'))]));
      await expectAlwaysRefused(claude([question, row('assistant', 1, '', call({ libraries: ['sf-call-1906'] }), result('A page about parks', 'web_search')), reply]));
      for (const name of ['bash', 'web_search']) {
        await expectAlwaysRefused(claude([question, row('assistant', 1, '', result(EXCERPT, name, 'v')), reply, row('assistant', 4, '', call({}, 'view', 'v'), result('A file', 'view', 'v'))]));
        await expectAlwaysRefused(claude([question, row('assistant', 1, '', result(EXCERPT, name, 'v')), reply, row('assistant', 4, '', call({}, 'view', 'v'))]));
      }
    });

    test('a reply that comes before the library, in the file and in time, stays', async () => {
      const { pages } = await imported(claude([question, row('assistant', 1, 'Let me look.', said('Let me look.')), row('assistant', 2, '', call(), result(EXCERPT)), reply]));
      expect(pages[0]!.body).toContain('Let me look.');
      expect(JSON.stringify(pages)).not.toMatch(LEAK);
    });

    test.each([
      ['no result', [question, row('assistant', 1, '', call()), reply]],
      ['a notice for a result', [question, row('assistant', 1, '', call(), result(NOTICE)), reply]],
      ['an empty result', [question, row('assistant', 1, '', call(), { ...result(''), content: [] }), reply]],
      ['a result that is only a picture', [question, row('assistant', 1, '', call(), { ...result(''), content: [{ type: 'image' }] }), reply]],
      ['no ids and one result for two calls', [question, row('assistant', 1, '', call({}, 'query', null), call({}, 'query', null), result('Nothing found', 'query', null)), reply]],
      ['a result that no call explains', [question, row('assistant', 1, '', result('Something', null, 't9')), reply]],
      ['a notice where a step should be', [question, row('assistant', 1, NOTICE), reply]],
      ['a notice only among its text blocks', [question, row('assistant', 1, '', said(NOTICE)), reply]],
      ['two notices for a result', [question, row('assistant', 1, '', call(), result(`${NOTICE}\n${NOTICE}`)), reply]],
      ['an empty result and no call', [question, row('assistant', 1, '', { ...result('', 'query', 't9'), content: [] }), reply]],
      ['a result that another tool claims', [question, row('assistant', 1, '', call(), result('A page about parks', 'web_search')), reply]],
      ['one result twice and none for the next call', [question, row('assistant', 1, '', call({}, 'query', null), result('Nothing', 'query', null), result('Nothing', 'query', null), call({}, 'query', null), call({}, 'query', null)), reply]],
      ['a result that holds text and a picture', [question, row('assistant', 1, '', call(), { ...result(''), content: [said('Nothing'), { type: 'image', content: '[image]' }] }), reply]],
      ...['image', 'audio', 'resource'].map((type): [string, unknown[]] => [`a result that is only ${type} with a text field`, [question, row('assistant', 1, '', call(), { ...result(''), content: [{ type, text: 'thumbnail' }] }), reply]]),
      ['its result in one message with a person\'s words', [question, row('assistant', 1, '', call()), row('human', 2, 'Summarise that for me.', result('A note')), reply]],
      ['a call without a tool name', [question, row('assistant', 1, '', { type: 'tool_use', id: 't1', input: {} }), reply]],
    ])('a gbrain read with %s: not saved on a brain with a library, saved as before without one', async (_what, rows) => {
      await expectRefused(claude(rows));
      await engine.setConfig(LIBRARIES_ATTACHED_KEY, '');
      await expectKept(claude(rows));
    });

    test.each([
      [{ libraries: ['sf-call-1906'] }, 'query'], [{ include_libraries: true }, 'recall'], [{ citation_id: 'x' }, 'library_cite'],
      [deep({ include_libraries: true }), 'query'], [deep({ libraries: ['sf-call-1906'] }), 'query'], [{ request: JSON.stringify({ libraries: ['sf-call-1906'] }) }, 'query'],
    ] as const)('a read that asked for a library (%j, %s) and shows no result is never saved', async (input, name) => {
      await expectAlwaysRefused(claude([question, row('assistant', 1, '', call(input, name)), reply]));
      for (const field of ['args', 'arguments']) for (const first of [{}, { query: 'camps' }]) {
        await expectAlwaysRefused(claude([question, row('assistant', 1, '', { ...call(first, name), [field]: input }), reply]));
      }
    });

    test('a missing result in a conversation that shows library text elsewhere is never saved', async () => {
      await expectAlwaysRefused(claude([question, row('assistant', 1, '', call()), reply, row('assistant', 4, '', call({}, 'recall', 't2'), result(EXCERPT, 'recall', 't2'))]));
      await expectAlwaysRefused(claude([question, row('assistant', 1, '', call()), row('assistant', 2, EXCERPT)]));
    });

    test('a read that asked for no library keeps its reply on a brain without one', async () => {
      await engine.setConfig(LIBRARIES_ATTACHED_KEY, '');
      for (const args of [{ query: 'which libraries are near' }, { include_libraries: false }, { libraries: [] }, { libraries: null }]) await expectKept(claude([question, row('assistant', 1, '', call(args)), reply]));
    });

    test('a library setting that cannot be read counts as a library', async () => {
      const broken = Object.create(engine, { getConfig: { value: async (key: string) => { if (key === LIBRARIES_ATTACHED_KEY) throw new Error('unreadable'); return engine.getConfig(key); } } }) as BrainEngine;
      const path = join(dir, 'conversations.json');
      writeFileSync(path, JSON.stringify([claude([question, row('assistant', 1, '', call()), reply])]));
      expect(await runTranscriptsIngest(broken, { paths: [path], sourceId: 'default' })).toMatchObject({ sessionsErrored: 1, sessionsImported: 0 });
    });

    test('a refused conversation leaves the others, and a page saved earlier, as they are', async () => {
      const path = join(dir, 'conversations.json');
      const hidden = claude([question, row('assistant', 1, '', call()), reply], { uuid: 'c-hidden' });
      await imported(claude([question], { uuid: 'c-hidden' }));
      const before = await engine.executeRaw('SELECT slug, content_hash FROM pages');
      writeFileSync(path, JSON.stringify([...Array.from({ length: 12 }, (_, i) => ({ ...hidden, uuid: `c-h${i}` })), hidden, claude([question, reply], { uuid: 'c-fine' })]));
      expect(await runTranscriptsIngest(engine, { paths: [path], sourceId: 'default' })).toMatchObject({ sessionsErrored: 13, sessionsImported: 1 });
      expect(await engine.executeRaw('SELECT slug, content_hash FROM pages')).toEqual(expect.arrayContaining(before));
    });

    const copied = (text: string, res = result(EXCERPT)) => claude([question, row('assistant', 1, '', call()), row('human', 2, text, res), reply]);

    test.each([
      ['the result', EXCERPT],
      ['the result and their own words', `${EXCERPT}\n\nSummarise that for me, please.`],
      ['their own words', 'Summarise that for me, please.'],
      ['part of the result', 'Synthetic report of tents in the park. Summarise that.'],
      ['the result with other line breaks', EXCERPT.replace(/\n/g, '  ')],
      ['a cut result', EXCERPT.slice(0, -40)],
      ['a word of the result after all of it', `${EXCERPT}\ntents`],
    ])('a person\'s message that carries a library result and shows %s is never saved, because nobody can tell whose words they are', async (_what, text) => {
      await expectAlwaysRefused(copied(text));
    });

    test('a label in a second gbrain result does not lose the redaction of the secret beside it', async () => {
      const secret = 'q7Rk2ZpX9vLm4TnB8sWc';
      await expectAlwaysRefused(claude([question, asked, row('human', 2, `Password:\n${secret}`, call({}, 'query', 't2'), result('Password:', 'query', 't2')), reply]));
    });

    test('words beside another tool\'s result stay as they are, and a secret in them is still redacted', () => withOnWrite('redact', async () => {
      const chat = (text: string, other: string) => claude([question, asked, row('human', 2, text, call({}, 'view', 't2'), result(other, 'view', 't2')), reply]);
      for (const [text, other] of [['I know nothing yet, and 10 users wait.', 'no'], ['I know nothing yet, and 10 users wait.', '1'], ['The same words', 'The same words']] as const) {
        expect((await imported(chat(text, other))).pages[0]!.body).toContain(text);
      }
      const secret = 'q7Rk2ZpX9vLm4TnB8sWc';
      expect(JSON.stringify((await imported(chat(`Password: ${secret}`, 'Password:'))).pages)).not.toContain(secret);
    }));

    test('library text in another field of the result is not saved as the person\'s words', async () => {
      await expectAlwaysRefused(copied('Synthetic report of tents in the park.', { ...result('Done'), body: EXCERPT }));
    });

    test('a person\'s own words stay, also when they quote the library or stand beside another tool\'s result', async () => {
      const quoted = await imported(claude([question, asked, row('human', 2, `I read: ${EXCERPT}`), reply]));
      expect(quoted.pages[0]!.body).toContain('I read:');
      const other = await imported(claude([question, row('human', 1, 'My own text of the page', call({}, 'view'), result('My own text of the page', 'view')), reply]));
      expect(other.pages[0]!.body).toContain('My own text of the page');
      expect(other.pages[0]!.body).toContain(REPLY);
    });

    test('a conversation without a gbrain read is saved as before: web search, other tools, a quoted notice', async () => {
      await expectKept(claude([question, row('assistant', 1, '', call({}, 'web_search')), reply]));
      await expectKept(claude([question, row('assistant', 1, '', call({}, 'conversation_search')), reply]));
      await expectKept(claude([question, row('assistant', 1, 'This block is not supported in this editor. Try another browser.'), reply]));
      await expectKept(claude([question, row('assistant', 1, '', call({}, 'view')), reply]));
      await expectKept(claude([question, row('assistant', 1, '', call(), result(`A saved chat:\n${NOTICE}\nand more`)), reply]));
      await expectKept({ uuid: 'c-1', name: TITLE, created_at: at(0), chat_messages: [{ sender: 'human', created_at: at(0), text: ASKED }, { sender: 'assistant', created_at: at(1), text: REPLY }] });
    });

    test('the id of a conversation without one keeps its title when nothing is withheld', async () => {
      const { pages } = await imported(claude([question, reply], {}));
      expect(JSON.parse(pages[0]!.raw).conversation_uuid).toBe(`claude-export-fallback-${TITLE}-${at(0)}-${at(0)}-0`);
    });
  });

  test('two files with conversations alike in time and without an id give two pages when the titles are withheld', async () => {
    const steps = (words: string) => [typed('user', words), read(), returned({ content_type: 'text', parts: [EXCERPT] }), typed('assistant', REPLY)];
    const rows = (words: string) => [row('human', 0, words, said(words)), row('assistant', 1, '', call(), result(EXCERPT)), reply];
    for (const [first, second] of [[chatgpt(steps('First question'), {}), chatgpt(steps('Second question'), {})], [claude(rows('First question'), {}), claude(rows('Second question'), {})]]) {
      await engine.executeRaw('DELETE FROM pages');
      await imported(first);
      const { pages } = await imported(second);
      expect(pages.map((p) => /(First|Second) question/.exec(p.body)![0]).sort()).toEqual(['First question', 'Second question']);
      expect((await imported(first)).pages).toHaveLength(2);
      expect(JSON.stringify(pages)).not.toMatch(LEAK);
    }
  });

  test('a library attached during an import counts for the conversations after it', async () => {
    await engine.setConfig(LIBRARIES_ATTACHED_KEY, '');
    const path = join(dir, 'conversations.json');
    const hidden = (uuid: string) => claude([question, row('assistant', 1, '', call()), reply], { uuid });
    writeFileSync(path, JSON.stringify([hidden('c-before'), hidden('c-after')]));
    const attaching = { ...claudeExportAdapter, async *parse(...args: Parameters<typeof claudeExportAdapter.parse>) {
      const sessions = claudeExportAdapter.parse(...args);
      for (let step = await sessions.next(), n = 0; ; step = await sessions.next(), n++) {
        if (step.done) return step.value;
        if (n === 1) await engine.setConfig(LIBRARIES_ATTACHED_KEY, 'true');
        yield step.value;
      }
    } };
    expect(await runTranscriptsIngest(engine, { paths: [path], sourceId: 'default', adapters: [attaching] })).toMatchObject({ sessionsImported: 1, sessionsErrored: 1 });
  });

  test('the command names a refused conversation without its title, also with --quiet, which says how many', async () => {
    const path = join(dir, 'conversations.json');
    const { log, error } = console;
    for (const conversation of [claude([question, row('assistant', 1, '', call()), reply], {}), chatgpt([typed('user', ASKED), read(), typed('assistant', REPLY)], {})]) {
      writeFileSync(path, JSON.stringify([conversation]));
      const said: string[] = [];
      console.log = console.error = (...words: unknown[]) => { said.push(words.join(' ')); };
      try {
        for (const more of [[], ['--json'], ['--quiet'], ['--dry-run', '--json']]) await runTranscripts(engine, ['ingest', path, ...more], { makeContext: () => undefined } as never);
      } finally { Object.assign(console, { log, error }); }
      expect(said.join('\n')).toContain("doesn't show clearly what a gbrain tool returned");
      expect(said.join('\n')).toContain('1 conversation(s) not saved');
      expect(said.join('\n')).not.toMatch(LEAK);
    }
  });

  describe('ChatGPT', () => {
    const ask = typed('user', ASKED);
    const answer = typed('assistant', REPLY);

    test('without an id, a withheld title is not in the id the import makes up either', async () => {
      await expectWithheld(chatgpt([ask, read(), returned({ content_type: 'text', parts: [EXCERPT] }), answer], {}));
    });

    test.each([
      ['in `text` beside empty `parts`', { content_type: 'code', parts: [], text: EXCERPT }],
      ['in `text` beside other parts', { content_type: 'multimodal_text', parts: ['Done'], text: EXCERPT }],
      ['in `result`', { content_type: 'tether_browsing_display', parts: [], result: EXCERPT }],
      ['in a field gbrain does not know', { content_type: 'new_kind', parts: ['Done'], body: [{ value: EXCERPT }] }],
    ])('the reply is withheld when the tool result stands %s', async (_where, content) => {
      await expectWithheld(chatgpt([ask, read(), returned(content), answer]));
    });

    test.each([
      ['no result', [ask, read(), answer]],
      ['an empty result', [ask, read(), returned({ content_type: 'text', parts: [''] }), answer]],
      ['a result that came before its call', [ask, returned({ content_type: 'text', parts: ['No matches'] }), read(), answer]],
      ['one result twice and none for the next call', [ask, read(), returned({ content_type: 'text', parts: ['No matches'] }), returned({ content_type: 'text', parts: ['No matches'] }), read(), answer]],
      ['a result that is only a picture', [ask, read(), returned({ content_type: 'multimodal_text', parts: [{ type: 'image', content: '[image]' }] }), answer]],
      ...[{}, { type: '' }, { type: 'text' }].map((more): [string, Step[]] => [`a result that is only a picture with a text field (${JSON.stringify(more)})`, [ask, read(), returned({ content_type: 'multimodal_text', parts: [{ ...more, content_type: 'image_asset_pointer', text: 'thumbnail' }] }), answer]]),
      ['a blank text object', [ask, read(), returned({ content_type: 'text', parts: [{ type: 'text', text: ' ' }] }), answer]],
      ['only a notice', [ask, read(), returned({ content_type: 'text', parts: [NOTICE] }), answer]],
      ['an empty result and no call', [ask, returned({ content_type: 'text', parts: [''] }), answer]],
      ['a result without a tool name', [ask, read(), { role: 'tool', content: { content_type: 'text', parts: ['A page about parks'] } }, answer]],
      ['only the result of another general connector call', [ask, read({ path: '/GBrain/link_1/query', args: {} }, 'api_tool.call_tool'), read({ path: '/Other/link_1/info', args: {} }, 'api_tool.call_tool'), returned({ content_type: 'text', parts: ['Info'] }, 'api_tool.call_tool'), answer]],
      ['only another tool\'s result', [ask, read(), returned({ content_type: 'text', parts: ['A page about parks'] }, 'web.run'), answer]],
      ['no result, called through the general connector tool', [ask, read({ path: '/GBrain/link_1/query', args: {} }, 'api_tool.call_tool'), answer]],
    ])('a gbrain read with %s: not saved on a brain with a library, saved as before without one', async (_what, steps) => {
      await expectRefused(chatgpt(steps));
      await engine.setConfig(LIBRARIES_ATTACHED_KEY, '');
      await expectKept(chatgpt(steps));
    });

    test('a read that asked for a library and shows no result is never saved, however the call is wrapped', async () => {
      const general = (args: unknown) => read({ path: '/GBrain/link_1/query', args }, 'api_tool.call_tool');
      const twice = JSON.stringify({ path: '/GBrain/link_1/query', args: { include_libraries: true } });
      for (const step of [
        read({ libraries: ['sf-call-1906'] }), general({ include_libraries: true }), general({ libraries: ['sf-call-1906'] }), general(deep({ include_libraries: true })), general(deep({ libraries: ['sf-call-1906'] })),
        { ...general({}), content: { content_type: 'code', parts: [twice], text: twice } }, { ...general({}), content: { content_type: 'code', parts: [{ type: 'text', text: twice }] } },
      ]) await expectAlwaysRefused(chatgpt([ask, step, answer]));
    });

    test('a missing result in a conversation that shows library text later is never saved', async () => {
      await expectAlwaysRefused(chatgpt([ask, read(), answer, read({}, 'gbrain.recall'), returned({ content_type: 'text', parts: [EXCERPT] }, 'gbrain.recall'), answer]));
    });

    test('a conversation whose gbrain read found nothing in a library, or that read none, is saved as before', async () => {
      await expectKept(chatgpt([ask, read(), returned({ content_type: 'text', parts: ['{"results":[]}'] }), answer]));
      await expectKept(chatgpt([ask, read({}, 'web.search'), answer]));
      await expectKept(chatgpt([ask, read({}, 'gmail.search'), answer]));
      await expectKept(chatgpt([ask, read({ path: '/GBrain/link_1/query', args: {} }, 'api_tool.call_tool'), returned({ content_type: 'text', parts: ['{"results":[]}'] }, 'api_tool.call_tool'), answer]));
      await expectKept(chatgpt([ask, answer]));
    });
  });
});
