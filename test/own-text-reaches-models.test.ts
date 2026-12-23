/**
 * With a provider configured and no exclusion chosen, the owner's own text reaches the model steps, private or not.
 *
 * Protects: an iMessage day, a private email, a private Slack DM, a health note and a diary entry are each embedded,
 *   sent to atom extraction and sent to fact extraction, and the owner's local keyword search finds them.
 *   The owner's own exclusions still keep a page out (`extract_atoms: false`, `facts_backstop: false`,
 *   `gbrain sources set-extract-atoms <source> off`). A remote reader who is not the owner sees neither those private
 *   pages nor an atom made from one.
 * Fails when: a page type is left out of a model step because it is private or personal, an exclusion stops working, or a
 *   derived atom is readable where its page is not.
 * Seams: embed and chat transports; PGLite, and Postgres through testBackends(); remote reads go through MCP dispatch.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { configureGateway, resetGateway, __setChatTransportForTests, __setEmbedTransportForTests, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const DIMS = 1536;
const MODEL = 'anthropic:claude-haiku-5-5';
const chat = (word: string) => Array.from({ length: 14 }, (_, i) =>
  `**${i % 2 ? 'Bob Example' : 'Alice Example'}** (2026-06-14 9:${String(10 + i)} AM): ${word} planning message ${i} about the harbor walk and the dinner afterwards`).join('\n');
const prose = (word: string) => `${word} is what this entry is about, written down plainly for later. `.repeat(12);

interface Seed { source: string; slug: string; type: string; word: string; body: string; private: boolean }
const PAGES: Seed[] = [
  { source: 'messages', slug: 'imessage/chat-example/2026-06-14', type: 'imessage', word: 'canaryimessage', body: chat('canaryimessage'), private: true },
  { source: 'default', slug: 'email/private-thread', type: 'email', word: 'canaryemail', body: prose('canaryemail'), private: true },
  { source: 'default', slug: 'slack/dm-example/2026-06-14', type: 'slack', word: 'canaryslackdm', body: chat('canaryslackdm'), private: true },
  { source: 'default', slug: 'notes/health', type: 'note', word: 'canaryhealth', body: prose('canaryhealth medical therapy checkup'), private: false },
  { source: 'default', slug: 'life/diary/2026-06-14', type: 'diary', word: 'canarydiary', body: prose('canarydiary'), private: true },
];
const page = (s: Pick<Seed, 'type' | 'slug' | 'body' | 'private'>, extra: string[] = []) =>
  ['---', `type: ${s.type}`, `title: ${s.slug}`, 'date: 2026-06-14', ...(s.private ? ['visibility: private'] : []), ...extra, '---', '', s.body].join('\n');

let chats: string[] = [];
let embedded: string[] = [];
const reply = (o: ChatOpts, text: string): ChatResult => ({ text, blocks: [{ type: 'text', text }], stopReason: 'end', model: o.model ?? MODEL, providerId: 'anthropic',
  usage: { input_tokens: 50, output_tokens: 20, cache_read_tokens: 0, cache_creation_tokens: 0 } } as ChatResult);
const promptText = (o: ChatOpts) => o.messages.map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
/** The canary words whose pages a list of prompts carried. */
const reached = (prompts: readonly string[]) => PAGES.map(p => p.word).filter(word => prompts.some(text => text.includes(word))).sort();
const ALL = PAGES.map(p => p.word).sort();

beforeAll(() => {
  configureGateway({ chat_model: MODEL, embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: DIMS,
    env: { ANTHROPIC_API_KEY: 'sk-test', OPENAI_API_KEY: 'sk-test' } } as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
    embedded.push(...values);
    return { embeddings: values.map(() => new Array<number>(DIMS).fill(1 / Math.sqrt(DIMS))), usage: { tokens: values.length } };
  }) as never);
  __setChatTransportForTests(async o => {
    const text = promptText(o);
    chats.push(text);
    const word = PAGES.find(p => text.includes(p.word))?.word ?? 'unknown';
    return reply(o, JSON.stringify({ atoms: [{ title: `Insight ${word}`, atom_type: 'insight', body: `The ${word} insight prose.`, concepts: [`${word}-idea`] }], facts: [] }));
  });
});
afterAll(() => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); });

for (const backend of testBackends()) {
  describe(`own text and the configured models (${backend})`, () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;
    const atoms = (sourceId: string) => runPhaseExtractAtoms(engine, { sourceId, _transcripts: [] });

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        close = async () => { await disposePersistenceConsumer(engine); await pg.close(); };
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        close = () => pglite.disconnect();
      }
      await engine.setConfig('models.dream.extract_atoms', MODEL);
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('messages', 'messages', '{"kind":"imessage"}'::jsonb)`);
      embedded = [];
      for (const p of PAGES) await importFromContent(engine, p.slug, page(p), { sourceId: p.source });
    }, 120_000);
    afterAll(async () => { await close(); });

    test('every page is embedded, and the owner finds it by its words', async () => {
      expect(reached(embedded)).toEqual(ALL);
      for (const p of PAGES) {
        const hits = await engine.searchKeyword(p.word, { limit: 5 });
        expect(hits.map(h => h.slug)).toContain(p.slug);
      }
    });

    test('every page goes to atom extraction, and an atom of a private page stays private', async () => {
      chats = [];
      await atoms('default');
      await atoms('messages');
      expect(reached(chats)).toEqual(ALL);
      const rows = await engine.executeRaw<{ slug: string; body: string; visibility: string | null }>(
        "SELECT slug, compiled_truth AS body, frontmatter->>'visibility' AS visibility FROM pages WHERE type = 'atom' AND deleted_at IS NULL");
      expect(reached(rows.map(r => r.body))).toEqual(ALL);
      for (const p of PAGES.filter(p => p.private)) {
        expect(rows.filter(r => r.body.includes(p.word)).map(r => r.visibility)).toEqual(['private']);
      }
    }, 60_000);

    test('every page goes to fact extraction: chats through the conversation pipeline, the rest as they are written', async () => {
      chats = [];
      for (const p of PAGES.filter(p => p.type !== 'imessage')) {
        const stored = (await engine.getPage(p.slug, { sourceId: p.source }))!;
        await runFactsBackstop({ slug: p.slug, type: stored.type, compiled_truth: stored.compiled_truth, frontmatter: stored.frontmatter } as never,
          { engine, sourceId: p.source, sessionId: `sync:${p.slug}`, source: 'sync:import', mode: 'inline' });
      }
      await runExtractConversationFactsCore(engine, { sourceId: 'messages', types: ['imessage'], sleepMs: 0 } as never);
      expect(reached(chats)).toEqual(ALL);
    }, 60_000);

    test('what the owner excluded stays out', async () => {
      const body = prose('canaryexcluded');
      await importFromContent(engine, 'notes/excluded', page({ type: 'note', slug: 'notes/excluded', body, private: false }, ['extract_atoms: false', 'facts_backstop: false']), { sourceId: 'default', noEmbed: true });
      await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('off-example', 'off-example', '{"extract_atoms": false}'::jsonb)`);
      await importFromContent(engine, 'notes/off', page({ type: 'note', slug: 'notes/off', body, private: false }), { sourceId: 'off-example', noEmbed: true });
      chats = [];
      await atoms('default');
      await atoms('off-example');
      const stored = (await engine.getPage('notes/excluded', { sourceId: 'default' }))!;
      const facts = await runFactsBackstop({ slug: stored.slug, type: stored.type, compiled_truth: stored.compiled_truth, frontmatter: stored.frontmatter } as never,
        { engine, sourceId: 'default', sessionId: 'sync:notes/excluded', source: 'sync:import', mode: 'inline' });
      expect(JSON.stringify(facts)).toContain('opted_out');
      expect(chats.filter(text => text.includes('canaryexcluded'))).toEqual([]);
    }, 60_000);

    test('a remote reader who is not the owner reads no private page and no atom made from one', async () => {
      const token = (await mintLegacyToken(engine, { name: 'guest-reader-example', scopes: ['read'], takesHolders: ['world'], sourceGrant: ['default', 'messages'] })).token;
      const auth = await new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine) }).verifyAccessToken(token);
      const read = async (tool: string, args: Record<string, unknown>) => JSON.stringify(await dispatchToolCall(engine, tool, args, { remote: true, sourceId: 'default', auth } as never));
      expect(await read('get_page', { slug: 'notes/health' })).toContain('canaryhealth');
      const atomSlugs = (await engine.executeRaw<{ slug: string }>("SELECT slug FROM pages WHERE type = 'atom'")).map(r => r.slug);
      for (const p of PAGES.filter(p => p.private)) {
        const seen = [await read('get_page', { slug: p.slug }), await read('search', { query: `${p.word} insight`, match: 'keyword', fields: 'full', limit: 50 }),
          await read('list_pages', { limit: 100 })];
        for (const slug of atomSlugs.filter(slug => slug.includes(p.word))) seen.push(await read('get_page', { slug }));
        expect(seen.map(text => text.includes(`The ${p.word} insight prose`) || text.includes(p.body.slice(0, 60)))).toEqual(seen.map(() => false));
      }
    }, 60_000);
  });
}
