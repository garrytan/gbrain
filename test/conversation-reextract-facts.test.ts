/**
 * What a second extraction of a conversation page may change: a forgotten or purged claim stays out, an answer that
 * holds nothing storable retires nothing, and a page that only moved is not paid for again.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { computeConversationFactsBacklogCheck } from '../src/commands/doctor.ts';
import { findFreshExtractionOutcomes, runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { publishConversationFacts } from '../src/core/facts/conversation-publication.ts';
import { terminalAuditFact } from '../src/core/facts/conversation-window-extract.ts';
import { writeSingleFact } from '../src/core/facts/write-single.ts';
import { forgetFactInFence } from '../src/core/facts/forget.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { submitPageMutation } from '../src/core/persistence/page-mutations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

type Visibility = 'private' | 'world';
type Answer = { fact: string; entity: string | null };

let calls = 0;
let answer: Answer[] = [];
const says = (...facts: Array<string | Answer>) => { answer = facts.map(f => typeof f === 'string' ? { fact: f, entity: null } : f); };
const body = (mark: string, edit = '') => [`**Alice Example** (2024-03-15 9:00 AM): ${mark} Can you send me the quarterly plan?`,
  `**Owner Example** (2024-03-15 9:02 AM): ${mark} Yes, on Thursday.${edit}`].join('\n');

beforeAll(() => {
  configureGateway({ chat_model: 'anthropic:claude-sonnet-4-6', embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536,
    env: { ANTHROPIC_API_KEY: 'x', OPENAI_API_KEY: 'x' } });
  __setChatTransportForTests((async () => {
    calls++;
    return { text: JSON.stringify({ facts: answer.map(f => ({ ...f, kind: 'fact', confidence: 0.9, notability: 'high' })) }), blocks: [], stopReason: 'end',
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }, model: 'stub', providerId: 'stub' };
  }) as never);
  __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array.from({ length: 1536 }, () => 0.1)) })) as never);
});
afterAll(() => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); });

function brain(e: BrainEngine) {
  const ctx = (remote = false) => ({ engine: e, config: { engine: e.kind, embedding_disabled: true }, logger: { info() {}, warn() {}, error() {} },
    dryRun: false, remote, sourceId: 'default' }) as unknown as OperationContext;
  const rows = (slug: string) => e.executeRaw<{ id: number; fact: string; visibility: Visibility; active: boolean }>(
    `SELECT id, fact, visibility, expired_at IS NULL AS active FROM facts WHERE source_id='default' AND source_markdown_slug=$1 AND fact NOT LIKE 'EXTRACTION%' ORDER BY id`, [slug]);
  const idOf = async (slug: string, fact: string) => Number((await rows(slug)).find(r => r.active && r.fact === fact)!.id);
  return {
    ctx, rows, idOf,
    setup: async () => {
      await e.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
      await e.setConfig('conversation_parser.llm_fallback_enabled', 'false');
    },
    defaults: (visibility: Visibility) => e.setConfig('facts.default_visibility', visibility),
    put: (slug: string, text: string, frontmatter: Record<string, unknown> = {}) =>
      e.putPage(slug, { type: 'conversation', title: 'Plan sync', compiled_truth: text, timeline: '', frontmatter }, { sourceId: 'default' }),
    extract: (slug: string) => runExtractConversationFactsCore(e, { sourceId: 'default', slugs: [slug], sleepMs: 0, overrideDisabled: true }),
    active: async (slug: string) => (await rows(slug)).filter(r => r.active).map(r => `${r.visibility}: ${r.fact}`),
    forgetId: (id: number) => forgetFactInFence(e, id, { sourceId: 'default' }),
    forget: async (slug: string, fact: string) => forgetFactInFence(e, await idOf(slug, fact), { sourceId: 'default' }),
    purge: async (id: number, on = ctx()) => {
      const dry = await operationsByName.purge_fact!.handler(on, { id, dry_run: true }) as Record<string, unknown>;
      const confirm = JSON.stringify(dry).match(/"confirm\w*":"([0-9a-f]{8})"/)![1];
      await operationsByName.purge_fact!.handler(on, { id, confirm, expected_revision: dry.expected_revision, request_id: randomUUID() });
    },
  };
}

for (const backend of testBackends()) describe(`[${backend}]`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let e: BrainEngine; let close: () => Promise<void>; let b: ReturnType<typeof brain>;
  beforeAll(async () => { ({ engine: e, close } = await isolatedSharedSkillsEngine(databaseUrl)); b = brain(e); await b.setup(); }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  const VISIBILITIES: Visibility[] = ['world', 'private'];
  for (const first of VISIBILITIES) for (const second of VISIBILITIES) for (const how of ['forgotten', 'purged'] as const) {
    test(`a ${how} claim stays out of the next extraction (${first}, ${second})`, async () => {
      const slug = `conversations/${how}-${first}-${second}`, gone = `Alice Example sold the ${how} ${first} ${second} boat`, other = `${gone} trailer`;
      await b.defaults(first); says(gone);
      await b.put(slug, body(slug)); await b.extract(slug);
      expect(await b.active(slug)).toEqual([`${first}: ${gone}`]);
      if (how === 'forgotten') await b.forget(slug, gone); else await b.purge(await b.idOf(slug, gone));
      await b.defaults(second); says(gone, other);
      await b.put(slug, body(slug, ' Edited.')); await b.extract(slug);
      expect(await b.active(slug)).toEqual([`${second}: ${other}`]);
    }, 60_000);
  }

  test('a claim forgotten on a page stays out after the page is marked private', async () => {
    const slug = 'conversations/marked'; await b.defaults('world'); says('Alice Example sold the red boat');
    await b.put(slug, body(slug)); await b.extract(slug); await b.forget(slug, 'Alice Example sold the red boat');
    await b.put(slug, body(slug), { visibility: 'private' }); await b.extract(slug);
    expect(await b.active(slug)).toEqual([]);
  }, 60_000);

  for (const how of ['forgotten', 'purged'] as const) for (const inference of ['on', 'off']) test(`a claim ${how} about a person is not kept without its subject (inference ${inference})`, async () => {
    const slug = `conversations/subject-${how}-${inference}`, claim = `Carol Example plays the ${how} ${inference} cello`;
    await e.putPage('people/carol-example', { type: 'person', title: 'Carol Example', compiled_truth: 'Notes.', timeline: '', frontmatter: {} }, { sourceId: 'default' });
    await b.defaults('private'); says({ fact: claim, entity: 'people/carol-example' });
    await b.put(slug, body(slug)); await b.extract(slug);
    if (how === 'forgotten') await b.forget(slug, claim); else await b.purge(await b.idOf(slug, claim));
    await e.setConfig('facts.entity_inference', inference);
    try {
      for (const [i, visibility] of VISIBILITIES.entries()) {
        await b.defaults(visibility); says(claim);
        await b.put(slug, body(slug, ` Edited ${i}.`));
        const run = await b.extract(slug);
        expect(await b.active(slug)).toEqual([]);
        expect(how === 'forgotten' ? run.facts_skipped_withdrawn : run.facts_skipped_purged).toBe(1);
      }
    } finally { await e.unsetConfig('facts.entity_inference'); }
  }, 60_000);

  for (const remote of [false, true]) test(`a purged claim cannot be remembered again (remote ${remote})`, async () => {
    const claim = `Alice Example keeps ${remote ? 'bees' : 'hens'}`, slug = `conversations/again-${remote}`;
    await b.defaults('private'); says(claim);
    await b.put(slug, body(slug)); await b.extract(slug); await b.purge(await b.idOf(slug, claim));
    for (const visibility of VISIBILITIES) {
      await expect(operationsByName.remember!.handler(b.ctx(remote), { fact: claim, visibility, provenance: 'test', content_origin: 'user_said', request_id: randomUUID() }))
        .rejects.toThrow('purged_content');
    }
    expect(await e.executeRaw('SELECT id FROM facts WHERE fact=$1', [claim])).toEqual([]);
  }, 60_000);

  for (const how of ['forgotten', 'purged', 'superseded'] as const) test(`an answer that holds only a ${how} claim keeps the page's other facts, and the page is not paid for again`, async () => {
    const slug = `conversations/only-${how}`, gone = `Alice Example moved to ${how} Lisbon`, kept = `Alice Example owns two ${how} cats`;
    await b.defaults('world'); says(gone, kept);
    await b.put(slug, body(slug)); await b.extract(slug);
    if (how === 'forgotten') await b.forget(slug, gone);
    else if (how === 'purged') await b.purge(await b.idOf(slug, gone));
    else await e.executeRaw('UPDATE facts SET expired_at=now(), superseded_by=$2 WHERE id=$1', [await b.idOf(slug, gone), await b.idOf(slug, kept)]);
    says(gone);
    await b.put(slug, body(slug, ' Edited.'));
    const run = await b.extract(slug);
    expect(await b.active(slug)).toEqual([`world: ${kept}`]);
    expect([run.facts_skipped_withdrawn, run.facts_skipped_purged]).toEqual([how === 'forgotten' ? 1 : undefined, how === 'purged' ? 1 : undefined]);
    const before = calls; await b.extract(slug);
    expect(calls).toBe(before);
  }, 60_000);

  test("an answer that holds only copies of another page's facts keeps the page's own", async () => {
    const slug = 'conversations/copies', other = 'conversations/copied-from', shared = 'Alice Example speaks Welsh', gone = 'Alice Example speaks Dutch', kept = 'Alice Example speaks Greek';
    await b.defaults('world'); says(shared); await b.put(other, body(other)); await b.extract(other);
    says(gone, kept); await b.put(slug, body(slug)); await b.extract(slug); await b.forget(slug, gone);
    for (const [i, facts] of [[gone, shared], [shared]].entries()) {
      says(...facts); await b.put(slug, body(slug, ` Edited ${i}.`)); await b.extract(slug);
      expect(await b.active(slug)).toEqual([`world: ${kept}`]);
    }
    expect(await b.active(other)).toEqual([`world: ${shared}`]);
  }, 60_000);

  test('an answer that holds a new fact still replaces the earlier ones', async () => {
    const slug = 'conversations/replaced'; await b.defaults('world'); says('Alice Example rides a tram', 'Alice Example rides a bus');
    await b.put(slug, body(slug)); await b.extract(slug); await b.forget(slug, 'Alice Example rides a tram');
    says('Alice Example rides a tram', 'Alice Example rides a train');
    await b.put(slug, body(slug, ' Edited.')); await b.extract(slug);
    expect(await b.active(slug)).toEqual(['world: Alice Example rides a train']);
  }, 60_000);

  if (backend === 'postgres') test('a forget made while another page is published is seen by it, or waits for it', async () => {
    const first = 'conversations/race-a', second = 'conversations/race-b', claim = 'Alice Example keeps a parrot';
    await b.defaults('private'); says(claim); await b.put(first, body(first)); await b.extract(first);
    const id = await b.idOf(first, claim);
    await b.defaults('world'); await b.put(second, body(second));
    let reached = () => {}, settled = false, before: boolean | null = null;
    const atInsert = new Promise<void>(resolve => { reached = resolve; });
    // Started here, outside the publication's own async context, once the publication has read the ledger.
    const forget = atInsert.then(() => b.forgetId(id)).then(() => { settled = true; });
    const { transaction } = e;
    e.transaction = (function (this: BrainEngine, fn: Parameters<typeof transaction>[0], opts?: Parameters<typeof transaction>[1]) { return transaction.call(this, async tx => {
      const { insertFacts } = tx;
      tx.insertFacts = (async (...args: Parameters<typeof insertFacts>) => {
        if (before === null && args[0].some(row => row.fact === claim)) {
          reached();
          await new Promise(resolve => setTimeout(resolve, 1500));
          before = settled;
        }
        return insertFacts.apply(tx, args);
      }) as typeof insertFacts;
      return fn(tx);
    }, opts); }) as typeof transaction;
    try { await b.extract(second); } finally { e.transaction = transaction; }
    expect(before).not.toBeNull();
    await forget;
    expect(before! && (await b.active(second)).length > 0).toBe(false);
  }, 60_000);

  test('the counters name what a publication left out', async () => {
    const slug = 'conversations/counted', gone = 'Alice Example drives a van', kept = 'Alice Example drives a truck';
    await b.defaults('world'); says(gone);
    await b.put(slug, body(slug)); await b.extract(slug); await b.forget(slug, gone);
    const publish = (facts: string[]) => e.transaction(tx => publishConversationFacts(tx, 'default', slug,
      [...facts.map(fact => ({ fact, source: 'cli:extract-conversation-facts', visibility: 'private' as const, entity_slug: null })), terminalAuditFact(slug, 0, 'page-test')], { scope: 'full' }));
    expect(await publish([gone, kept])).toMatchObject({ facts_inserted: 1, withdrawn_skipped: 1, purged_skipped: 0 });
    expect(await b.active(slug)).toEqual([`private: ${kept}`]);
  }, 60_000);

  test('a renamed page is not paid for again and is not listed as waiting', async () => {
    const slug = 'conversations/old-name', moved = 'archive/new-name'; await b.defaults('world'); says('Alice Example plays chess');
    await e.setConfig('cycle.conversation_facts_backfill.enabled', 'true');
    await b.put(slug, body(slug)); await b.extract(slug);
    const waiting = async () => (await computeConversationFactsBacklogCheck(e)).details?.backlog;
    const backlog = await waiting();
    await e.updateSlug(slug, moved, { sourceId: 'default' });
    const before = calls; const run = await b.extract(moved);
    expect([calls, run.pages_skipped_completed]).toEqual([before, 1]);
    expect(await b.active(moved)).toEqual(['world: Alice Example plays chess']);
    expect(await waiting()).toBe(backlog);
    await b.put(moved, body(slug, ' Edited.')); await b.extract(moved);
    expect(calls).toBe(before + 1);
  }, 60_000);

  test('an outcome of another page version or another kind never counts as this one', async () => {
    const slug = 'conversations/other-version'; await b.defaults('world'); says('Alice Example plays go');
    await b.put(slug, body(slug)); await b.extract(slug);
    const page = (await e.getPage(slug, { sourceId: 'default' }))!;
    const fresh = async () => (await findFreshExtractionOutcomes(e, 'default', [page])).has(slug);
    expect(await fresh()).toBe(true);
    const session = "UPDATE facts SET source_session=$2 WHERE source_markdown_slug=$1 AND fact='EXTRACTION_COMPLETE'";
    const [row] = await e.executeRaw<{ s: string }>("SELECT source_session AS s FROM facts WHERE source_markdown_slug=$1 AND fact='EXTRACTION_COMPLETE'", [slug]);
    for (const stale of [`${row!.s}0`, row!.s.replace(':page-', ':page-0'), row!.s.replace('terminal', 'other'), slug]) {
      await e.executeRaw(session, [slug, stale]);
      expect(await fresh()).toBe(false);
    }
  }, 60_000);

  for (const how of ['forgotten', 'purged'] as const) test(`mail extraction does not save a ${how} claim again`, async () => {
    const slug = `conversations/mail-${how}`, claim = `Alice Example owes the ${how} deck`;
    await b.defaults('world'); says(claim); await b.put(slug, body(slug)); await b.extract(slug);
    if (how === 'forgotten') await b.forget(slug, claim); else await b.purge(await b.idOf(slug, claim));
    await expect(writeSingleFact(e, 'default', { fact: claim, provenance: 'fixture', visibility: 'private', remote: false })).rejects.toThrow('fact_withdrawn');
  }, 60_000);

  test('a managed brain keeps forgotten and purged claims out too', async () => {
    await managedBrain(async ({ engine, ctx }) => {
      const m = brain(engine); await m.setup();
      const slug = 'conversations/managed';
      const put = async (text: string, visibility?: Visibility) => {
        const current = await engine.readPageSnapshot(slug, { sourceId: 'default' });
        await submitPageMutation(ctx, { operation: 'put_page', params: { slug, request_id: randomUUID(), ...(current ? { expected_revision: current.revision } : {}),
          content: ['---', 'type: conversation', 'title: Plan sync', ...(visibility ? [`visibility: ${visibility}`] : []), '---', text, ''].join('\n') } });
        await disposePersistenceConsumer(engine);
      };
      await m.defaults('world'); says('Alice Example paints', 'Alice Example sculpts', 'Alice Example sings');
      await put(body(slug)); await m.extract(slug);
      expect((await m.active(slug)).sort()).toEqual(['world: Alice Example paints', 'world: Alice Example sculpts', 'world: Alice Example sings']);
      await operationsByName.forget!.handler(ctx, { id: await m.idOf(slug, 'Alice Example paints'), request_id: randomUUID() });
      await m.purge(await m.idOf(slug, 'Alice Example sculpts'), ctx);
      says('Alice Example paints', 'Alice Example sculpts');
      await put(body(slug, ' Edited.'), 'private'); await m.extract(slug);
      expect(await m.active(slug)).toEqual(['world: Alice Example sings']);
    }, { databaseUrl });
  }, 120_000);
});
