/**
 * Perplexity threads: read from the web API or from a file, saved with every source of an answer, and not saved again
 * when another program's page already holds them. PGLite, and PostgreSQL when DATABASE_URL is set. Made-up threads only,
 * no network.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { makeContext } from '../src/cli/main.ts';
import { commitConnectorCredentialAsync, connectorEnvVarNames, saveCredential } from '../src/core/connectors/credentials.ts';
import { runConnectorSync, type ConnectorSyncOpts } from '../src/core/connectors/sync.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { foundChatId } from '../src/core/transcripts/chat-id.ts';
import { runTranscriptsIngest } from '../src/core/transcripts/ingest.ts';
import { ANSWER_NOT_READ, perplexityAdapter, perplexityTime, savedThread } from '../src/core/transcripts/perplexity.ts';
import { perplexityAnswer, perplexityHandler, perplexityState, shortId, slugOf, type PerplexityState, type PerplexityThread } from './fixtures/connectors/perplexity.ts';
import { connectTemplateBrain } from './helpers/brain-template.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

setDefaultTimeout(120_000);
const SOURCE = 'chats', ARCHIVE = 'archive';
const T0 = Date.parse('2026-05-02T08:00:00Z') / 1000;
let n = 0;

/** A thread of two questions, whose first answer cites two of its three sources. */
function thread(title = 'Bees in cities'): PerplexityThread {
  const mark = `thread${++n}`;
  return { id: randomUUID(), title: `${title} ${mark}`, createTime: T0 + n * 86_400, updateTime: T0 + n * 86_400 + 300, turns: [
    { question: `${mark}: how do bees live in a city?`, answer: `Roof gardens feed them, ${mark}.[1] Linden trees bloom in June.[3]`, sources: [
      { name: 'Roof gardens', url: `https://example.com/${mark}/roofs` }, { name: 'Never cited', url: `https://example.com/${mark}/unused` }, { name: 'City trees', url: `https://example.org/${mark}/trees` }] },
    { question: `And what should I plant for ${mark}?`, answer: `Plant lavender for ${mark}, and water it rarely.` },
  ] };
}
const mark = (t: PerplexityThread) => t.title.split(' ').at(-1)!;

async function read(value: unknown) {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-perplexity-')), file = join(dir, 'threads.json');
  try {
    writeFileSync(file, JSON.stringify(value));
    expect(perplexityAdapter.detect(file, readFileSync(file).subarray(0, 64 * 1024))).toBe(true);
    const sessions = [];
    for await (const session of perplexityAdapter.parse(file)) sessions.push(session);
    return sessions;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

describe('reading a thread', () => {
  test('both names of a thread are one id', () => {
    for (let i = 0; i < 200; i++) {
      const id = randomUUID();
      expect(foundChatId(`bees-in-cities-${shortId(id)}`)).toBe(id);
      expect(foundChatId(id.toUpperCase())).toBe(id);
    }
    expect(foundChatId('a-link-that-ends-in-plain-words')).toBeNull();
  });

  test('times without a zone are UTC', () => {
    expect(perplexityTime('2026-05-02T08:00:00.123456')).toBe('2026-05-02T08:00:00.123Z');
    expect(perplexityTime('2026-05-02T10:00:00+02:00')).toBe('2026-05-02T08:00:00.000Z');
    expect(perplexityTime('no time')).toBe('');
  });

  for (const form of ['blocks', 'numbered', 'steps'] as const) test(`questions, answers and the cited sources with their links (${form})`, async () => {
    const t = { ...thread(), form, space: 'Garden' }, [session] = await read(perplexityAnswer(t));
    expect(session!.messages.map(({ role, text }) => [role, text])).toEqual([
      ['user', t.turns[0]!.question], ['assistant', t.turns[0]!.answer!],
      ['assistant', `Sources:\n- [1] Roof gardens: https://example.com/${mark(t)}/roofs\n- [3] City trees: https://example.org/${mark(t)}/trees`],
      ['user', t.turns[1]!.question], ['assistant', t.turns[1]!.answer!],
    ]);
    expect(session!.meta).toMatchObject({ sessionId: t.id, title: t.title, raw: { space: 'Garden', url: `https://www.perplexity.ai/search/${slugOf(t)}` } });
  });

  test('an unknown answer form is named, and a broken-off question has nothing missing', async () => {
    const t = thread();
    t.turns[1]!.answer = undefined;
    expect((await read(perplexityAnswer(t)))[0]!.messages.at(-1)!.text).toBe(ANSWER_NOT_READ);
    t.turns[1]!.status = 'FAILED';
    expect((await read(perplexityAnswer(t)))[0]!.messages.at(-1)).toMatchObject({ role: 'user', text: t.turns[1]!.question });
  });

  test('what is kept until the import holds no access token', () => {
    const answer = perplexityAnswer(thread()), saved = savedThread('x', answer, answer.entries as Array<Record<string, unknown>>);
    expect(JSON.stringify(answer)).toContain('made-up-token');
    expect(JSON.stringify(saved)).not.toContain('made-up-token');
  });
});

describe('the script in the guide', () => {
  const script = /```js\n(\(async[\s\S]*?)\n```/.exec(readFileSync(join(import.meta.dir, '../docs/guides/chat-connectors.md'), 'utf8'))![1]!;
  async function runScript(state: PerplexityState) {
    const files: Blob[] = [], names: string[] = [], said: string[] = [], handler = perplexityHandler(state);
    const page = {
      fetch: (path: string, init?: RequestInit) => handler(new Request(`https://www.perplexity.ai${path}`, init)),
      document: { createElement: () => ({ href: '', download: '', click() { names.push(this.download); } }) },
      URL: { createObjectURL: (file: Blob) => (files.push(file), 'blob:made-up') },
      console: { log: (...words: unknown[]) => said.push(words.join(' ')), warn: (...words: unknown[]) => said.push(words.join(' ')) },
      setTimeout: (done: () => void) => queueMicrotask(done),
    };
    await new Function(...Object.keys(page), `return ${script}`)(...Object.values(page));
    return { names, said: said.join('\n'), texts: await Promise.all(files.map(file => file.text())) };
  }

  for (const paging of ['cursor', 'offset'] as const) test(`saves every thread whole, without tokens, in files gbrain reads (${paging})`, async () => {
    const state = perplexityState(Array.from({ length: 205 }, () => thread())), long = state.threads[0]!;
    state.paging = paging;
    long.turns = Array.from({ length: 25 }, (_, i) => ({ question: `Question ${i}?`, answer: `Answer ${i}.` }));
    const { names, said, texts } = await runScript(state);
    expect(names).toEqual(['perplexity-threads-1.json', 'perplexity-threads-2.json']);
    expect(said).toContain('Saved 205 of 205 threads in 2 file(s).');
    expect(texts.join('')).not.toContain('made-up-token');
    const sessions = (await Promise.all(texts.map(text => read(JSON.parse(text))))).flat();
    expect(sessions.map(({ meta }) => meta.sessionId).sort()).toEqual(state.threads.map(({ id }) => id).sort());
    expect(sessions.find(({ meta }) => meta.sessionId === long.id)!.messages).toHaveLength(50);
    expect(sessions.find(({ meta }) => meta.sessionId === state.threads[1]!.id)!.messages.map(({ text }) => text)).toEqual((await read(perplexityAnswer(state.threads[1]!)))[0]!.messages.map(({ text }) => text));
  });

  test('names the threads it could not save, and a list that repeats itself', async () => {
    const stuck = thread(), state = perplexityState([stuck, thread()]);
    stuck.turns = Array.from({ length: 12 }, (_, i) => ({ question: `Question ${i}?`, answer: `Answer ${i}.` }));
    state.paging = 'stuck';
    state.listIgnoresOffset = true;
    const { said, texts } = await runScript(state);
    expect(said).toContain('The list repeats itself');
    expect(said).toContain(`Saved 1 of 2 threads in 1 file(s). Not saved:\n${slugOf(stuck)}: the thread does not go on`);
    expect(await read(JSON.parse(texts[0]!))).toHaveLength(1);
  });
});

describe('a saved sign-in', () => {
  test('is refused where nothing is set up to encrypt it', async () => {
    const home = mkdtempSync(join(tmpdir(), 'gbrain-perplexity-'));
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        const cred = { provider: 'perplexity', strategy: 'browser-session', cookie: 'made-up-cookie', savedAt: new Date(0).toISOString() } as const;
        await expect(commitConnectorCredentialAsync(cred)).rejects.toThrow('gbrain custody init');
        expect(() => saveCredential(cred)).toThrow();
        const files = (readdirSync(home, { recursive: true, withFileTypes: true })).filter(f => f.isFile()).map(f => readFileSync(join(f.parentPath, f.name), 'utf8'));
        expect(files.join('\n')).not.toContain('made-up-cookie');
      });
    } finally { rmSync(home, { recursive: true, force: true }); }
  });
});

for (const backend of testBackends()) describe(`the Perplexity connector [${backend}]`, () => {
  let engine: BrainEngine, close: () => Promise<void>, home: string, clock = T0 + 300 * 86_400;
  const inHome = <T>(run: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined, [connectorEnvVarNames('perplexity').cookieEnv]: 'made-up-cookie' }, run);
  beforeAll(async () => {
    home = mkdtempSync(join(tmpdir(), 'gbrain-perplexity-'));
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = await connectTemplateBrain(join(home, 'database')); close = () => engine.disconnect(); }
    for (const source of [SOURCE, ARCHIVE]) await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [source]);
  });
  afterAll(async () => { await close(); rmSync(home, { recursive: true, force: true }); });
  beforeEach(async () => { for (const k of ['synced', 'failed', 'watermark_iso', 'older_in']) await engine.unsetConfig(`connectors.perplexity.source.${SOURCE}.${k}`); });

  const context = async () => await makeContext(engine, { source: SOURCE, dry_run: false }) as OperationContext;
  const sync = (state: PerplexityState, opts: Partial<ConnectorSyncOpts> = {}) => inHome(async () => {
    const handler = perplexityHandler(state), now = (clock += 3_600) * 1000;
    return runConnectorSync(engine, { provider: 'perplexity', sourceId: SOURCE, ...(opts.dryRun ? {} : { context: await context() }), ...opts,
      deps: { fetchImpl: async (url, init) => handler(new Request(url, init as RequestInit)), now: () => now, sleep: () => Promise.resolve() } });
  });
  const pages = (words: string, source = SOURCE) => engine.executeRaw<{ slug: string; body: string; frontmatter: Record<string, any>; revision: string }>(
    `SELECT slug, compiled_truth || chr(10) || COALESCE(timeline, '') AS body, frontmatter, knowledge_revision::text AS revision FROM pages WHERE deleted_at IS NULL AND source_id=$2 AND strpos(compiled_truth || chr(10) || COALESCE(timeline, ''), $1) > 0 ORDER BY slug`, [words, source]);
  /** The thread as another program wrote it: numbers in the answers, and no links. */
  async function oldPage(t: PerplexityThread, url: string, upTo = t.turns.length) {
    const slug = `archive/conversations/perplexity/${mark(t)}`, body = t.turns.slice(0, upTo).map(({ question, answer }) => `### You\n\n${question}\n\n### Perplexity\n\n${answer}`).join('\n\n');
    await importFromContent(engine, slug, `---\ntype: note\ntitle: ${JSON.stringify(t.title)}\nurl: ${JSON.stringify(url)}\n---\n\n${body}\n`, { sourceId: ARCHIVE, noEmbed: true });
    return (await pages(mark(t), ARCHIVE))[0]!;
  }
  const byWords = (t: PerplexityThread) => `https://www.perplexity.ai/search/${slugOf(t)}`, byId = (t: PerplexityThread) => `https://www.perplexity.ai/search/${t.id}`;

  test('saves a thread with its sources, link and Space, and the next sync writes nothing', async () => {
    const t = { ...thread(), space: 'Garden' }, state = perplexityState([t]);
    expect(await sync(state)).toMatchObject({ status: 'success', saved: 1, ingest: { imported: 1 } });
    const [page, ...more] = await pages(mark(t));
    expect(more).toEqual([]);
    expect(page!.slug).toStartWith('conversations/perplexity/');
    for (const words of [t.turns[1]!.answer!, `https://example.com/${mark(t)}/roofs`, `https://example.org/${mark(t)}/trees`]) expect(page!.body).toContain(words);
    expect(page!.body).not.toContain('/unused');
    expect(page!.frontmatter.transcript_import).toMatchObject({ session_id: t.id, space: 'Garden' });
    expect(JSON.stringify(page)).toContain(byWords(t));
    expect(state.cookies.every(cookie => cookie === '__Secure-next-auth.session-token=made-up-cookie')).toBe(true);

    expect(await sync(state)).toMatchObject({ status: 'nothing_new', saved: 0 });
    expect(await sync(state, { full: true })).toMatchObject({ status: 'nothing_new' });
    expect(await pages(mark(t))).toEqual([page!]);

    t.turns.push({ question: `When does lavender bloom, ${mark(t)}?`, answer: 'From June to August.' });
    t.updateTime += 86_400;
    expect(await sync(state)).toMatchObject({ status: 'success', saved: 1, wentOn: 1 });
    const after = await pages(mark(t));
    expect(after).toHaveLength(1);
    expect(after[0]!.body).toContain('From June to August.');
    expect(after[0]!.body).toContain(t.turns[0]!.answer!);
  });

  for (const paging of ['cursor', 'offset'] as const) test(`reads a long list and a long thread to their end (${paging})`, async () => {
    const long = thread(), many = Array.from({ length: 45 }, () => thread()), state = perplexityState([long, ...many]);
    long.turns = Array.from({ length: 25 }, (_, i) => ({ question: `${mark(long)} question ${i}?`, answer: `Answer number ${i} of ${mark(long)}.` }));
    state.paging = paging;
    expect(await sync(state)).toMatchObject({ status: 'success', listed: 46, saved: 46 });
    const body = (await pages(mark(long))).map(p => p.body).join('\n');
    for (let i = 0; i < 25; i++) expect(body).toContain(`Answer number ${i} of`);
  });

  test('an older page that lacks only the links gets a page with the links, whichever name it has for the thread', async () => {
    const a = thread(), b = thread(), before = [await oldPage(a, byWords(a)), await oldPage(b, byId(b))], state = perplexityState([a, b]);
    expect(await sync(state, { dryRun: true })).toMatchObject({ preview: { new: 0 } });
    expect(await sync(state)).toMatchObject({ status: 'success', continued: 2, undecided: 0 });
    for (const [i, t] of [a, b].entries()) {
      expect(await pages(mark(t), ARCHIVE)).toEqual([before[i]!]);
      const [page, ...more] = await pages(mark(t));
      expect(more).toEqual([]);
      expect(page!.body).toContain(`https://example.com/${mark(t)}/roofs`);
      for (const { question, answer } of t.turns) { expect(page!.body).not.toContain(question); expect(page!.body).not.toContain(answer!); }
    }
    expect(await sync(state, { full: true })).toMatchObject({ status: 'nothing_new', alreadyThere: 2, saved: 0 });
    for (const t of [a, b]) expect(await pages(mark(t))).toHaveLength(1);
  });

  test('an older page with every link is enough, and one that stops early gets the rest', async () => {
    const whole = thread(), early = thread(), state = perplexityState([whole, early]);
    whole.turns[0]!.answer += `\n\nhttps://example.com/${mark(whole)}/roofs and https://example.org/${mark(whole)}/trees`;
    early.turns[0]!.sources = [];
    early.turns[0]!.answer = `Roof gardens feed them, ${mark(early)}.`;
    await oldPage(whole, byId(whole));
    await oldPage(early, byWords(early), 1);
    expect(await sync(state)).toMatchObject({ status: 'success', alreadyThere: 1, continued: 1 });
    expect(await pages(mark(whole))).toEqual([]);
    const [page] = await pages(mark(early));
    expect(page!.body).toContain(early.turns[1]!.answer!);
    expect(page!.body).not.toContain(early.turns[0]!.answer);
  });

  test('a list that names a thread by its first answer finds the older page and the file saved by hand', async () => {
    const t = thread(), state = perplexityState([t]);
    state.listByAnswer = true;
    await oldPage(t, byWords(t));
    expect(await sync(state)).toMatchObject({ status: 'success', continued: 1 });
    expect(await pages(mark(t))).toHaveLength(1);

    const fresh = thread();
    state.threads = [fresh];
    expect(await sync(state)).toMatchObject({ status: 'success', saved: 1 });
    const before = await pages(mark(fresh)), file = join(home, 'threads.json');
    writeFileSync(file, JSON.stringify([perplexityAnswer(fresh)]));
    await inHome(async () => runTranscriptsIngest(engine, { paths: [file], sourceId: SOURCE, userPatternsPath: '/nonexistent', context: await context() }));
    expect(await pages(mark(fresh))).toEqual(before);
  });

  test('a file saved by hand is saved like the sync saves it', async () => {
    const t = thread(), file = join(home, 'one.json');
    writeFileSync(file, JSON.stringify(perplexityAnswer(t)));
    const ingest = () => inHome(async () => runTranscriptsIngest(engine, { paths: [file], sourceId: SOURCE, userPatternsPath: '/nonexistent', context: await context() }));
    expect(await ingest()).toMatchObject({ pages: { imported: 1 } });
    const before = await pages(mark(t));
    expect(before[0]!.slug).toStartWith('conversations/perplexity/');
    await sync(perplexityState([t]));
    expect(await pages(mark(t))).toEqual(before);
  });

  describe('stops instead of saving less', () => {
    test('when signed out, which an empty list would hide', async () => {
      const state = perplexityState([thread()]);
      state.signedOut = true;
      expect(await sync(state)).toMatchObject({ status: 'auth_required', listed: 0 });
      expect(state.hits).toEqual(['/api/auth/session']);
    });
    test('when Cloudflare blocks', async () => {
      const state = perplexityState([thread()]);
      state.refuse = () => new Response('<html><title>Just a moment...</title></html>', { status: 403, headers: { 'content-type': 'text/html', 'cf-mitigated': 'challenge' } });
      expect((await sync(state)).status).toBe('forbidden');
    });
    test('when the list ignores its offset', async () => {
      const state = perplexityState(Array.from({ length: 25 }, () => thread()));
      state.listIgnoresOffset = true;
      const outcome = await sync(state).catch((e: Error) => e.message);
      expect(JSON.stringify(outcome)).toContain('ignores its offset');
    });
    test('when a thread says it goes on but does not, or its answers have a new form', async () => {
      const stuck = thread(), other = { ...thread(), form: 'new' as const }, state = perplexityState([stuck]);
      stuck.turns = Array.from({ length: 12 }, (_, i) => ({ question: `${mark(stuck)} question ${i}?`, answer: `Answer ${i}.` }));
      state.paging = 'stuck';
      expect(await sync(state)).toMatchObject({ saved: 0, unresolved: 1 });
      expect(await pages(mark(stuck))).toEqual([]);
      state.threads = [other];
      expect(await sync(state)).toMatchObject({ saved: 0, unresolved: 2 });
      expect(await pages(mark(other))).toEqual([]);
    });
  });
});
