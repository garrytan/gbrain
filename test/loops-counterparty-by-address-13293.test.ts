/**
 * #13293: a promise found in mail belongs to the person who has the mail address.
 *
 * The model returns a name and an address. The name was looked up first and one
 * hit ended the search, so of two contacts called Alex Example the first page
 * got both people's promises, and a stranger who signs "Robin" landed on the
 * card of the one Robin in the brain. The address decides now: it is matched
 * exactly, a name is read only when there is no address, and an address no page
 * has stays on the loop with no page.
 *
 * Contact pages come from the Google renderer; the chat transport is a stub.
 * Runs on PGLite and, with DATABASE_URL, on an isolated Postgres database.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { applyThreadLoopVerdict } from '../src/core/google/loop-detect.ts';
import { renderPersonPage } from '../src/core/google/google-render.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import type { ContactData, GmailThreadData } from '../src/core/google/types.ts';
import { importFromContent } from '../src/core/import-file.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { loopsOperations } from '../src/core/ops/loops.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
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
  let threads = 0;

  async function contactPage(data: ContactData, secondOfName = false): Promise<string> {
    const page = renderPersonPage(data, secondOfName)!;
    const slug = page.relPath.replace(/\.md$/, '');
    await importFromContent(engine, slug, page.markdown, { noEmbed: true, sourceId: SRC });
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
    await contactPage(contact('c5', 'Jamie Example', 'home@example.invalid'));
    await importFromContent(engine, 'people/morgan-example', '---\ntype: person\ntitle: Morgan Example\nemail: mo@example.invalid\n---\n\n# Morgan Example\n',
      { noEmbed: true, sourceId: SRC });
  }, 120_000);

  afterAll(async () => { __setChatTransportForTests(null); resetGateway(); await close?.(); });

  /** One thread with one promise; where its loop, its fact and its typed edge point. */
  async function promise(name: string, email: string, direction: 'owed_by_me' | 'owed_to_me' = 'owed_by_me') {
    const threadId = `thread-${++threads}`;
    const slug = `emails/${threadId}`;
    await engine.putPage(slug, { type: 'email', title: threadId, compiled_truth: `${PROMISE}\n`,
      frontmatter: { thread_id: threadId, date: '2026-09-20T10:00:00Z' }, effective_date: new Date('2026-09-20T10:00:00Z') }, { sourceId: SRC });
    __setChatTransportForTests(async (): Promise<ChatResult> => ({
      text: JSON.stringify({ commitments: [{ direction, text: `Send the contract of ${threadId}`, counterparty_name: name, counterparty_email: email, due_iso: null, quote: PROMISE }], decisions_pending: [] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
    }));
    expect(await runLoopsExtract(engine, { slug, sourceId: SRC })).toMatchObject({ status: 'extracted', commitments: 1 });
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
      expect(stranger).toMatchObject({ page: null, email, edges: [] });
      expect(stranger.fact).not.toBe(robin);
      expect(await cardThreads(robin)).not.toContain(stranger.threadId);
      const op = loopsOperations.find(o => o.name === 'open_loops')!;
      const out = await op.handler({ engine, config: { engine: engine.kind, embedding_disabled: true }, sourceId: SRC, remote: false, dryRun: false,
        logger: { info() {}, warn() {}, error() {} } } as unknown as OperationContext, { source_id: SRC, limit: 50 }) as { groups: Array<{ counterparty: string; loop_count: number }> };
      expect(out.groups.find(g => g.counterparty === email)).toMatchObject({ loop_count: 1 });
    }
  }, 60_000);

  test('without a usable address the name still finds the page', async () => {
    expect(await promise('Robin', '')).toMatchObject({ page: robin, email: null, fact: robin });
    expect(await promise('Robin Example', 'n/a')).toMatchObject({ page: robin, fact: robin });
  }, 60_000);

  test('the address is found in a hand-written page\'s email field, whatever name the mail carries', async () => {
    expect(await promise('M. from Accounts', 'Mo@Example.invalid')).toMatchObject({ page: 'people/morgan-example', fact: 'people/morgan-example' });
  }, 60_000);

  test('an address two people share names neither', async () => {
    expect(await promise('Casey Example', 'home@example.invalid')).toMatchObject({ page: null, email: 'home@example.invalid', edges: [] });
  }, 60_000);

  test('a mail that waits for a reply follows the same address', async () => {
    const thread: GmailThreadData = { threadId: 'waiting-globex', account: 'me@example.invalid', messages: [{
      id: 'm1', threadId: 'waiting-globex', from: `Alex Example <${ALEX_GLOBEX}>`, fromAddress: ALEX_GLOBEX, to: ['me@example.invalid'], cc: [],
      subject: 'Contract', bodyText: 'Can you send the contract?', dateIso: '2026-09-10T10:00:00Z', internalDateMs: Date.parse('2026-09-10T10:00:00Z'),
      labelIds: ['INBOX'], listUnsubscribe: false }] };
    await applyThreadLoopVerdict(engine, SRC, thread, new Set(['me@example.invalid']), null, new Date('2026-09-20T10:00:00Z'));
    expect(await engine.executeRaw(`SELECT counterparty_slug FROM open_loops WHERE source_id = $1 AND thread_id = 'waiting-globex'`, [SRC])).toEqual([{ counterparty_slug: globex }]);
  }, 60_000);
});
