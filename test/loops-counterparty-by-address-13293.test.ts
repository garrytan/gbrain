/**
 * #13293: a promise found in mail belongs to the person who has the mail address.
 *
 * The model returns a name and an address. The name was looked up first and one
 * hit ended the search, so of two contacts called Alex Example the first page
 * got both people's promises, and a stranger who signs "Robin" landed on the
 * card of the one Robin in the brain. The address decides now: it is matched
 * exactly, a name is read only when there is no address and only one person has
 * it, and a promise nobody matches keeps the address or the name it was given.
 *
 * Contact pages come from the Google renderer; the chat transport is a stub.
 * Runs on PGLite and, with DATABASE_URL, on an isolated Postgres database.
 * Synthetic data only.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { renderWaitingSummary } from '../src/commands/loops.ts';
import { __setChatTransportForTests, configureGateway, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { applyThreadLoopVerdict } from '../src/core/google/loop-detect.ts';
import { renderPersonPage } from '../src/core/google/google-render.ts';
import { runLoopsExtract } from '../src/core/google/loops-extract.ts';
import type { ContactData, GmailThreadData } from '../src/core/google/types.ts';
import { linkGoogleContacts } from '../src/core/google/contact-identity.ts';
import { entityPagesOf } from '../src/core/entities/duplicates.ts';
import { decisionId } from '../src/core/entities/identity-decisions.ts';
import { linkEntityIdentity } from '../src/core/entity-identity.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { runPhaseLearningDerive } from '../src/core/learning/derive.ts';
import type { LearnedView } from '../src/core/learning/read.ts';
import type { IdentityDecision } from '../src/core/engine-sql/identity-decisions.ts';
import type { AuthInfo, OperationContext } from '../src/core/ops/contract.ts';
import { closeOpenLoop, setLoopOwnerOnly, upsertOpenLoop } from '../src/core/loops/loops-store.ts';
import { loopsOperations } from '../src/core/ops/loops.ts';
import { buildEntityCard } from '../src/core/verbs/entity-card.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { sourceOpenTo } from '../src/core/ops/context.ts';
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
    await contactPage(contact('c5', 'Jamie Example', 'home@example.invalid'));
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

  test('without a usable address the name still finds the page', async () => {
    expect(await promise('Robin', '')).toMatchObject({ page: robin, email: null, fact: robin });
    expect(await promise('Robin Example', 'n/a')).toMatchObject({ page: robin, email: null, fact: robin });
  }, 60_000);

  test('without an address, a name two people share names neither, and waiting shows the name', async () => {
    for (const name of ['Alex Example', 'ALEX  Example', 'Alex Example.', 'Alex-Example', 'alex_example', 'Alexx Example', 'Alex']) {
      const loop = await promise(name, '');
      expect(loop).toMatchObject({ page: null, email: null, fact: null, edges: [] });
      for (const slug of [acme, globex]) expect(await cardThreads(slug)).not.toContain(loop.threadId);
      const out = await waiting();
      expect(out.no_counterparty!.loops.find(l => l.summary.endsWith(` ${loop.threadId}`))).toMatchObject({ counterparty_name: name });
      const line = `Send the contract of ${loop.threadId} (name given: ${name})`;
      expect(out.text).toContain(line);
      expect(renderWaitingSummary({ ...out, text: undefined } as unknown as Parameters<typeof renderWaitingSummary>[0])).toContain(line);
    }
  }, 60_000);

  test('two addresses are both kept and match nobody', async () => {
    const both = `${ALEX_ACME}, robin@acme.example.invalid`;
    expect(await promise('Robin Example', both)).toMatchObject({ page: null, email: both, fact: null, edges: [] });
  }, 60_000);

  test('an address written with a name is read as the address', async () => {
    expect(await promise('Robin', 'Robin <robin@elsewhere.example.invalid>')).toMatchObject({ page: null, email: 'robin@elsewhere.example.invalid', fact: null, edges: [] });
    expect(await promise('Robin', `Alex Example <${ALEX_GLOBEX}>`)).toMatchObject({ page: globex, email: ALEX_GLOBEX, fact: globex });
  }, 60_000);

  test('a name two people spell differently is shared too', async () => {
    await page('people/jean-luc-example', 'type: person\ntitle: Jean-Luc Example');
    expect(await promise('Jean Luc Example', '')).toMatchObject({ page: 'people/jean-luc-example' });
    await page('people/jean-luc-example-2', 'type: person\ntitle: Jean Luc Example');
    expect(await promise('Jean Luc Example', '')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('the one address in the text is taken wherever it stands, and two are nobody\'s', async () => {
    const rose = 'people/rose-example';
    await page(rose, 'type: person\ntitle: Rose Example\nemail: rose@example.invalid');
    for (const email of ['"rose@example.invalid"', 'mailto:rose@example.invalid', '"Robin <unknown>" <rose@example.invalid>']) {
      expect(await promise('Robin', email)).toMatchObject({ page: rose, email: 'rose@example.invalid', fact: rose, edges: [rose] });
    }
    expect(await promise('Robin', `Hidden Name <${ALEX_ACME}>, Robin <robin@acme.example.invalid>`))
      .toMatchObject({ page: null, email: `${ALEX_ACME}, robin@acme.example.invalid`, fact: null, edges: [] });
  }, 60_000);

  test('an apostrophe is part of the address', async () => {
    await page('people/oneil-example', "type: person\ntitle: O Neil Example\nemail: o'neil@example.invalid");
    await page('people/neil-example', 'type: person\ntitle: Neil Example\nemail: neil@example.invalid');
    expect(await promise('Neil', "o'neil@example.invalid")).toMatchObject({ page: 'people/oneil-example', fact: 'people/oneil-example' });
    expect(await promise('Neil', "d'neil@example.invalid")).toMatchObject({ page: null, email: "d'neil@example.invalid", fact: null, edges: [] });
    expect(await promise('Neil', "'neil@example.invalid'")).toMatchObject({ page: 'people/neil-example', email: 'neil@example.invalid' });
  }, 60_000);

  test('a slug the fact writer would read as another page gets the loop, and the fact goes to nobody', async () => {
    await page('people/under.score', 'type: person\ntitle: Dotted Example\nemail: dotted@example.invalid');
    await page('people/under-score', 'type: person\ntitle: Dashed Example');
    expect(await promise('Dotted Example', 'dotted@example.invalid')).toMatchObject({ page: 'people/under.score', fact: null, edges: ['people/under.score'] });
  }, 60_000);

  test('a page whose address or slug only looks like the one given gets neither the loop nor the fact', async () => {
    await page('people/quinn-example', 'type: person\ntitle: Quinn Example\naliases: [a_b@example.invalid]');
    await page('people/stranger-example-invalid', 'type: person\ntitle: Drew Example');
    for (const email of ['a-b@example.invalid', 'stranger@example.invalid']) {
      expect(await promise('New Person', email)).toMatchObject({ page: null, email, fact: null, edges: [] });
    }
  }, 60_000);

  test('capital letters in a page\'s own address do not hide it, and count for a tie', async () => {
    await page('people/taylor-example', 'type: person\ntitle: Taylor Example\nemails: [Taylor@Example.invalid, " Tay.Other@Example.invalid "]');
    expect(await promise('Taylor Example', 'taylor@example.invalid')).toMatchObject({ page: 'people/taylor-example', fact: 'people/taylor-example' });
    expect(await promise('', 'tay.other@example.invalid')).toMatchObject({ page: 'people/taylor-example', fact: 'people/taylor-example' });
    await page('people/other-example', 'type: person\ntitle: Other Example\nemail: taylor@example.invalid');
    expect(await promise('Taylor Example', 'taylor@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a page of a type the pack does not list is found, and a note with the same address does not compete with a person', async () => {
    await page('people/vic-example', 'type: vendor-contact\ntitle: Vic Example\naliases: [vic@example.invalid]');
    expect(await promise('Vic Example', 'vic@example.invalid')).toMatchObject({ page: 'people/vic-example', fact: 'people/vic-example' });
    await page('people/vic-second', 'type: person\ntitle: Vic Second\nemail: vic@example.invalid');
    expect(await promise('Vic Example', 'vic@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/retired-wren', 'type: person\ntitle: Retired Wren\nemail: wren@example.invalid\ncanonical: false');
    await page('spare/wren', 'type: vendor-contact\ntitle: Wren Example\naliases: [wren@example.invalid]');
    expect(await promise('Wren Example', 'wren@example.invalid')).toMatchObject({ page: 'spare/wren', fact: 'spare/wren' });
    await page('notes/call-with-morgan', 'type: note\ntitle: Call with Morgan\nemail: mo@example.invalid');
    expect(await promise('Morgan', 'mo@example.invalid')).toMatchObject({ page: 'people/morgan-example', fact: 'people/morgan-example' });
  }, 60_000);

  test('many merged pages in front of two people with one address do not hide the second', async () => {
    for (let i = 0; i < 12; i++) await page(`people/a-merged-${i}`, `type: person\ntitle: Merged ${i}\nemail: desk@example.invalid\nmerged_into: people/desk-one`);
    await page('people/desk-one', 'type: person\ntitle: Desk One\nemail: desk@example.invalid');
    expect(await promise('Desk', 'desk@example.invalid')).toMatchObject({ page: 'people/desk-one', fact: 'people/desk-one' });
    await page('people/desk-two', 'type: person\ntitle: Desk Two\nemail: desk@example.invalid');
    expect(await promise('Desk', 'desk@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a private contact\'s page is named to its owner and not to a remote reader', async () => {
    await page('people/private-zed', 'type: person\ntitle: Private Zed\nemail: zed@example.invalid\nvisibility: private');
    await promise('Robin', '');
    const loop = await promise('Accounts', 'zed@example.invalid', 'owed_to_me');
    expect(loop).toMatchObject({ page: 'people/private-zed', fact: 'people/private-zed' });
    expect((await runPhaseLearningDerive(engine, { runId: crypto.randomUUID(), dryRun: false })).status).toBe('ok');
    let granted = [SRC];
    const blocks = async (tool: string, params: Record<string, unknown>, remote = true): Promise<string[]> => {
      const auth = { token: 't', clientId: 'reader', scopes: ['read'], sourceId: SRC, allowedSources: granted } as unknown as AuthInfo;
      const result = await dispatchToolCall(engine, tool, params, remote ? { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] } : { remote: false, sourceId: SRC });
      return result.content.map(c => ('text' in c ? c.text : ''));
    };
    const call = async (...args: Parameters<typeof blocks>) => (await blocks(...args)).join('\n');
    const json = async <T>(...args: Parameters<typeof blocks>) => JSON.parse((await blocks(...args))[0]!) as T;
    for (const params of [{ limit: 50 }, { group_by: 'none' }]) {
      expect(await call('open_loops', params, false)).toContain('people/private-zed');
      const seen = await call('open_loops', params);
      expect(seen).not.toContain('private-zed');
      expect(seen).toContain('zed@example.invalid');
      expect(seen).toContain(robin);
      expect((await json<{ count: number }>('open_loops', { ...params, counterparty: 'people/private-zed' })).count).toBe(0);
      expect((await json<{ count: number }>('open_loops', { ...params, counterparty: 'zed@example.invalid' })).count).toBe(1);
    }
    const learned = async (remote: boolean) => (await json<LearnedView>('learned', { since: '2026-01-01T00:00:00Z', limit: 100 }, remote)).items.find(i => i.text.endsWith(loop.threadId))!;
    expect(await learned(true)).toMatchObject({ kind: 'promise_found', subject: null });
    expect(await learned(false)).toMatchObject({ kind: 'promise_found', subject: 'people/private-zed' });
    for (const [tool, params] of [['recall', { query: loop.threadId }], ['entity', { name: 'zed@example.invalid' }], ['get_links', { slug: `emails/${loop.threadId}` }],
      ['get_page', { slug: `emails/${loop.threadId}` }], ['search', { query: loop.threadId }], ['whois', { query: 'zed@example.invalid' }], ['context_pack', { entities: ['zed@example.invalid'] }], ['delta', { since: '2026-01-01T00:00:00Z' }]] as const) {
      const seen = await call(tool, params);
      expect(`${tool}: ${seen}`).not.toContain('private-zed');
      expect(`${tool}: ${seen}`).not.toMatch(/unknown_tool|invalid_params/);
    }
    const hidden = await promise('Hidden Name Example', '');
    expect(await call('open_loops', { group_by: 'none' }, false)).toContain('Hidden Name Example');
    expect(await call('open_loops', { group_by: 'none' })).toContain(`Send the contract of ${hidden.threadId}`);
    expect(await call('open_loops', { group_by: 'none' })).not.toContain('Hidden Name Example');
    await engine.putPage('people/private-zed', { type: 'person', title: 'Zed In Public', compiled_truth: 'A synthetic page.' }, { sourceId: 'default' });
    await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, counterparty_source_id, summary, detector, status, last_activity_at)
      SELECT $1, 'bulk-' || i, 'commitment_owed_by_me', 'people/private-zed', CASE WHEN i = 0 THEN 'default' ELSE $1 END, 'bulk ' || i, 'llm_extract', 'open', now() + (i || ' minutes')::interval
        FROM generate_series(0, 501) i`, [SRC]);
    const inDefault = { group_by: 'none', counterparty: 'people/private-zed' };
    expect((await json<{ count: number }>('open_loops', inDefault)).count).toBe(0);
    await engine.executeRaw(`UPDATE open_loops SET counterparty_source_id = 'default' WHERE id = (SELECT id FROM open_loops WHERE summary LIKE $1)`, [`%${loop.threadId}`]);
    expect(await learned(true)).toMatchObject({ subject: null });
    expect(await call('open_loops', { group_by: 'none' })).not.toContain('private-zed');
    granted = [SRC, 'default', 'second-13293'];
    expect(await learned(true)).toMatchObject({ subject: 'people/private-zed' });
    await engine.executeRaw(`UPDATE open_loops SET counterparty_source_id = $2 WHERE id = (SELECT id FROM open_loops WHERE summary LIKE $1)`, [`%${loop.threadId}`, SRC]);
    const named = await json<{ count: number; truncated: boolean; loops: Array<{ summary: string }> }>('open_loops', { group_by: 'none', counterparty: 'people/private-zed' });
    expect(named).toMatchObject({ count: 1, truncated: false, loops: [{ summary: 'bulk 0' }] });
    await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('second-13293', 'Second')`);
    await engine.putPage('people/private-zed', { type: 'person', title: 'Zed Again', compiled_truth: 'A synthetic page.' }, { sourceId: 'second-13293' });
    await engine.executeRaw(`UPDATE open_loops SET counterparty_source_id = 'second-13293' WHERE dedup_key = 'bulk-1'`);
    await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, counterparty_source_id, summary, detector, status, last_activity_at)
      VALUES ($1, 'bulk-502', 'commitment_owed_by_me', 'people/private-zed', $1, 'bulk 502', 'llm_extract', 'open', now() + interval '502 minutes')`, [SRC]);
    expect(await json('open_loops', { group_by: 'none', counterparty: 'people/private-zed' })).toMatchObject({ count: 2, truncated: false, loops: [{ summary: 'bulk 1' }, { summary: 'bulk 0' }] });
    await engine.executeRaw(`DELETE FROM pages WHERE source_id = 'second-13293'`);
    await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key LIKE 'bulk-%'`);
    await engine.updateSlug('people/private-zed', 'people/private-zed-renamed', { sourceId: SRC });
    for (const counterparty of ['people/private-zed', 'people/private-zed-renamed', undefined]) {
      expect(await call('open_loops', { group_by: 'none', ...(counterparty ? { counterparty } : {}) })).not.toContain('private-zed');
      expect(await call('learned', { since: '2026-01-01T00:00:00Z', limit: 100 })).not.toContain('private-zed');
    }
  }, 60_000);

  test('a thread whose next address is on no page leaves the first person', async () => {
    const first = await promise('Alex Example', ALEX_ACME);
    expect(await promise('Alex Example', ALEX_ACME.toUpperCase(), 'owed_by_me', first.threadId)).toMatchObject({ page: acme });
    expect(await promise('Alex Example', 'alex@elsewhere.example.invalid', 'owed_by_me', first.threadId)).toMatchObject({ page: null, email: 'alex@elsewhere.example.invalid', fact: null, edges: [] });
    expect(await promise('Alex Example', ALEX_GLOBEX, 'owed_by_me', first.threadId)).toMatchObject({ page: globex, fact: globex, edges: [globex] });
    await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, summary, detector, thread_id, evidence)
      VALUES ($1, $4, 'commitment_owed_by_me', $2, 'A second promise', 'llm_extract', $3, '[]'::jsonb)`, [SRC, globex, first.threadId, `${first.threadId}:second`]);
    expect((await promise('Alex Example', ALEX_ACME, 'owed_by_me', first.threadId)).edges.sort()).toEqual([acme, globex].sort());
    await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key = $1`, [`${first.threadId}:second`]);
  }, 60_000);

  test('a read that is overtaken before it writes its link leaves no link behind', async () => {
    const threadId = `thread-${++threads}`;
    let overtaken = false;
    const slow = new Proxy(engine, { get(target, name) {
      const member = Reflect.get(target, name, target);
      if (typeof member !== 'function') return member;
      if (name !== 'transaction' && name !== 'addLink') return member.bind(target);
      return async (...args: unknown[]) => {
        if (!overtaken && (await engine.executeRaw(`SELECT 1 FROM open_loops WHERE thread_id = $1`, [threadId])).length) {
          overtaken = true;
          expect(await promise('Alex Example', ALEX_GLOBEX, 'owed_by_me', threadId)).toMatchObject({ page: globex, edges: [globex] });
        }
        return member.apply(target, args);
      };
    } });
    expect(await promise('Alex Example', ALEX_ACME, 'owed_by_me', threadId, slow)).toMatchObject({ page: globex, edges: [globex] });
    expect(overtaken).toBe(true);
  }, 60_000);

  test('a later mail that gives only a name replaces the whole person', async () => {
    const { threadId } = await promise('Alex Example', ALEX_ACME);
    expect(await promise('Robin', '', 'owed_by_me', threadId)).toMatchObject({ page: robin, email: null, fact: robin, edges: [robin] });
    expect(await promise('Alex Example', '', 'owed_by_me', threadId)).toMatchObject({ page: null, email: null, fact: null, edges: [] });
    expect((await waiting()).no_counterparty!.loops.find(l => l.summary.endsWith(` ${threadId}`))).toMatchObject({ counterparty_name: 'Alex Example' });
    await promise('Robin', 'robin@acme.example.invalid', 'owed_by_me', threadId);
    expect(await promise('Robin', '', 'owed_by_me', threadId)).toMatchObject({ page: robin, email: 'robin@acme.example.invalid' });
    expect(await promise('', '', 'owed_by_me', threadId)).toMatchObject({ page: robin, email: 'robin@acme.example.invalid' });
  }, 60_000);

  test('a save that fails leaves the loop with the person it had', async () => {
    const loop = { sourceId: SRC, dedupKey: 'thread:whole-13293:unanswered_inbound', loopType: 'unanswered_inbound' as const, summary: 'Reply owed', evidence: [], detector: 'deterministic_thread' as const, lastActivityAt: '2026-09-20T10:00:00Z' };
    await upsertOpenLoop(engine, { ...loop, counterpartySlug: acme, counterpartySourceId: SRC, counterpartyEmail: ALEX_ACME });
    const { upsertOpenLoop: upsert, executeRaw } = engine;
    const fail = () => Promise.reject(new Error('forced failure'));
    for (const breakIt of [() => { engine.upsertOpenLoop = fail; },
      () => { engine.executeRaw = function (this: BrainEngine, ...args: Parameters<BrainEngine['executeRaw']>) { return /^\s*UPDATE open_loops SET counterparty_slug/.test(args[0]) ? fail() : executeRaw.apply(this, args); } as BrainEngine['executeRaw']; }]) {
      breakIt();
      try { await expect(upsertOpenLoop(engine, { ...loop, summary: 'Changed', counterpartyEmail: 'alex@elsewhere.example.invalid', lastActivityAt: '2026-09-21T10:00:00Z' })).rejects.toThrow('forced failure'); }
      finally { engine.upsertOpenLoop = upsert; engine.executeRaw = executeRaw; }
      expect(await engine.executeRaw(`SELECT summary, counterparty_slug, counterparty_email FROM open_loops WHERE dedup_key = $1`, [loop.dedupKey]))
        .toEqual([{ summary: 'Reply owed', counterparty_slug: acme, counterparty_email: ALEX_ACME }]);
    }
  }, 60_000);

  test('a page path that looks like an address is filtered like any other', async () => {
    const slug = 'people/contact@example.invalid';
    for (const sourceId of [SRC, 'default']) await engine.putPage(slug, { type: 'person', title: `Contact ${sourceId}`, compiled_truth: 'A synthetic page.', frontmatter: sourceId === SRC ? { visibility: 'private' } : {} }, { sourceId });
    await engine.executeRaw(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, counterparty_source_id, summary, detector, status, last_activity_at)
      SELECT $1, 'at-' || i, 'commitment_owed_by_me', $2, CASE WHEN i = 0 THEN 'default' ELSE $1 END, 'at ' || i, 'llm_extract', 'open', now() + (i || ' minutes')::interval FROM generate_series(0, 501) i`, [SRC, slug]);
    const auth = { token: 't', clientId: 'reader', scopes: ['read'], sourceId: SRC, allowedSources: [SRC, 'default'] } as unknown as AuthInfo;
    const result = await dispatchToolCall(engine, 'open_loops', { group_by: 'none', counterparty: slug }, { remote: true, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] });
    expect(JSON.parse((result.content[0] as { text: string }).text)).toMatchObject({ count: 1, truncated: false, loops: [{ summary: 'at 0' }] });
    await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key LIKE 'at-%'`);
  }, 60_000);

  test('a loop the owner hid stays hidden when a reader asks for its person', async () => {
    const slug = 'people/shown-example';
    await engine.putPage(slug, { type: 'person', title: 'Shown Example', compiled_truth: 'A synthetic page.', frontmatter: {} }, { sourceId: SRC });
    const rows = await engine.executeRaw<{ id: number; summary: string }>(`INSERT INTO open_loops (source_id, dedup_key, loop_type, counterparty_slug, counterparty_source_id, counterparty_email, summary, detector, status, last_activity_at)
      SELECT $1, 'hid-' || i, 'commitment_owed_by_me', $2, $1, 'shown@example.invalid', 'hid ' || i, 'llm_extract', 'open', now() FROM generate_series(0, 1) i RETURNING id, summary`, [SRC, slug]);
    expect(await setLoopOwnerOnly(engine, rows.find(r => r.summary === 'hid 0')!.id, true)).toBe(true);
    const auth = { token: 't', clientId: 'reader', scopes: ['read'], sourceId: SRC, allowedSources: [SRC] } as unknown as AuthInfo;
    for (const counterparty of [slug, 'shown@example.invalid']) for (const [remote, count] of [[true, 1], [false, 2]] as const) {
      const result = await dispatchToolCall(engine, 'open_loops', { group_by: 'none', counterparty }, remote ? { remote, transport: 'http', auth, sourceId: SRC, takesHoldersAllowList: ['world'] } : { remote, sourceId: SRC });
      const found = JSON.parse((result.content[0] as { text: string }).text) as { count: number; loops: Array<{ summary: string }> };
      expect(found.count).toBe(count);
      expect(found.loops.some(l => l.summary === 'hid 0')).toBe(!remote);
    }
    await engine.executeRaw(`DELETE FROM open_loops WHERE dedup_key LIKE 'hid-%'`);
  }, 60_000);

  test('an address the parser cannot take apart is kept and names nobody', async () => {
    for (const email of ['"other person"@example.invalid', '"robin@acme.example.invalid"@example.invalid', "'robin@acme.example.invalid"]) {
      expect(await promise('Robin', email)).toMatchObject({ page: null, email, fact: null, edges: [] });
    }
    for (const email of ['"Robin, Sales" <robin@acme.example.invalid>', '"robin@acme.example.invalid"']) expect(await promise('Robin', email)).toMatchObject({ page: robin, email: 'robin@acme.example.invalid' });
  }, 60_000);

  test('a name two people share is shared without its accents too', async () => {
    for (const slug of ['people/renee-example', 'people/renee-example-2']) await page(slug, 'type: person\ntitle: Renée Example');
    for (const name of ['Renée Example', 'Renee Example']) expect(await promise(name, '')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a loop closed by hand keeps its person when an old mail from another address is read again', async () => {
    const loop = { sourceId: SRC, dedupKey: 'thread:kept-13293:unanswered_inbound', loopType: 'unanswered_inbound' as const, summary: 'Reply owed', evidence: [], detector: 'deterministic_thread' as const, lastActivityAt: '2026-09-20T10:00:00Z' };
    const { id } = await upsertOpenLoop(engine, { ...loop, counterpartySlug: acme, counterpartySourceId: SRC, counterpartyEmail: ALEX_ACME });
    await closeOpenLoop(engine, SRC, id, 'done', 'manual');
    const read = () => engine.executeRaw(`SELECT counterparty_slug, counterparty_email, status FROM open_loops WHERE dedup_key = $1`, [loop.dedupKey]);
    const next = { ...loop, counterpartyEmail: 'alex@elsewhere.example.invalid' };
    expect((await upsertOpenLoop(engine, next)).applied).toBe(false);
    expect(await read()).toEqual([{ counterparty_slug: acme, counterparty_email: ALEX_ACME, status: 'done' }]);
    expect((await upsertOpenLoop(engine, { ...next, lastActivityAt: '2026-09-21T10:00:00Z' })).applied).toBe(true);
    expect(await read()).toEqual([{ counterparty_slug: null, counterparty_email: next.counterpartyEmail, status: 'open' }]);
  }, 60_000);

  test('two contacts titled alike stay two when the mail leaves out the punctuation', async () => {
    await contactPage(contact('c6', "D'Arcy Example", 'one@acme.example.invalid'));
    expect(await promise('D Arcy Example', '')).toMatchObject({ page: 'people/d-arcy-example' });
    await contactPage(contact('c7', "D'Arcy Example", 'two@globex.example.invalid'), true);
    expect(await promise('D Arcy Example', '')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a passing database error while the person is looked up retries the job', async () => {
    const read = engine.executeRaw as (...args: unknown[]) => Promise<unknown[]>;
    let failed = 0;
    engine.executeRaw = async function (this: unknown, ...args: unknown[]) {
      if (!failed && ((args[1] ?? []) as unknown[]).some(p => JSON.stringify(p)?.includes('mo@example.invalid'))) {
        failed++;
        throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
      }
      return read.apply(this, args);
    } as typeof engine.executeRaw;
    let reason: unknown;
    try { await promise('Morgan', 'mo@example.invalid'); } catch (err) { reason = (err as { reason?: unknown }).reason ?? String(err); }
    finally { engine.executeRaw = read as typeof engine.executeRaw; }
    expect({ failed, reason }).toEqual({ failed: 1, reason: 'fact_transient' });
  }, 60_000);

  test('the address is found in a hand-written page\'s email field, whatever name the mail carries', async () => {
    expect(await promise('M. from Accounts', 'Mo@Example.invalid')).toMatchObject({ page: 'people/morgan-example', fact: 'people/morgan-example' });
  }, 60_000);

  test('an address two people share names neither, whatever a third page in another source says', async () => {
    await engine.executeRaw(`INSERT INTO page_aliases (source_id, alias_norm, slug) VALUES ('default', 'home@example.invalid', 'people/third-example')`);
    await engine.putPage('people/third-example', { type: 'person', title: 'Third Example', compiled_truth: 'A synthetic page.' }, { sourceId: 'default' });
    expect(await promise('Casey Example', 'home@example.invalid')).toMatchObject({ page: null, email: 'home@example.invalid', fact: null, edges: [] });
  }, 60_000);

  test('a mail that waits for a reply follows the same address', async () => {
    const thread: GmailThreadData = { threadId: 'waiting-globex', account: 'me@example.invalid', messages: [{
      id: 'm1', threadId: 'waiting-globex', from: `Alex Example <${ALEX_GLOBEX}>`, fromAddress: ALEX_GLOBEX, to: ['me@example.invalid'], cc: [],
      subject: 'Contract', bodyText: 'Can you send the contract?', dateIso: '2026-09-10T10:00:00Z', internalDateMs: Date.parse('2026-09-10T10:00:00Z'),
      labelIds: ['INBOX'], listUnsubscribe: false }] };
    await applyThreadLoopVerdict(engine, SRC, thread, new Set(['me@example.invalid']), null, new Date('2026-09-20T10:00:00Z'));
    expect(await engine.executeRaw(`SELECT counterparty_slug FROM open_loops WHERE source_id = $1 AND thread_id = 'waiting-globex'`, [SRC])).toEqual([{ counterparty_slug: globex }]);
    const next = { ...thread.messages[0]!, id: 'm2', from: 'Alex Example <alex@elsewhere.example.invalid>', fromAddress: 'alex@elsewhere.example.invalid', dateIso: '2026-09-12T10:00:00Z', internalDateMs: Date.parse('2026-09-12T10:00:00Z') };
    await applyThreadLoopVerdict(engine, SRC, { ...thread, messages: [...thread.messages, next] }, new Set(['me@example.invalid']), null, new Date('2026-09-20T10:00:00Z'));
    expect(await engine.executeRaw(`SELECT counterparty_slug, counterparty_source_id, counterparty_email FROM open_loops WHERE source_id = $1 AND thread_id = 'waiting-globex'`, [SRC]))
      .toEqual([{ counterparty_slug: null, counterparty_source_id: null, counterparty_email: 'alex@elsewhere.example.invalid' }]);
  }, 60_000);

  const person = (slug: string, title: string, front: Record<string, unknown> = {}) =>
    engine.putPage(slug, { type: 'person', title, compiled_truth: 'A synthetic page.', frontmatter: front }, { sourceId: 'default' });
  const twice = async (id: string, name: string, email: string, second = name) =>
    [await contactPage(contact(id, name, email)), await contactPage(contact(`${id}-again`, second, email), true)] as const;
  const decide = (decision: Pick<IdentityDecision, 'verdict' | 'members'> & Partial<IdentityDecision>) =>
    engine.applyIdentityDecisions({ upsert: [{ decision_id: decisionId(decision.members), group_id: null, entity_id: null, canonical: null,
      decided_by: 'owner', origin: 'database', home_source_id: null, git_blob: null, ...decision }] });
  const recordDifferent = (...slugs: Array<[source_id: string, slug: string]>) =>
    decide({ verdict: 'different', members: slugs.map(([source_id, slug]) => ({ source_id, slug })) });

  test('two contacts linked to one person page are one person', async () => {
    const email = 'pat@acme.example.invalid';
    await person('people/pat-of-acme', 'Pat Example', { email });
    const [first] = await twice('pat', 'Pat Example', email);
    expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 2 });
    for (const given of [email, '']) expect(await promise('Pat Example', given)).toMatchObject({ page: 'people/pat-of-acme', fact: first, edges: ['people/pat-of-acme'] });
  }, 60_000);

  test('one contact saved twice under one name and address is one person', async () => {
    const email = 'sam@acme.example.invalid';
    const [first] = await twice('sam', 'Sam Example', email);
    for (const given of [email, '']) expect(await promise('Sam Example', given)).toMatchObject({ page: first, fact: first, edges: [first] });
    await contactPage(contact('sam-other', 'Sam Example', 'sam@globex.example.invalid'), true);
    expect(await promise('Sam Example', email)).toMatchObject({ page: first, fact: first });
    expect(await promise('Sam Example', '')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('pages with one address that the owner confirmed as one person are one, whatever their names', async () => {
    const email = 'kim@acme.example.invalid';
    const [first, second] = await twice('kim', 'Kim Example', email, 'Kim Sample');
    expect(await promise('Kim Example', email)).toMatchObject({ page: null, email });
    for (const slug of [first, second]) await linkEntityIdentity(engine, { entityId: 'kim-13293', slug, sourceId: SRC, canonical: slug === second });
    expect(await promise('Kim Example', email)).toMatchObject({ page: second, fact: second });
  }, 60_000);

  test('two people with one address stay two when a link joins both to one page', async () => {
    const email = 'family@example.invalid';
    await person('people/example-family', 'Example', { email });
    await twice('lee', 'Lee Example', email, 'Jordan Example');
    expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 2 });
    expect(await promise('Lee Example', email)).toMatchObject({ page: null, email, fact: null, edges: [] });
  }, 60_000);

  test('two people of one name and address stay two when the owner said so', async () => {
    const email = (id: string) => `${id}@desk.example.invalid`;
    const nobody = async (id: string) => expect(await promise('Drew Example', email(id))).toMatchObject({ page: null, email: email(id), fact: null, edges: [] });
    const recorded = await twice('drew1', 'Drew Example', email('recorded'));
    await recordDifferent([SRC, recorded[0]], [SRC, recorded[1]]);
    await nobody('recorded');
    // The owner told the second contact apart from the person page the first one is linked to.
    await person('people/drew-of-desk', 'Drew Example', { email: email('linked') });
    const linked = await twice('drew2', 'Drew Example', email('linked'));
    await recordDifferent(['default', 'people/drew-of-desk'], [SRC, linked[1]]);
    expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 1, rejected: 1 });
    await nobody('linked');
    const grouped = await twice('drew3', 'Drew Example', email('grouped'));
    for (const slug of grouped) await linkEntityIdentity(engine, { entityId: slug.replace('people/', ''), slug, sourceId: SRC, canonical: true });
    await nobody('grouped');
    await page('people/drew-a', `type: person\ntitle: Drew Example\nemail: ${email('written')}\ndistinct_from: people/drew-b`);
    await page('people/drew-b', `type: person\ntitle: Drew Example\nemail: ${email('written')}`);
    await nobody('written');
  }, 60_000);

  test('a contact the owner marked as not a person is not picked', async () => {
    const email = 'ari@acme.example.invalid';
    const [first] = await twice('ari', 'Ari Example', email);
    expect(await promise('Ari Example', email)).toMatchObject({ page: first });
    await recordDifferent([SRC, first]);
    for (const given of [email, '']) expect(await promise('Ari Example', given)).toMatchObject({ page: null, fact: null, edges: [] });
    const desk = await contactPage(contact('desk', 'Front Desk', 'desk@globex.example.invalid'));
    for (const page of [desk, null]) {
      for (const [name, given] of [['Front Desk', 'desk@globex.example.invalid'], ['Front Desk', ''], ['Desk Front', '']] as const) {
        expect(await promise(name, given)).toMatchObject({ page, fact: page });
      }
      await recordDifferent([SRC, desk]);
    }
    const line = async (slug: string, front: string) => { await page(slug, `type: person\ntitle: Lobby Phone\n${front}`); return slug; };
    const renamed = await line('people/lobby-now', 'email: lobby@globex.example.invalid');
    expect(await promise('Lobby Phone', '')).toMatchObject({ page: renamed });
    await recordDifferent([SRC, 'people/lobby-before']);
    await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'people/lobby-before', $2)`, [SRC, renamed]);
    for (const given of ['lobby@globex.example.invalid', '']) expect(await promise('Lobby Phone', given)).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/hall-now', 'type: person\ntitle: Hall Phone');
    await page('people/hall-before', 'type: person\ntitle: Hall Phone\nemail: hall@globex.example.invalid\nmerged_into: people/hall-now');
    expect(await promise('', 'hall@globex.example.invalid')).toMatchObject({ page: 'people/hall-now' });
    await recordDifferent([SRC, 'people/hall-before']);
    // The marked page is only a stop on the way from the page with the address to the one it stands for today.
    await page('people/gate-c', 'type: person\ntitle: Gate Phone');
    await page('people/gate-b', 'type: person\ntitle: Gate Phone\nmerged_into: people/gate-c');
    await page('people/gate-a', 'type: person\ntitle: Gate Phone\nemail: gate@globex.example.invalid\nmerged_into: people/gate-b');
    expect(await promise('', 'gate@globex.example.invalid')).toMatchObject({ page: 'people/gate-c' });
    await recordDifferent([SRC, 'people/gate-b']);
    expect(await promise('', 'gate@globex.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    expect(await promise('', 'hall@globex.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await importFromContent(engine, 'people/shared-line', '---\ntype: person\ntitle: Shared Line\naliases: [line@globex.example.invalid]\n---\n\nA synthetic page.\n', { noEmbed: true, sourceId: 'default' });
    expect(await promise('', 'line@globex.example.invalid')).toMatchObject({ page: 'people/shared-line' });
    await recordDifferent(['default', 'people/shared-line']);
    expect(await promise('', 'line@globex.example.invalid')).toMatchObject({ page: null });
  }, 60_000);

  test('two people the owner told apart stay two after their pages are renamed or merged into another page', async () => {
    const both = (email: string) => [`email: ${email}\ngithub: noor-one`, `email: ${email}\nlinkedin: linkedin.com/in/noor-two`] as const;
    const nobody = async (email: string) => expect(await promise('Noor Example', email)).toMatchObject({ page: null, email, fact: null, edges: [] });
    const named = async (slug: string, front: string) => { await page(slug, `type: person\ntitle: Noor Example\n${front}`); return { source_id: SRC, slug }; };
    const renamed = 'renamed@noor.example.invalid';
    const now = [await named('people/noor-new-1', both(renamed)[0]), await named('people/noor-new-2', both(renamed)[1])];
    expect(await promise('Noor Example', renamed)).toMatchObject({ page: now[0]!.slug });
    await decide({ verdict: 'different', members: now.map(m => ({ ...m, slug: m.slug.replace('new', 'old') })), evidence: [...(await entityPagesOf(engine, now)).values()].map(p => p.fingerprint!) });
    await nobody(renamed);

    const merged = 'merged@noor.example.invalid';
    await named('people/noor-c', `email: ${merged}`);
    await named('people/noor-b', `email: ${merged}`);
    await named('people/noor-a', `email: ${merged}\nmerged_into: people/noor-c`);
    expect(await promise('Noor Example', merged)).toMatchObject({ page: 'people/noor-c' });
    await recordDifferent([SRC, 'people/noor-a'], [SRC, 'people/noor-b']);
    await nobody(merged);

    const written = 'written@noor.example.invalid';
    await named('people/noor-f', `email: ${written}`);
    await named('people/noor-e', `email: ${written}\ndistinct_from: people/noor-d`);
    await named('people/noor-d', 'merged_into: people/noor-f');
    await nobody(written);

    // The mark stands on the merged page itself.
    const marked = 'marked@noor.example.invalid';
    await named('people/noor-i', `email: ${marked}`);
    await named('people/noor-h', `email: ${marked}`);
    await named('people/noor-g', `email: ${marked}\nmerged_into: people/noor-i\ndistinct_from: people/noor-h`);
    await nobody(marked);
    const quiet = 'quiet@noor.example.invalid';
    await named('people/noor-n', `email: ${quiet}`);
    await named('people/noor-m', `email: ${quiet}`);
    expect(await promise('Noor Example', quiet)).toMatchObject({ page: 'people/noor-m' });
    await named('people/noor-l', 'merged_into: people/noor-n-before\ndistinct_from: "[[people/noor-m]]"');
    await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'people/noor-n-before', 'people/noor-n')`, [SRC]);
    await nobody(quiet);

    // Renamed pages without a profile, so nothing but the old path is left.
    const moved = 'moved@noor.example.invalid';
    await named('people/noor-k', `email: ${moved}`);
    await named('people/noor-j', `email: ${moved}`);
    expect(await promise('Noor Example', moved)).toMatchObject({ page: 'people/noor-j' });
    await recordDifferent([SRC, 'people/noor-j-before'], [SRC, 'people/noor-k']);
    await engine.executeRaw(`INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug) VALUES ($1, 'people/noor-j-before', 'people/noor-j')`, [SRC]);
    await nobody(moved);

    // The person page one contact is linked to was told apart from the other contact, then merged.
    const linked = 'linked@noor.example.invalid';
    await person('people/noor-of-desk', 'Noor Example', { email: linked });
    const contacts = await twice('noor-linked', 'Noor Example', linked);
    await recordDifferent(['default', 'people/noor-of-desk'], [SRC, contacts[1]]);
    expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 1 });
    await person('people/noor-main', 'Noor Example', { email: linked });
    await person('people/noor-of-desk', 'Noor Example', { email: linked, merged_into: 'people/noor-main' });
    await nobody(linked);
  }, 60_000);

  test('two people of one name stay two when all they share is a team address, or no address at all', async () => {
    const team = 'team@acme.example.invalid';
    await contactPage(contact('uma-1', 'Uma Example', team, 'uma.one@acme.example.invalid'));
    await contactPage(contact('uma-2', 'Uma Example', team, 'uma.two@acme.example.invalid'), true);
    for (const given of [team, '']) expect(await promise('Uma Example', given)).toMatchObject({ page: null, fact: null, edges: [] });
    await twice('una', 'Una Example', 'support@acme.example.invalid');
    expect(await promise('Una Example', 'support@acme.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await contactPage(contact('eli-1', 'Eli Example', 'pair@example.invalid', 'eli.one@acme.example.invalid'));
    await contactPage(contact('eli-2', 'Eli Example', 'pair@example.invalid', 'eli.two@acme.example.invalid'), true);
    for (const given of ['pair@example.invalid', '']) expect(await promise('Eli Example', given)).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/ola-a', 'type: person\ntitle: Ola Example\nemail: n/a');
    await page('people/ola-b', 'type: person\ntitle: Ola Example\nemail: n/a');
    expect(await promise('Ola Example', '')).toMatchObject({ page: null, fact: null, edges: [] });
    for (const slug of ['people/untitled-a', 'people/untitled-b']) await page(slug, 'type: person\ntitle: "???"\nemail: untitled@example.invalid');
    expect(await promise('', 'untitled@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await contactPage(contact('ivy-1', 'Ivy Example', 'ivy@example.invalid'));
    await contactPage(contact('ivy-2', 'Ivy Example', 'ivy@example.invalid', 'ivy@globex.example.invalid'), true);
    expect(await promise('Ivy Example', 'ivy@example.invalid')).toMatchObject({ page: expect.stringContaining('ivy') });
  }, 60_000);

  test('a link nobody confirmed does not make two names one person', async () => {
    for (const [id, title, one, two] of [['rey', 'Rey Example', 'Rey Example Sr', 'Rey Example Jr'], ['bo', 'Bo Example', 'Bo Example', 'Lin Example 2']] as const) {
      const email = `${id}.pair@example.invalid`;
      await person(`people/${id}-of-home`, title, { email });
      await twice(id, one, email, two);
      expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 2 });
      expect(await promise(two, email)).toMatchObject({ page: null, email, fact: null, edges: [] });
    }
    // Two contacts of one name, linked to the page of someone else.
    await person('people/gil-of-pair', 'Gil Example Sr', { email: 'gil.pair@example.invalid' });
    await twice('gil', 'Gil Example Jr', 'gil.pair@example.invalid');
    expect(await linkGoogleContacts(engine, SRC, { apply: true })).toMatchObject({ linked: 2 });
    expect(await promise('Gil Example Sr', 'gil.pair@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    await page('people/kit-example', 'type: person\ntitle: Kit Example\nemail: kit@example.invalid');
    await page('companies/kit-example', 'type: company\ntitle: Kit Example\nemail: kit@example.invalid');
    expect(await promise('Kit Example', 'kit@example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    const email = 'lou.pair@example.invalid';
    const members = (await twice('lou', 'Lou Example Sr', email, 'Lou Example Jr')).map(slug => ({ source_id: SRC, slug }));
    for (const [decided_by, page] of [['dedupe:auto:C1', null], ['owner', members[0]!.slug]] as const) {
      await decide({ verdict: 'same', members, entity_id: 'lou-13293', canonical: members[0]!, decided_by });
      expect(await promise('Lou Example Jr', email)).toMatchObject({ page, email, fact: page });
    }
  }, 60_000);

  test('a name finds the page the owner made the main one, like the address does', async () => {
    const email = 'tove@acme.example.invalid';
    for (const slug of ['people/tove-example', 'people/tove-example-2']) {
      await page(slug, `type: person\ntitle: Tove Example\nemail: ${email}`);
      await linkEntityIdentity(engine, { entityId: 'tove-13293', slug, sourceId: SRC, canonical: slug.endsWith('-2') });
    }
    for (const given of [email, '']) expect(await promise('Tove Example', given)).toMatchObject({ page: 'people/tove-example-2', fact: 'people/tove-example-2' });
    for (const slug of ['people/renee-example', 'people/renee-example-2']) {
      await page(slug, 'type: person\ntitle: Renée Example');
      await linkEntityIdentity(engine, { entityId: 'renee-13293', slug, sourceId: SRC, canonical: slug.endsWith('-2') });
    }
    for (const name of ['Renée Example', 'Renee Example']) expect(await promise(name, '')).toMatchObject({ page: 'people/renee-example-2', fact: 'people/renee-example-2' });
  }, 60_000);

  test('two pages of one company are one, unless the owner told them apart', async () => {
    const email = 'desk@widget.example.invalid';
    for (const kind of ['Account', 'CRM']) await page(`companies/widget-${kind.toLowerCase()}`, `type: company\ntitle: "${kind}: Widget Example"\nemail: ${email}`);
    expect(await promise('Widget Example', email)).toMatchObject({ page: 'companies/widget-account' });
    await recordDifferent([SRC, 'companies/widget-account'], [SRC, 'companies/widget-crm']);
    expect(await promise('Widget Example', email)).toMatchObject({ page: null, fact: null, edges: [] });
    const thing = async (kind: string, front = '') => page(`things/gadget-${kind.toLowerCase()}`, `type: entity\ntitle: "${kind}: Gadget Example"\nemail: desk@gadget.example.invalid${front}`);
    for (const kind of ['Account', 'CRM']) await thing(kind);
    expect(await promise('', 'desk@gadget.example.invalid')).toMatchObject({ page: 'things/gadget-account' });
    await thing('CRM', '\ndistinct_from: things/gadget-account');
    expect(await promise('', 'desk@gadget.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a page is found only by an address it really has', async () => {
    const two = 'ina@acme.example.invalid, ina@globex.example.invalid';
    await page('people/ina-example', `type: person\ntitle: Ina Example\nemails: "${two}"`);
    expect(await promise('', two)).toMatchObject({ page: null, email: two, fact: null, edges: [] });
    const joined = 'ina@acme.example.invalid/ina@globex.example.invalid';
    await page('people/ina-joined', `type: person\ntitle: Ina Joined\nemails: "${joined}"`);
    expect(await promise('', joined)).toMatchObject({ page: null, email: joined, fact: null, edges: [] });
    await page('people/pia-line', `type: person\ntitle: Pia Line\naliases: "'pia@line.example.invalid, Pia Line"`);
    expect(await promise('', 'pia@line.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
    for (const [sourceId, email] of [[SRC, 'pia@acme.example.invalid'], ['default', 'pia@globex.example.invalid']] as const) {
      await importFromContent(engine, `people/pia-${sourceId}`, `---\ntype: person\ntitle: Pia Example\naliases: ["'${email}"]\n---\n\nA synthetic page.\n`, { noEmbed: true, sourceId });
      expect(await promise('', email)).toMatchObject({ page: null, email, fact: null, edges: [] });
    }
  }, 60_000);

  test('a shared mailbox on one card does not take the promises of someone with a card of their own', async () => {
    const shared = 'home@family.example.invalid';
    const ben = await contactPage(contact('ben', 'Ben Example', shared));
    await contactPage(contact('ann', 'Ann Example', 'ann@acme.example.invalid'));
    expect(await promise('Ben Example', shared)).toMatchObject({ page: ben });
    expect(await promise('', shared)).toMatchObject({ page: ben });
    expect(await promise('Ann Example', shared)).toMatchObject({ page: null, email: shared, fact: null, edges: [] });
    await contactPage(contact('ann-2', 'Ann Example', 'ann@globex.example.invalid'), true);
    expect(await promise('Ann Example', shared)).toMatchObject({ page: null, email: shared, fact: null, edges: [] });
    await importFromContent(engine, 'people/flat-mate', '---\ntype: person\ntitle: Flat Mate\naliases: [home@flat.example.invalid]\n---\n\nA synthetic page.\n', { noEmbed: true, sourceId: 'default' });
    expect(await promise('Flat Mate', 'home@flat.example.invalid')).toMatchObject({ page: 'people/flat-mate' });
    expect(await promise('Ben Example', 'home@flat.example.invalid')).toMatchObject({ page: null, fact: null, edges: [] });
  }, 60_000);

  test('a name that fits two pages in different ways names neither', async () => {
    await page('people/contact-42', 'type: person\ntitle: Quim');
    await page('people/quim-example', 'type: person\ntitle: Quim Example');
    expect(await promise('Quim', '')).toMatchObject({ page: null, fact: null, edges: [] });
    for (const [first, second] of [['Zoe Example', 'Zoë Example'], ['D Arcy Example', "D'Arcy Example"]] as const) {
      const id = first.split(' ')[0]!.toLowerCase();
      await contactPage(contact(`${id}-1`, first, `${id}@acme.example.invalid`));
      await contactPage(contact(`${id}-2`, second, `${id}@globex.example.invalid`), true);
      for (const name of [first, second]) expect(await promise(name, '')).toMatchObject({ page: null, fact: null, edges: [] });
    }
  }, 60_000);

  test('a reader may open pages in its own sources and in those explicit reads admit, and nowhere else', () => {
    const open = (ctx: Partial<OperationContext>) => ['mail', 'default', 'second'].filter(sourceOpenTo({ remote: true, ...ctx } as OperationContext));
    expect(open({ sourceId: 'mail' })).toEqual(['mail']);
    expect(open({ sourceId: 'mail', localFederatedSourceIds: ['mail', 'default'] })).toEqual(['mail', 'default']);
    expect(open({ sourceId: 'mail', localFederatedSourceIds: ['default'], auth: { token: 't', clientId: 'c', scopes: ['read'], allowedSources: ['mail', 'second'] } as unknown as AuthInfo })).toEqual(['mail', 'second']);
    expect(open({})).toEqual([]);
  });
});
