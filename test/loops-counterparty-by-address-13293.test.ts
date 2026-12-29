/**
 * #13293: a promise found in mail belongs to the person who has the mail address.
 *
 * The model returns a name and an address. The name was looked up first and one
 * hit ended the search, so of two contacts called Alex Example the first page
 * got both people's promises, and a stranger who signs "Robin" landed on the
 * card of the one Robin in the brain. The address decides now: it is matched
 * exactly, and a page found by name counts only when it has no other address of
 * its own and the name is one person's.
 *
 * Contact pages come from the Google renderer; the chat transport is a stub.
 * Runs on PGLite and, with DATABASE_URL, on an isolated Postgres database.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { renderPersonPage } from '../src/core/google/google-render.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import type { ContactData, GmailThreadData } from '../src/core/google/types.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { loopsOperations } from '../src/core/ops/loops.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const SRC = 'mail';
const PROMISE = 'I will send you the signed contract by Friday.';
const ALEX_ACME = 'alex@acme.example.invalid';
const ALEX_GLOBEX = 'alex@globex.example.invalid';

const contact = (id: string, displayName: string, ...emails: string[]): ContactData =>
  ({ resourceName: `people/${id}`, displayName, emails, phones: [], groups: [], organization: null, title: null }) as unknown as ContactData;

for (const backend of testBackends()) describe(`[${backend}] the person a promise goes to`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  let acme: string;
  let globex: string;
  let robin: string;
  let jamie: string;
  let threads = 0;

  async function contactPage(data: ContactData, secondOfName = false): Promise<string> {
    const rendered = renderPersonPage(data, secondOfName)!;
    const slug = rendered.relPath.replace(/\.md$/, '');
    await importFromContent(engine, slug, rendered.markdown, { noEmbed: true, sourceId: SRC });
    return slug;
  }

  beforeAll(async () => {
    configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'sk-ant-test' } });
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"kind":"google"}'::jsonb)`, [SRC]);
    acme = await contactPage(contact('c1', 'Alex Example', ALEX_ACME));
    globex = await contactPage(contact('c2', 'Alex Example', ALEX_GLOBEX), true);
    robin = await contactPage(contact('c3', 'Robin Example', 'robin@acme.example.invalid'));
    await contactPage(contact('c4', 'Casey Example', 'home@example.invalid'));
    jamie = await contactPage(contact('c5', 'Jamie Example', 'home@example.invalid'));
    await page('people/morgan-example', 'type: person\ntitle: Morgan Example\nemail: mo@example.invalid');
  }, 120_000);

  afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await close?.(); });

  /** One thread with one promise; where its loop, its fact and its typed edge point. */
  async function promise(name: string, email: string, direction: 'owed_by_me' | 'owed_to_me' = 'owed_by_me', threadId = `thread-${++threads}`, reader = engine) {
    const slug = `emails/${threadId}`;
    await engine.putPage(slug, { type: 'email', title: threadId, compiled_truth: `${PROMISE}\n`,
      frontmatter: { thread_id: threadId, date: '2026-09-20T10:00:00Z' }, effective_date: new Date('2026-09-20T10:00:00Z') }, { sourceId: SRC });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: JSON.stringify({ commitments: [{ direction, text: `Send the contract of ${threadId}`, counterparty_name: name, counterparty_email: email, due_iso: null, quote: PROMISE }], decisions_pending: [] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    }));
    expect(await runLoopsExtract(reader, { slug, sourceId: SRC })).toMatchObject({ status: 'extracted', commitments: 1 });
    const [row] = await engine.executeRaw<{ page: string | null; email: string | null; fact: string | null }>(
      `SELECT l.counterparty_slug AS page, l.counterparty_email AS email, f.entity_slug AS fact
         FROM open_loops l JOIN facts f ON f.id = l.fact_id WHERE l.source_id = $1 AND l.thread_id = $2`, [SRC, threadId]);
    const edges = await engine.executeRaw<{ slug: string }>(
      `SELECT t.slug FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
        WHERE f.slug = $1 AND f.source_id = $2 AND l.link_source = 'google-loops'`, [slug, SRC]);
    return { ...row!, edges: edges.map(e => e.slug), threadId };
  }

  const cardThreads = async (slug: string): Promise<string> =>
    JSON.stringify((await buildEntityCard(engine, SRC, slug, { remote: false })).card?.open_threads ?? []);

  const page = (slug: string, front: string) =>
    importFromContent(engine, slug, `---\n${front}\n---\n\n# A synthetic page\n`, { noEmbed: true, sourceId: SRC });

  const waiting = async () => await loopsOperations.find(o => o.name === 'open_loops')!.handler(
    { engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: SRC, remote: false, dryRun: false,
      logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, { source_id: SRC, limit: 50 }) as {
    text: string; groups: Array<{ counterparty: string; loop_count: number }>; no_counterparty: { loops: Array<{ summary: string; counterparty_name?: string }> } | null };

  test('two contacts with one name each get the promise made to their address', async () => {
    for (const direction of ['owed_by_me', 'owed_to_me'] as const) {
      const second = await promise('Alex Example', ALEX_GLOBEX, direction);
      expect(second).toMatchObject({ page: globex, email: ALEX_GLOBEX, fact: globex, edges: [globex] });
      expect(await cardThreads(globex)).toContain(second.threadId);
      expect(await cardThreads(acme)).not.toContain(second.threadId);
      expect(await promise('Alex Example', ALEX_ACME, direction)).toMatchObject({ page: acme, fact: acme, edges: [acme] });
    }
  }, 60_000);

  test('a stranger with a known name is on nobody\'s card, and waiting lists the address', async () => {
    for (const [name, email] of [['Robin', 'robin@elsewhere.example.invalid'], ['Robin Example', 'robin.example@elsewhere.example.invalid']] as const) {
      const stranger = await promise(name, email);
      expect(stranger).toMatchObject({ page: null, email, fact: null, edges: [] });
      expect(await cardThreads(robin)).not.toContain(stranger.threadId);
      expect((await waiting()).groups.find(g => g.counterparty === email)).toMatchObject({ loop_count: 1 });
    }
  }, 60_000);

  test('without an address the name still finds the page, and a card without an address takes a name', async () => {
    expect(await promise('Robin', '')).toMatchObject({ page: robin, fact: robin });
    expect(await promise('Robin Example', 'n/a')).toMatchObject({ page: robin, fact: robin });
    await page('people/drew-example', 'type: person\ntitle: Drew Example');
    expect(await promise('Drew Example', 'drew@example.invalid')).toMatchObject({ page: 'people/drew-example', fact: 'people/drew-example' });
  }, 60_000);

  test('a first name from an address on no card is nobody\'s, also when the only card with that name has no address', async () => {
    await page('people/quinn-example', 'type: person\ntitle: Quinn Example\naliases: [Quinn]');
    expect(await promise('Quinn', 'quinn@elsewhere.example.invalid')).toMatchObject({ page: null, email: 'quinn@elsewhere.example.invalid', fact: null, edges: [] });
    expect(await promise('Quinn', '')).toMatchObject({ page: 'people/quinn-example' });
    expect(await promise('people/quinn-example', 'quinn@elsewhere.example.invalid')).toMatchObject({ page: 'people/quinn-example' });
    await contactPage({ ...contact('c9', 'Avery'), phones: ['+1-555-0100'] } as ContactData);
    expect(await promise('Avery', 'avery@elsewhere.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/zhang-example', 'type: person\ntitle: 张例');
    expect(await promise('张例', 'zhang@elsewhere.example.invalid')).toMatchObject({ page: 'people/zhang-example' });
    await page('companies/widget-co', 'type: company\ntitle: Widgetco');
    expect(await promise('Widgetco', 'billing@widget-co.example.invalid')).toMatchObject({ page: 'companies/widget-co' });
  }, 60_000);

  test('without an address, a name two people share names neither', async () => {
    const loop = await promise('Alex Example', '');
    expect(loop).toMatchObject({ page: null, fact: null, edges: [] });
    for (const slug of [acme, globex]) expect(await cardThreads(slug)).not.toContain(loop.threadId);
  }, 60_000);

  test('an address several pages carry goes to the one with the name, and one contact saved twice is one person', async () => {
    expect(await promise('Jamie Example', 'home@example.invalid')).toMatchObject({ page: jamie, fact: jamie });
    expect(await promise('The Household', 'home@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/sam-one', 'type: person\ntitle: Sam Example\nemail: sam@example.invalid');
    await page('people/sam-two', 'type: person\ntitle: Sam Example\nemail: sam@example.invalid');
    expect(await promise('Sam Example', 'sam@example.invalid')).toMatchObject({ page: 'people/sam-one' });
    expect(await promise('Sam Example', '')).toMatchObject({ page: expect.stringMatching(/^people\/sam-/) });
  }, 60_000);

  test('an address written with a name is read as the address, and two addresses are nobody\'s', async () => {
    expect(await promise('Robin', `Alex Example <${ALEX_GLOBEX}>`)).toMatchObject({ page: globex, fact: globex });
    expect(await promise('Robin Example', `${ALEX_ACME}, robin@acme.example.invalid`)).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a person on no page keeps the address', async () => {
    expect(await promise('New Person', 'new@example.invalid')).toMatchObject({ page: null, email: 'new@example.invalid', fact: null, edges: [] });
  }, 60_000);

  test('a private contact\'s page is named to its owner and not to a remote reader', async () => {
    await page('people/private-zed', 'type: person\ntitle: Private Zed\nemail: zed@example.invalid\nvisibility: private');
    const loop = await promise('Accounts', 'zed@example.invalid', 'owed_to_me');
    expect(loop).toMatchObject({ page: 'people/private-zed' });
    const call = async (tool: string, params: Record<string, unknown>, remote = true): Promise<string> => {
      const auth = { token: 't', clientId: 'reader', scopes: ['read'], sourceId: SRC, allowedSources: [SRC] } as unknown as AuthInfo;
      const result = await dispatchToolCall(engine, tool, params, remote ? { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] } : { remote: false, sourceId: SRC });
      return result.content.map(c => ('text' in c ? c.text : '')).join('\n');
    };
    for (const params of [{ limit: 50 }, { group_by: 'none' }]) {
      expect(await call('open_loops', params, false)).toContain('people/private-zed');
      const seen = await call('open_loops', params);
      expect(seen).not.toContain('private-zed');
      expect(seen).toContain('zed@example.invalid');
      expect(seen).toContain(robin);
      expect(await call('open_loops', { ...params, counterparty: 'people/private-zed' })).not.toContain(loop.threadId);
      expect(await call('open_loops', { ...params, counterparty: 'zed@example.invalid' })).toContain(loop.threadId);
    }
    await page('people/gone-contact', 'type: person\ntitle: Gone Contact\nemail: gone@example.invalid\nvisibility: private');
    expect(await promise('Accounts', 'gone@example.invalid', 'owed_to_me')).toMatchObject({ page: 'people/gone-contact' });
    expect((await runPhaseLearningDerive(engine, { runId: crypto.randomUUID(), dryRun: false })).status).toBe('ok');
    const learned = { since: '2026-01-01T00:00:00Z', limit: 100 };
    expect(await call('learned', learned, false)).toContain('people/private-zed');
    expect(await call('learned', learned)).not.toContain('private-zed');
    expect(await call('learned', learned)).toContain('"subject":"people/alex-example"');
    await engine.executeRaw(`DELETE FROM pages WHERE source_id = $1 AND slug = 'people/gone-contact'`, [SRC]);
    for (const [tool, params] of [['open_loops', { limit: 50 }], ['open_loops', { group_by: 'none' }], ['learned', learned]] as const) {
      expect(await call(tool, params, false)).toContain('gone-contact');
      expect(await call(tool, params)).not.toContain('gone-contact');
    }
  }, 60_000);
});
