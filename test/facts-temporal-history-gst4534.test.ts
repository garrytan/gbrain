/**
 * GST-4534: widened SLOT_DIMENSIONS / slotHistoryDimension and the general temporal-history arm for unslotted dated
 * facts. Keyless, no network, no model call, zero schema migrations.
 *
 * Protects:
 * - Widened single-valued temporal dimensions (team, manager, compensation, status, plan, valuation, budget)
 *   normalize with aliases, derive read-time windows across pages on state-change verbs (preserving G4 when no
 *   change cue is present), and expose all stints oldest-first via slotHistoryDimension and applySlotEnds while keeping
 *   multi-valued attributes (pricing, address, policy, advisor, board, project, owner, education, relation, deadline)
 *   out of single-valued slot ending and keeping slot-tagging.ts aligned with TAGGED_SLOT_DIMENSIONS.
 * - Unslotted dated facts (dimension IS NULL) reach the facts block on history / all-stint queries — including
 *   topic-specific unslotted dimension queries, open-attribute queries beyond any fixed enum (even past the 40-row
 *   entity pool cap), zero-lexical-overlap fallback queries, typed claim_metric co-grouping, multi-dimension queries,
 *   and general entity timelines — on both page-backed entities (with unclaimed basename adoption) and unbacked keys.
 * - Current-value and present-tense queries (including present-tense plurals like plans/prices/policies/projects/
 *   advisors and frequency phrases like 'every day') never fire the history arm and never leak ended historical stints.
 * - Read policy: remote callers never see private facts or private pages (including unbacked keys later claimed by a
 *   private page), member-scoped callers see only their readable_by pages, and forgotten, withdrawn, purged-page,
 *   expired-without-successor and quarantined ontology rows never show.
 * - Budget and row caps stay bounded, and entity-views.ts (Timeline / Conflict) remains independent and intact.
 * PGLite (repo-less) and Postgres through test/e2e/facts-temporal-history-gst4534-postgres.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { handleToolCall } from '../src/mcp/server.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { valueHash } from '../src/core/chronicle/ontology.ts';
import { deriveSlotEnds, normalizeSlot, SLOT_DIMENSIONS, type SlotRow } from '../src/core/facts/slots.ts';
import { applyFactsBlock, hasHistoryCue, isCurrentValueQuery, QUERY_FACTS_BLOCK_SHARE } from '../src/core/search/facts-arm.ts';
import { applySlotEnds } from '../src/core/search/slot-ends.ts';
import { extractTemporalWindows, isTemporalHistoryQuery, readSlotHistory, slotHistoryDimension, slotHistoryDimensions } from '../src/core/search/slot-history.ts';
import { SLOT_TAG_SYSTEM, TAGGED_SLOT_DIMENSIONS, tagSlots } from '../src/core/facts/slot-tagging.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import { resultTokens } from '../src/core/search/token-budget.ts';
import { entityConflicts, entityTimeline } from '../src/core/entity-views.ts';
import { __resetPrivateVisibilityCacheForTests, withCallerAccess } from '../src/core/search/private-visibility.ts';
import { persistencePostgresTemplate } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { newSource, page, putPage } from './helpers/pinned-questions-fixture.ts';

type Row = { result_type?: string; chunk_text?: string; fact_row?: { history_unavailable?: true } };
const CONVERSATION = 'cli:extract-conversation-facts:v1';
const head = (from: string, until = 'unknown', observed = 'unknown') => '[observed ' + observed + '; valid ' + from + ' to ' + until + ']';
const logger = { info() {}, warn() {}, error() {} };

describe('GST-4534 widened SLOT_DIMENSIONS, normalizeSlot and deriveSlotEnds', () => {
  test('SLOT_DIMENSIONS includes strictly single-valued temporal dimensions, excludes multi-valued ones, and normalizes aliases', () => {
    for (const d of [
      'location', 'employer', 'role',
      'team', 'manager', 'compensation', 'status', 'plan', 'valuation', 'budget',
    ]) {
      expect(SLOT_DIMENSIONS.has(d)).toBe(true);
    }
    for (const multi of ['pricing', 'price', 'address', 'office_address', 'home_address', 'mailing_address', 'policy', 'advisor', 'board', 'project', 'owner', 'education', 'relation', 'deadline']) {
      expect(SLOT_DIMENSIONS.has(multi)).toBe(false);
      expect(normalizeSlot(multi, 'some value', 'companies/acme-example')).toBeNull();
    }
    expect(normalizeSlot('salary', '$180,000', 'people/alice-example')).toEqual({ dimension: 'compensation', value: '$180,000' });
    expect(normalizeSlot('department', 'Platform', 'people/alice-example')).toEqual({ dimension: 'team', value: 'Platform' });
    expect(normalizeSlot('tier', 'Enterprise', 'companies/acme-example')).toEqual({ dimension: 'plan', value: 'Enterprise' });
    expect(normalizeSlot('boss', 'Bob Example', 'people/alice-example')).toEqual({ dimension: 'manager', value: 'Bob Example' });
    expect(normalizeSlot('stage', 'Series B', 'companies/acme-example')).toEqual({ dimension: 'status', value: 'Series B' });
    expect(normalizeSlot('market_cap', '$1B', 'companies/acme-example')).toEqual({ dimension: 'valuation', value: '$1B' });
    expect(normalizeSlot('spending_cap', '$200k', 'companies/acme-example')).toEqual({ dimension: 'budget', value: '$200k' });
    expect(normalizeSlot('sla', '99.9%', 'companies/acme-example')).toBeNull();
    expect(normalizeSlot('refund_window', '30 days', 'companies/acme-example')).toBeNull();
    expect(normalizeSlot('hobby', 'chess', 'people/alice-example')).toBeNull();
    expect(normalizeSlot('favorite_color', 'blue', 'people/alice-example')).toBeNull();
  });

  test('deriveSlotEnds closes widened single-valued stints on state-change verbs, preserves G4 without one, and never auto-ends multi-valued rows', () => {
    const row = (id: number, dim: string, val: string, from: string, slug: string, fact: string): SlotRow => ({
      id, source_id: 's', entity_slug: 'companies/acme-example', dimension: dim, value_hash: valueHash(val),
      valid_from: from + 'T00:00:00Z', source_markdown_slug: slug, fact,
    });
    const ends = deriveSlotEnds([
      row(1, 'valuation', '$50M', '2023-01-01', 'chats/1', 'Acme Example was valued at $50M.'),
      row(2, 'valuation', '$120M', '2024-01-01', 'chats/2', 'Acme Example raised valuation to $120M.'),
      row(3, 'valuation', '$300M', '2025-01-01', 'chats/3', 'Acme Example updated valuation to $300M.'),
      row(4, 'budget', '$100k', '2023-01-01', 'chats/1', 'Acme Example has a $100k Q1 budget.'),
      row(5, 'budget', '$150k', '2024-01-01', 'chats/2', 'Acme Example has a $150k annual budget.'),
      row(6, 'policy', '30-day refund window', '2023-01-01', 'chats/1', 'Acme Example has a 30-day refund window.'),
      row(7, 'policy', '99.9% SLA', '2024-01-01', 'chats/2', 'Acme Example updated its SLA to 99.9%.'),
      row(8, 'pricing', '$10/mo', '2023-01-01', 'chats/1', 'Acme Example Basic plan costs $10/mo.'),
      row(9, 'pricing', '$50/mo', '2024-01-01', 'chats/2', 'Acme Example raised Enterprise pricing to $50/mo.'),
    ]);
    expect(ends.get(1)?.toISOString().slice(0, 10)).toBe('2024-01-01');
    expect(ends.get(2)?.toISOString().slice(0, 10)).toBe('2025-01-01');
    expect(ends.has(3)).toBe(false);
    expect(ends.has(4)).toBe(false);
    expect(ends.has(6)).toBe(false);
    expect(ends.has(8)).toBe(false);
  });

  test('hasHistoryCue applies the current-value veto consistently with slotHistoryDimension', () => {
    const AS_OF = '2026-11-17';
    expect(isCurrentValueQuery("What is Acme Example's current refund policy after the changes?")).toBe(true);
    expect(hasHistoryCue("What is Acme Example's current refund policy after the changes?", AS_OF)).toBe(false);
    expect(hasHistoryCue("What is Acme Example's latest pricing since the changes?", AS_OF)).toBe(false);
    expect(hasHistoryCue("What changes did Acme Example make to its refund policy?", AS_OF)).toBe(true);
    expect(extractTemporalWindows('What was Acme Example volume in 2019?', AS_OF)).toEqual([{ start: '2019-01-01', end: '2019-12-31' }]);
    expect(isCurrentValueQuery("How has Acme Example's price changed from 2020 to today?")).toBe(false);
    expect(hasHistoryCue("How has Acme Example's price changed from 2020 to today?", AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery("How has Acme Example's price changed from 2020 to today?", AS_OF)).toBe(true);
    expect(extractTemporalWindows('What role did Alice Example have before March 2020?', AS_OF)).toEqual([{ start: '1900-01-01', end: '2020-02-29' }]);
    expect(extractTemporalWindows('Compare Acme Example policy in 2019 and 2023', AS_OF)).toEqual([
      { start: '2019-01-01', end: '2019-12-31' },
      { start: '2023-01-01', end: '2023-12-31' },
    ]);
    // Pass-3 regression checks: as-of/since bare years & past-reference clauses mentioning current/latest
    expect(hasHistoryCue('What was the Acme Example price as of 2020?', AS_OF)).toBe(true);
    expect(hasHistoryCue('What has the Acme Example budget been since 2020?', AS_OF)).toBe(true);
    expect(hasHistoryCue('Where did Alice Example work before her current job?', AS_OF)).toBe(true);
    expect(hasHistoryCue('Which cities did Alice Example live in before moving to her current one?', AS_OF)).toBe(true);
    expect(hasHistoryCue("What was Acme Example's latest valuation before 2020?", AS_OF)).toBe(true);
    expect(hasHistoryCue('What is her current title?', AS_OF)).toBe(false);
    expect(hasHistoryCue('What is Acme Example 2026 plan?', AS_OF)).toBe(false);
    // Step-11 regression checks: bare numbers without temporal context & currency amounts are never years
    expect(extractTemporalWindows('How many customers does Acme Example have, 2000 or more?', AS_OF)).toEqual([]);
    expect(hasHistoryCue('How many customers does Acme Example have, 2000 or more?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('How many customers does Acme Example have, 2000 or more?', AS_OF)).toBe(false);
    expect(extractTemporalWindows('Is $2020 the price of the annual plan?', AS_OF)).toEqual([]);
    expect(hasHistoryCue('Is $2020 the price of the annual plan?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('Is $2020 the price of the annual plan?', AS_OF)).toBe(false);
  });
});

describe('GST-4534 widened slotHistoryDimension', () => {
  const AS_OF = '2026-11-17';
  test('matches single widened single-valued dimensions on history queries and routes multi-valued ones to general temporal history', () => {
    expect(slotHistoryDimension("How has Alice Example's compensation changed over time?", AS_OF)).toBe('compensation');
    expect(slotHistoryDimension("List Alice Example's salaries, oldest first.", AS_OF)).toBe('compensation');
    expect(slotHistoryDimension("List Alice Example's salaries, newest first.", AS_OF)).toBe('compensation');
    expect(slotHistoryDimension('Which teams has Alice Example been on before?', AS_OF)).toBe('team');
    expect(slotHistoryDimension("Show the timeline of Acme Example's valuation.", AS_OF)).toBe('valuation');
    expect(slotHistoryDimension('What subscription plans has Acme Example used previously?', AS_OF)).toBe('plan');
    expect(slotHistoryDimension("List Alice Example's managers over the years.", AS_OF)).toBe('manager');
    expect(slotHistoryDimension("What has Project Apollo's status been over time?", AS_OF)).toBe('status');
    // Multi-valued attributes (including pricing) stay out of single-valued slotHistoryDimension and ride the general temporal-history arm
    expect(slotHistoryDimension("How has Acme Example's pricing changed over time?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("How has Acme Example's pricing changed over time?", AS_OF)).toBe(true);
    expect(slotHistoryDimension("What is the history of Acme Example's refund policy?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("What is the history of Acme Example's refund policy?", AS_OF)).toBe(true);
    expect(slotHistoryDimension('Every deadline Project Apollo has had', AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery('Every deadline Project Apollo has had', AS_OF)).toBe(true);
  });

  test('never fires on current-value queries, present-tense plurals, frequency phrases, or multi-dimension queries', () => {
    expect(slotHistoryDimension("What is Acme Example's current pricing?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What is Acme Example's latest valuation?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What is Alice Example's salary now?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What is Acme Example's refund policy?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What are Acme Example's plans?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What are Acme Example's prices?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What are Acme Example's policies?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("What are Alice Example's projects?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("Who are Acme Example's advisors?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("Who are Acme Example's managers?", AS_OF)).toBeNull();
    expect(isTemporalHistoryQuery("Who are Acme Example's managers?", AS_OF)).toBe(false);
    expect(slotHistoryDimension('What does Alice Example do every day?', AS_OF)).toBeNull();
    expect(slotHistoryDimension("After the policy changed, what is Acme Example's refund window now?", AS_OF)).toBeNull();
    expect(slotHistoryDimension("List Alice Example's job titles and employers over time.", AS_OF)).toBeNull();
  });

  test('slotHistoryDimensions and isTemporalHistoryQuery handle multi-dimension and open-attribute history queries', () => {
    expect(slotHistoryDimensions("List Alice Example's job titles and employers over time.", AS_OF)).toEqual(['role', 'employer']);
    expect(isTemporalHistoryQuery("List Alice Example's job titles and employers over time.", AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery("How has Acme Example's primary database changed over time?", AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery('Every cloud provider Nova Example has used', AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery("Show Dana Example's timeline.", AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery('List all stints for Alice Example.', AS_OF)).toBe(true);
    expect(isTemporalHistoryQuery("What are Acme Example's plans?", AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery("What is Acme Example's current pricing?", AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery("What is Acme Example's latest valuation?", AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery('What does Alice Example do every day?', AS_OF)).toBe(false);
    expect(isTemporalHistoryQuery("After the policy changed, what is Acme Example's refund window now?", AS_OF)).toBe(false);
  });
});

for (const backend of testBackends()) {
  describe(backend, () => {
    let engine: BrainEngine;
    let sourceId: string;
    let otherSource: string;
    let close: (() => Promise<void>) | undefined;
    let dispose: (() => Promise<void>) | undefined;
    const ids: Record<string, number> = {};

    async function insertFact(
      key: string,
      text: string,
      entity: string,
      validFrom: string,
      opts: {
        slot?: [string, string];
        visibility?: 'world' | 'private';
        page?: string;
        source?: string;
        factSource?: string;
        validUntil?: string;
        claimMetric?: string;
        claimValue?: number;
        claimUnit?: string;
        claimPeriod?: string;
        dimStatus?: string;
      } = {},
    ) {
      const [row] = await engine.executeRaw<{ id: number }>(
        'INSERT INTO facts (source_id, entity_slug, fact, kind, source, visibility, confidence, valid_from, valid_until, source_markdown_slug, dimension, value, value_hash, dim_status, claim_metric, claim_value, claim_unit, claim_period) ' +
        'VALUES ($1, $2, $3, \'fact\', $4, $5, 1, $6::timestamptz, $7::timestamptz, $8, $9, $10, $11, $12, $13, $14, $15, $16) RETURNING id',
        [
          opts.source ?? sourceId,
          entity,
          text,
          opts.factSource ?? CONVERSATION,
          opts.visibility ?? 'world',
          validFrom + 'T00:00:00Z',
          opts.validUntil ? opts.validUntil + 'T00:00:00Z' : null,
          opts.page ?? null,
          opts.slot?.[0] ?? null,
          opts.slot?.[1] ?? null,
          opts.slot ? valueHash(opts.slot[1]) : null,
          opts.dimStatus ?? (opts.slot ? 'active' : null),
          opts.claimMetric ?? null,
          opts.claimValue ?? null,
          opts.claimUnit ?? null,
          opts.claimPeriod ?? null,
        ],
      );
      ids[key] = Number(row!.id);
    }

    const local = async (query: string, source = sourceId) =>
      (await handleToolCall(engine, 'query', { query, expand: false, use_cache: false, source_id: source, limit: 50, token_budget: 5500 }) as Row[])
        .filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '');

    const remote = async (query: string) => {
      __resetPrivateVisibilityCacheForTests();
      const auth = { token: 't', clientId: 'temporal-history-remote', scopes: ['read'], sourceId, allowedSources: [sourceId] };
      const r = await dispatchToolCall(engine, 'query', { query, expand: false, use_cache: false, limit: 50, token_budget: 5500 },
        { remote: true, transport: 'stdio', sourceId, auth, config: { engine: engine.kind } as never, logger });
      return r.content.map(c => (c as { text?: string }).text ?? '').join('\n');
    };

    const asMember = async (member: string, query: string) => {
      __resetPrivateVisibilityCacheForTests();
      const rows = await withCallerAccess({ identity: ['member:' + member] }, () => applyFactsBlock(engine, query, [],
        { sourceIds: [sourceId], remote: true, readScope: { sourceIds: [sourceId], excludePrivate: true }, budget: 5500, tokenBudget: 5500, rowCap: async () => 50 }));
      return (rows as Row[]).filter(r => r.result_type === 'fact').map(r => r.chunk_text ?? '');
    };

    const block = async (query: string, sourceIds: string[], budget = 5500, rowCap = 50) =>
      ((await applyFactsBlock(engine, query, [], { sourceIds, remote: false, budget, tokenBudget: budget, rowCap: async () => rowCap })) as Row[])
        .filter(r => r.result_type === 'fact');

    const rowOf = (rows: string[], text: string) => rows.find(r => r.includes(text));
    const headOf = (rows: string[], text: string) => rowOf(rows, text)?.split('\n')[0];

    beforeAll(async () => {
      if (backend === 'postgres') {
        const template = await persistencePostgresTemplate(requirePostgresTestDatabase());
        const c = await template.clone();
        engine = c.engine; close = c.close; dispose = template.dispose;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
      }
      sourceId = await newSource(engine);
      otherSource = await newSource(engine);

      await putPage(engine, sourceId, 'companies/acme-example', page('company', 'Acme Example', 'Acme Example builds developer tools.'));
      await putPage(engine, sourceId, 'companies/nova-example', page('company', 'Nova Example', 'Nova Example operates cloud software.'));
      await putPage(engine, sourceId, 'people/dana-example', page('person', 'Dana Example', 'Dana Example is an engineering leader.'));
      await putPage(engine, sourceId, 'people/erin-example', page('person', 'Erin Example', 'Erin Example is private.', 'visibility: private\n'));
      await putPage(engine, sourceId, 'memory/members/alice-example', page('note', 'Memory of alice-example', 'Private member notes.', 'readable_by: [alice-example]\n'));
      await putPage(engine, sourceId, 'conversations/talk-1', page('conversation', 'Talk 1', 'Session 1.', 'date: 2023-01-01\n'));
      await putPage(engine, sourceId, 'conversations/talk-2', page('conversation', 'Talk 2', 'Session 2.', 'date: 2024-01-01\n'));
      await putPage(engine, sourceId, 'conversations/talk-3', page('conversation', 'Talk 3', 'Session 3.', 'date: 2025-01-01\n'));

      await insertFact('acme_v1', 'Acme Example was valued at $50M.', 'companies/acme-example', '2023-01-01', { slot: ['valuation', '$50M'], page: 'conversations/talk-1' });
      await insertFact('acme_v2', 'Acme Example raised valuation to $120M.', 'companies/acme-example', '2024-01-01', { slot: ['valuation', '$120M'], page: 'conversations/talk-2' });
      await insertFact('acme_v3', 'Acme Example updated valuation to $300M.', 'companies/acme-example', '2025-01-01', { slot: ['valuation', '$300M'], page: 'conversations/talk-3' });
      await insertFact('acme_p1', 'Acme Example charges $29/mo for the Pro tier.', 'companies/acme-example', '2023-01-01', { slot: ['pricing', '$29/mo'], page: 'conversations/talk-1' });
      await insertFact('acme_p2', 'Acme Example raised Pro pricing to $49/mo.', 'companies/acme-example', '2024-01-01', { slot: ['pricing', '$49/mo'], page: 'conversations/talk-2' });
      await insertFact('acme_p3', 'Acme Example updated Pro pricing to $79/mo.', 'companies/acme-example', '2025-01-01', { slot: ['pricing', '$79/mo'], page: 'conversations/talk-3' });
      await insertFact('acme_addr', 'Acme Example opened an office at 100 Market Street.', 'companies/acme-example', '2023-02-01', { slot: ['address', '100 Market Street'], page: 'conversations/talk-1' });

      await insertFact('acme_db1', 'Acme Example runs its primary database on MySQL.', 'companies/acme-example', '2022-01-15');
      await insertFact('acme_db2', 'Acme Example migrated its primary database to Postgres.', 'companies/acme-example', '2023-07-10');
      await insertFact('acme_db3', 'Acme Example switched its primary database to CockroachDB.', 'companies/acme-example', '2025-02-20');

      await insertFact('acme_mrr1', 'Acme Example reached $50k in monthly recurring revenue.', 'companies/acme-example', '2023-03-01', { claimMetric: 'mrr', claimValue: 50000, claimUnit: 'USD', claimPeriod: 'monthly' });
      await insertFact('acme_mrr2', 'Acme Example grew MRR to $120k.', 'companies/acme-example', '2024-03-01', { claimMetric: 'mrr', claimValue: 120000, claimUnit: 'USD', claimPeriod: 'monthly' });
      await insertFact('acme_mrr3', 'Acme Example hit $240k MRR.', 'companies/acme-example', '2025-03-01', { claimMetric: 'mrr', claimValue: 240000, claimUnit: 'USD', claimPeriod: 'monthly' });

      await insertFact('acme_plan_old', 'Acme Example offered a Legacy Bronze plan.', 'companies/acme-example', '2022-05-01', { validUntil: '2023-05-01' });
      await insertFact('acme_plan_cur', 'Acme Example offers Starter, Pro, and Enterprise plans.', 'companies/acme-example', '2025-04-01');

      for (let i = 1; i <= 55; i++) {
        const month = String(((i - 1) % 12) + 1).padStart(2, '0');
        const day = String(((i - 1) % 28) + 1).padStart(2, '0');
        await insertFact('acme_noise_' + i, 'Acme Example completed primary operations standup #' + i + '.', 'companies/acme-example', '2025-' + month + '-' + day);
      }

      await insertFact('bob_c1', 'Bob Example started at $120,000 compensation.', 'bob-example', '2022-01-01', { slot: ['compensation', '$120,000'], page: 'conversations/talk-1' });
      await insertFact('bob_c2', 'Bob Example increased compensation to $155,000.', 'bob-example', '2023-06-01', { slot: ['compensation', '$155,000'], page: 'conversations/talk-2' });
      await insertFact('bob_c3', 'Bob Example raised compensation to $190,000.', 'bob-example', '2025-01-01', { slot: ['compensation', '$190,000'], page: 'conversations/talk-3' });
      await insertFact('bob_other', 'Bob Example earns $99,000 in another source.', 'bob-example', '2024-01-01', { slot: ['compensation', '$99,000'], source: otherSource });

      await insertFact('carol_s1', 'Carol Example earns $110,000.', 'carol-example', '2022-02-01');
      await insertFact('carol_s2', 'Carol Example received a raise to $135,000.', 'carol-example', '2023-08-01');
      await insertFact('carol_s3', 'Carol Example is paid $165,000.', 'carol-example', '2025-01-15');
      await insertFact('carol_pet', 'Carol Example adopted a golden retriever named Sunny.', 'carol-example', '2024-05-01');
      await insertFact('carol_priv', 'Carol Example received a private bonus of $40,000.', 'carol-example', '2025-02-01', { visibility: 'private' });

      await insertFact('nova_aws', 'Nova Example hosts production on AWS.', 'companies/nova-example', '2022-04-01');
      await insertFact('nova_gcp', 'Nova Example migrated production to GCP.', 'companies/nova-example', '2024-09-01');

      await insertFact('alice_r1', 'Alice Example joined as junior analyst.', 'alice-example', '2021-01-01', { slot: ['role', 'Junior Analyst'] });
      await insertFact('alice_e1', 'Alice Example joined Northstar Labs.', 'alice-example', '2021-01-01', { slot: ['employer', 'Northstar Labs'] });
      await insertFact('alice_r2', 'Alice Example was promoted to staff lead.', 'alice-example', '2023-05-01', { slot: ['role', 'Staff Lead'] });
      await insertFact('alice_e2', 'Alice Example switched to Apex Systems.', 'alice-example', '2023-05-01', { slot: ['employer', 'Apex Systems'] });
      await insertFact('alice_addr', 'Alice Example lives at 42 Oak Avenue.', 'alice-example', '2022-01-01', { slot: ['address', '42 Oak Avenue'] });

      await insertFact('dana_base', 'Dana Example worked on the Payments initiative.', 'dana-example', '2021-03-01');
      await insertFact('dana_old', 'Dana Example led the Mobile division.', 'people/dana-example', '2022-06-01');
      await insertFact('dana_new', 'Dana Example transitioned to leading the Platform division.', 'people/dana-example', '2024-02-01');
      await insertFact('dana_forgot', 'Dana Example briefly evaluated a secret prototype.', 'people/dana-example', '2023-01-01');
      await insertFact('dana_withdrawn', 'Dana Example led the Hardware division.', 'people/dana-example', '2023-04-01');
      await insertFact('dana_quarantined', 'Dana Example astrological sign is Leo.', 'people/dana-example', '2024-05-01', {
        factSource: 'manual', slot: ['zodiac', 'Leo'], dimStatus: 'quarantined',
      });
      await engine.executeRaw('UPDATE facts SET expired_at = now(), superseded_by = $2, valid_until = $3::timestamptz WHERE id = $1',
        [ids.dana_old, ids.dana_new, '2024-02-01T00:00:00Z']);
      const forgotRes = await dispatchToolCall(engine, 'forget_fact', { id: ids.dana_forgot }, { remote: false, sourceId });
      expect(forgotRes.isError).toBeFalsy();
      await engine.executeRaw('UPDATE facts SET expired_at = now(), superseded_by = $2, valid_until = $3::timestamptz WHERE id = $1',
        [ids.dana_withdrawn, ids.dana_new, '2024-02-01T00:00:00Z']);
      await engine.executeRaw(
        "INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', $2, gbrain_fact_fingerprint('Dana Example led the Hardware division.'))",
        [sourceId, 'people/dana-example'],
      );

      await insertFact('erin_u1', 'Erin Example changed deployment region to eu-west.', 'people/erin-example', '2024-01-01');

      await insertFact('frank_w', 'Frank Example used the Basic billing tier.', 'frank-example', '2023-01-01');
      await insertFact('frank_m', 'Frank Example upgraded to the Custom billing tier.', 'frank-example', '2024-06-01', {
        visibility: 'private', page: 'memory/members/alice-example',
      });
    }, 300_000);

    afterAll(async () => { await close?.(); await dispose?.(); if (backend === 'pglite') await engine?.disconnect(); }, 60_000);

    describe('widened slotted dimensions', () => {
      test('valuation history surfaces all stints oldest-first with derived windows and excludes other dimensions', async () => {
        const rows = await local("Show the timeline of Acme Example's valuation.");
        const order = ['$50M', '$120M', '$300M'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(headOf(rows, '$50M')).toBe(head('2023-01-01', '2024-01-01', '2023-01-01'));
        expect(headOf(rows, '$120M')).toBe(head('2024-01-01', '2025-01-01', '2024-01-01'));
        expect(headOf(rows, '$300M')).toBe(head('2025-01-01', 'unknown', '2025-01-01'));
        expect(rows.join('\n')).not.toContain('100 Market Street');
      });

      test('multi-tier pricing history surfaces oldest-first on the general arm without auto-ending concurrent tiers', async () => {
        const rows = await local("How has Acme Example's pricing changed over time?");
        const order = ['$29/mo', '$49/mo', '$79/mo'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(rows.join('\n')).not.toContain('100 Market Street');
        const activePricing = await applySlotEnds(
          engine,
          { sourceId, worldOnly: false, excludePrivate: false },
          [
            { id: ids.acme_p1!, source_id: sourceId, entity_slug: 'companies/acme-example', valid_until: null, dimension: 'pricing' },
            { id: ids.acme_p2!, source_id: sourceId, entity_slug: 'companies/acme-example', valid_until: null, dimension: 'pricing' },
            { id: ids.acme_p3!, source_id: sourceId, entity_slug: 'companies/acme-example', valid_until: null, dimension: 'pricing' },
          ],
          { activeOnly: true },
        );
        expect(activePricing.map(r => r.id)).toEqual([ids.acme_p1!, ids.acme_p2!, ids.acme_p3!]);
      });

      test('compensation history works on an unbacked key and applySlotEnds drops ended stints for activeOnly', async () => {
        const rows = await local("List Bob Example's salaries, oldest first.");
        const order = ['$120,000', '$155,000', '$190,000'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(headOf(rows, '$120,000')).toBe(head('2022-01-01', '2023-06-01', '2023-01-01'));
        expect(headOf(rows, '$155,000')).toBe(head('2023-06-01', '2025-01-01', '2024-01-01'));
        expect(rows.join('\n')).not.toContain('$99,000');

        const active = await applySlotEnds(
          engine,
          { sourceId, worldOnly: false, excludePrivate: false },
          [
            { id: ids.bob_c1!, source_id: sourceId, entity_slug: 'bob-example', valid_until: null, dimension: 'compensation' },
            { id: ids.bob_c2!, source_id: sourceId, entity_slug: 'bob-example', valid_until: null, dimension: 'compensation' },
            { id: ids.bob_c3!, source_id: sourceId, entity_slug: 'bob-example', valid_until: null, dimension: 'compensation' },
          ],
          { activeOnly: true },
        );
        expect(active.map(r => r.id)).toEqual([ids.bob_c3!]);
      });

      test('ambiguous unbacked key across two sources returns none', async () => {
        const both = (await block("List Bob Example's salaries, oldest first.", [sourceId, otherSource])).map(r => r.chunk_text ?? '').join('\n');
        expect(both).not.toContain('$120,000');
        expect(both).not.toContain('$99,000');
      });
    });

    describe('general temporal-history arm for unslotted dated facts', () => {
      test('unslotted dimension-cue query surfaces all stints even without repeating the query word or slots', async () => {
        const rows = await local("In plain words, what is the history of Carol Example's salary over time?");
        const order = ['$110,000', '$135,000', '$165,000'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        expect(rows.join('\n')).not.toContain('golden retriever');
      });

      test('open-attribute unslotted query surfaces all stints even past the 40-row entity pool cutoff', async () => {
        const rows = await local("In plain words, how has Acme Example's primary database changed over time?");
        const order = ['MySQL', 'Postgres', 'CockroachDB'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
      });

      test('zero-lexical-overlap unslotted query recovers all stints via bounded entity-dated fallback', async () => {
        const rows = await local('Which cloud providers has Nova Example used over time?');
        const order = ['AWS', 'GCP'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
      });

      test('typed claim_metric co-groups every dated stint including differently phrased rows', async () => {
        const rows = await local("How has Acme Example's MRR changed over time?");
        const order = ['monthly recurring revenue', '$120k', '$240k'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
      });

      test('multi-dimension history query surfaces both dimensions oldest-first and skips unrelated dimensions', async () => {
        const rows = await local("List Alice Example's job titles and employers over time.");
        const text = rows.join('\n');
        for (const expected of ['junior analyst', 'Northstar Labs', 'staff lead', 'Apex Systems']) {
          expect(text).toContain(expected);
        }
        expect(headOf(rows, 'junior analyst')).toBe(head('2021-01-01', '2023-05-01'));
        expect(headOf(rows, 'Northstar Labs')).toBe(head('2021-01-01', '2023-05-01'));
        expect(text).not.toContain('42 Oak Avenue');
      });

      test('general entity timeline includes unclaimed basename and ended facts, excludes forgotten, withdrawn and quarantined', async () => {
        const q = "In plain words, show Dana Example's timeline over time.";
        const direct = await readSlotHistory(engine, q, { sourceIds: [sourceId], worldOnly: false, excludePrivate: false }, { sourceIds: [sourceId], excludePrivate: false });
        expect(direct).not.toBeNull();
        expect(direct!.rows.map(r => r.fact).join('\n')).not.toContain('astrological sign');
        const rows = await local(q);
        const order = ['Payments initiative', 'Mobile division', 'Platform division'].map(v => rows.findIndex(r => r.includes(v)));
        expect(order.every(i => i >= 0)).toBe(true);
        expect([...order].sort((a, b) => a - b)).toEqual(order);
        const text = rows.join('\n');
        expect(text).not.toContain('secret prototype');
        expect(text).not.toContain('Hardware division');
        expect(text).not.toContain('astrological sign');
      });
    });

    describe('current-value non-regression and budget bounds', () => {
      test('present-tense and current-value queries never surface ended historical stints', async () => {
        const curPlans = (await local("What are Acme Example's plans?")).join('\n');
        expect(curPlans).toContain('Starter, Pro, and Enterprise');
        expect(curPlans).not.toContain('Legacy Bronze');

        const curPricing = (await local("What is Acme Example's current pricing?")).join('\n');
        expect(curPricing).not.toContain('100 Market Street');

        const curComp = (await local('In plain words, which salary does Bob Example receive at the moment?')).join('\n');
        expect(curComp).not.toContain('$120,000');
        expect(curComp).not.toContain('$155,000');

        const curSalary = (await local('In plain words, what salary does Carol Example receive at the moment?')).join('\n');
        expect(curSalary).not.toContain('$110,000');
      });

      test('general temporal-history arm stays strictly inside row cap and token share', async () => {
        const budget = 1200;
        const rows = await block("How has Acme Example's primary database changed over time?", [sourceId], budget, 2);
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.length).toBeLessThanOrEqual(2);
        expect(rows.reduce((n, r) => n + resultTokens(r as never), 0)).toBeLessThanOrEqual(Math.floor(budget * QUERY_FACTS_BLOCK_SHARE));
      });
    });

    describe('read policy and entity-views decoupling', () => {
      test('remote caller sees no private unslotted dated facts and no history of a private page', async () => {
        const carolRemote = await remote("What is the history of Carol Example's salary?");
        expect(carolRemote).toContain('$110,000');
        expect(carolRemote).toContain('$165,000');
        expect(carolRemote).not.toContain('private bonus');

        expect((await local("Show Erin Example's timeline.")).join('\n')).toContain('eu-west');
        const erinRemote = await remote("Show Erin Example's timeline.");
        expect(erinRemote).not.toContain('eu-west');
      });

      test('a private page written later at an unbacked key hides its unslotted history from remote callers', async () => {
        await insertFact('grace_u1', 'Grace Example switched cloud hosting to Fly.', 'grace-example', '2024-01-01');
        expect(await remote("Show Grace Example's timeline.")).toContain('Fly');
        await putPage(engine, sourceId, 'people/grace-example', page('person', 'Grace Example', 'Private profile.', 'visibility: private\n'));
        expect((await local("Show Grace Example's timeline.")).join('\n')).toContain('Fly');
        expect(await remote("Show Grace Example's timeline.")).not.toContain('Fly');
      });

      test('member-scoped caller sees unslotted history on its own readable_by page; another member does not', async () => {
        const q = "How has Frank Example's billing tier changed over time?";
        const alice = (await asMember('alice-example', q)).join('\n');
        expect(alice).toContain('Basic billing tier');
        expect(alice).toContain('Custom billing tier');
        const bob = (await asMember('bob-example', q)).join('\n');
        expect(bob).toContain('Basic billing tier');
        expect(bob).not.toContain('Custom billing tier');
      });

      test('entityTimeline and entityConflicts remain independent and intact on widened dimensions', async () => {
        const viewOpts = { sourceIds: [sourceId], worldOnlyFacts: false, excludePrivate: false };
        const tl = await entityTimeline(engine, 'companies/acme-example', { ...viewOpts, limit: 200 });
        expect(tl.found).toBe(true);
        expect(tl.events.some(e => e.text.includes('$79/mo'))).toBe(true);
        const cf = await entityConflicts(engine, 'companies/acme-example', viewOpts);
        expect(cf.found).toBe(true);
        expect(cf.conflicts.some(c => c.attribute === 'dimension:pricing')).toBe(true);
      });

      test('multi-valued policy rows are never auto-ended by applySlotEnds when another policy updates', async () => {
        const entity = 'companies/acme-policy-test';
        await putPage(engine, sourceId, entity, page('company', 'Acme Policy Test', 'Policy test company.'));
        await insertFact('pol_refund', 'Acme Policy Test has a 30-day refund window.', entity, '2023-01-01', { slot: ['policy', '30-day refund window'] });
        await insertFact('pol_sla', 'Acme Policy Test updated its SLA to 99.9%.', entity, '2024-06-01', { slot: ['policy', '99.9% SLA'] });
        const kept = await applySlotEnds(
          engine,
          { sourceIds: [sourceId], worldOnly: false, excludePrivate: false },
          [
            { id: ids.pol_refund!, source_id: sourceId, entity_slug: entity, dimension: 'policy', valid_until: null },
            { id: ids.pol_sla!, source_id: sourceId, entity_slug: entity, dimension: 'policy', valid_until: null },
          ],
          { activeOnly: true },
        );
        expect(kept.map(r => r.id)).toEqual([ids.pol_refund!, ids.pol_sla!]);
      });

      test('current-value query mentioning changes vetoes ended facts in the rendered facts block', async () => {
        const entity = 'companies/acme-current-policy';
        await putPage(engine, sourceId, entity, page('company', 'Acme Current Policy', 'Policy page.'));
        await insertFact('cur_pol_old', 'Acme Current Policy refund policy was a 30-day return window before the changes.', entity, '2023-01-01', {
          factSource: 'cli:extract-facts',
          validUntil: '2024-01-01',
        });
        await insertFact('cur_pol_new', 'Acme Current Policy refund policy is a 14-day return window.', entity, '2024-01-01', {
          factSource: 'cli:extract-facts',
        });
        const rows = await block("What is Acme Current Policy's current refund policy after the changes?", [sourceId]);
        const joined = rows.map(r => r.chunk_text ?? '').join('\n');
        expect(joined).toContain('14-day return window');
        expect(joined).not.toContain('30-day return window');
      });

      test('point-in-time query prioritizes the named year even behind 45 newer observations', async () => {
        const entity = 'companies/meridian-example';
        await putPage(engine, sourceId, entity, page('company', 'Meridian Example', 'Logistics company.'));
        await insertFact('vol_2019', 'Meridian Example annual volume was 12000 units.', entity, '2019-06-15', {
          factSource: 'cli:extract-facts',
          claimMetric: 'volume',
        });
        for (let i = 0; i < 45; i++) {
          const year = 2020 + Math.floor(i / 10);
          const month = String((i % 10) + 1).padStart(2, '0');
          await insertFact(`vol_new_${i}`, `Meridian Example monthly volume was ${50000 + i * 100} units.`, entity, `${year}-${month}-01`, {
            factSource: 'cli:extract-facts',
            claimMetric: 'volume',
          });
        }
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const res = await readSlotHistory(engine, 'What was Meridian Example volume in 2019?', scope, { sourceIds: [sourceId], excludePrivate: false }, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('12000 units');
        const rendered = (await block('What was Meridian Example volume in 2019?', [sourceId], 5500, 10)).map(r => r.chunk_text ?? '').join('\n');
        expect(rendered).toContain('12000 units');
      });

      test('co-group metric expansion keeps direct topic matches ahead of co-group rows before truncation', async () => {
        const entity = 'companies/northstar-example';
        await putPage(engine, sourceId, entity, page('company', 'Northstar Example', 'Delivery company.'));
        await insertFact('wknd_1', 'Northstar Example weekend volume reached 8400 orders.', entity, '2023-05-06', {
          factSource: 'cli:extract-facts',
          claimMetric: 'volume',
        });
        for (let i = 0; i < 45; i++) {
          const year = 2024 + Math.floor(i / 25);
          const month = String((i % 12) + 1).padStart(2, '0');
          const day = String((i % 20) + 1).padStart(2, '0');
          await insertFact(`wkdy_${i}`, `Northstar Example weekday volume reached ${2000 + i} orders.`, entity, `${year}-${month}-${day}`, {
            factSource: 'cli:extract-facts',
            claimMetric: 'volume',
          });
        }
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const res = await readSlotHistory(engine, 'Show Northstar Example weekend history', scope, { sourceIds: [sourceId], excludePrivate: false }, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('8400 orders');
      });

      test('tagSlots keeps the write-path schema and output acceptance pinned to TAGGED_SLOT_DIMENSIONS', async () => {
        expect([...TAGGED_SLOT_DIMENSIONS] as string[]).toEqual([...SLOT_DIMENSIONS]);
        const seenSchemas: unknown[] = [];
        __setChatTransportForTests(async opts => {
          seenSchemas.push(opts.responseSchema);
          expect(opts.system).toBe(SLOT_TAG_SYSTEM);
          const text = JSON.stringify({
            slots: [
              { i: 1, dimension: 'role', value: 'Principal Engineer' },
              { i: 2, dimension: 'compensation', value: '$250,000' },
              { i: 3, dimension: 'policy', value: '30-day refund window' },
            ],
          });
          return {
            text,
            blocks: [{ type: 'text', text }],
            stopReason: 'end',
            model: 'test:stub',
            providerId: 'test',
            usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 },
          } as ChatResult;
        });
        try {
          const out = await tagSlots<
            { fact: string; kind: string; entity_slug: string; dimension?: string | null; value?: string | null }
          >(
            engine,
            sourceId,
            [
              { fact: 'Dana Example became Principal Engineer.', kind: 'fact', entity_slug: 'people/dana-example' },
              { fact: 'Dana Example salary increased to $250,000.', kind: 'fact', entity_slug: 'people/dana-example' },
              { fact: 'Dana Example prefers a 30-day refund policy.', kind: 'fact', entity_slug: 'people/dana-example' },
            ],
            [true, true, true],
          );
          expect(out.called).toBe(true);
          expect(out.failed).toBe(false);
          expect(out.rows[0]?.dimension).toBe('role');
          expect(out.rows[1]?.dimension).toBe('compensation');
          expect(out.rows[2]?.dimension).toBeUndefined();
          const enumVals = (seenSchemas[0] as { schema?: { properties?: { slots?: { items?: { properties?: { dimension?: { enum?: string[] } } } } } } })
            ?.schema?.properties?.slots?.items?.properties?.dimension?.enum;
          expect(enumVals).toEqual([...TAGGED_SLOT_DIMENSIONS]);
        } finally {
          __setChatTransportForTests(null);
          resetGateway();
        }
      });

      test('present-day timeline endpoints ("from 2020 to today") still admit ended prices', async () => {
        const entity = 'companies/range-price-co';
        await putPage(engine, sourceId, entity, page('company', 'Range Price Co', 'Pricing history company.'));
        await insertFact('rp_old', 'Range Price Co charged $15/mo in 2020.', entity, '2020-01-01', {
          factSource: 'cli:extract-facts',
          validUntil: '2023-01-01',
        });
        await insertFact('rp_cur', 'Range Price Co changed pricing to $35/mo.', entity, '2023-01-01', {
          factSource: 'cli:extract-facts',
        });
        const rendered = (await block("How has Range Price Co's price changed from 2020 to today?", [sourceId])).map(r => r.chunk_text ?? '').join('\n');
        expect(rendered).toContain('$15/mo');
        expect(rendered).toContain('$35/mo');
      });

      test('directional "before March 2020" ranks the preceding stint ahead of the March 1 stint', async () => {
        const entity = 'people/claire-before-example';
        await putPage(engine, sourceId, entity, page('person', 'Claire Before Example', 'Person profile.'));
        await insertFact('cb_prior', 'Claire Before Example was Lead Designer.', entity, '2018-06-01', { slot: ['role', 'Lead Designer'] });
        await insertFact('cb_mar', 'Claire Before Example was promoted to VP Design.', entity, '2020-03-01', { slot: ['role', 'VP Design'] });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const res = await readSlotHistory(engine, 'What role did Claire Before Example have before March 2020?', scope, { sourceIds: [sourceId], excludePrivate: false }, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('Lead Designer');
      });

      test('point-in-time query merges slotted and unslotted pools by window match so a March 2020 unslotted role beats a 2023 slotted role', async () => {
        const entity = 'people/martin-merge-example';
        await putPage(engine, sourceId, entity, page('person', 'Martin Merge Example', 'Person profile.'));
        await insertFact('mm_2020', 'Martin Merge Example held the role of Staff Architect in March 2020.', entity, '2020-03-10', {
          factSource: 'cli:extract-facts',
        });
        await insertFact('mm_2023', 'Martin Merge Example became CTO.', entity, '2023-04-01', { slot: ['role', 'CTO'] });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const res = await readSlotHistory(engine, 'What role did Martin Merge Example hold in March 2020?', scope, { sourceIds: [sourceId], excludePrivate: false }, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('Staff Architect');
      });

      test('disjoint multi-year comparison (2019 and 2023) reserves both years in SQL even behind 205 intervening 2022 rows', async () => {
        const entity = 'companies/disjoint-policy-co';
        await putPage(engine, sourceId, entity, page('company', 'Disjoint Policy Co', 'Policy archive.'));
        await insertFact('dp_2019', 'Disjoint Policy Co refund policy was 60 days in 2019.', entity, '2019-05-01', { factSource: 'cli:extract-facts' });
        await insertFact('dp_2023', 'Disjoint Policy Co refund policy was 14 days in 2023.', entity, '2023-05-01', { factSource: 'cli:extract-facts' });
        for (let i = 0; i < 205; i++) {
          const month = String((i % 12) + 1).padStart(2, '0');
          const day = String((i % 28) + 1).padStart(2, '0');
          await insertFact(`dp_2022_${i}`, `Disjoint Policy Co policy audit note ${i} in 2022.`, entity, `2022-${month}-${day}`, { factSource: 'cli:extract-facts' });
        }
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const res = await readSlotHistory(engine, 'Compare Disjoint Policy Co policy in 2019 and 2023', scope, { sourceIds: [sourceId], excludePrivate: false }, '2026-11-17');
        expect(res).not.toBeNull();
        const topTwo = res!.rows.slice(0, 2).map(r => r.fact).join('\n');
        expect(topTwo).toContain('60 days in 2019');
        expect(topTwo).toContain('14 days in 2023');
      });

      test('recording an office address never closes a still-valid home address in applySlotEnds', async () => {
        const entity = 'people/clara-address-example';
        await putPage(engine, sourceId, entity, page('person', 'Clara Address Example', 'Contact page.'));
        await insertFact('addr_home', 'Clara Address Example home address is 12 Oak St.', entity, '2024-01-10', { slot: ['address', '12 Oak St'], page: 'conversations/talk-1' });
        await insertFact('addr_office', 'Clara Address Example office address is 500 Market St.', entity, '2024-02-15', { slot: ['address', '500 Market St'], page: 'conversations/talk-1' });
        const kept = await applySlotEnds(
          engine,
          { sourceIds: [sourceId], worldOnly: false, excludePrivate: false },
          [
            { id: ids.addr_home!, source_id: sourceId, entity_slug: entity, dimension: 'address', valid_until: null },
            { id: ids.addr_office!, source_id: sourceId, entity_slug: entity, dimension: 'address', valid_until: null },
          ],
          { activeOnly: true },
        );
        expect(kept.map(r => r.id)).toEqual([ids.addr_home!, ids.addr_office!]);
      });

      test('as-of and since bare-year queries ("as of 2020", "since 2020") admit history through readSlotHistory', async () => {
        const entity = 'companies/cedar-budget-co';
        await putPage(engine, sourceId, entity, page('company', 'Cedar Budget Co', 'Finance profile.'));
        await insertFact('cb_price_2020', 'Cedar Budget Co price was $19/mo.', entity, '2020-04-01', { slot: ['pricing', '$19/mo'] });
        await insertFact('cb_price_2024', 'Cedar Budget Co raised price to $39/mo.', entity, '2024-04-01', { slot: ['pricing', '$39/mo'] });
        await insertFact('cb_budget_2020', 'Cedar Budget Co budget was $200k.', entity, '2020-02-01', { slot: ['budget', '$200k'] });
        await insertFact('cb_budget_2024', 'Cedar Budget Co increased budget to $600k.', entity, '2024-02-01', { slot: ['budget', '$600k'] });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        const asOf2020 = await readSlotHistory(engine, 'What was the Cedar Budget Co price as of 2020?', scope, readScope, '2026-11-17');
        expect(asOf2020).not.toBeNull();
        expect(asOf2020!.rows[0]?.fact).toContain('$19/mo');
        const since2020 = await readSlotHistory(engine, 'What has the Cedar Budget Co budget been since 2020?', scope, readScope, '2026-11-17');
        expect(since2020).not.toBeNull();
        expect(since2020!.rows.map(r => r.fact).join('\n')).toContain('$200k');
        expect(since2020!.rows.map(r => r.fact).join('\n')).toContain('$600k');
      });

      test('multi-year comparison gives each window its #1 applicable row (including carry-forward) ahead of any window #2 under a 2-row cap', async () => {
        const entity = 'companies/carry-compare-co';
        await putPage(engine, sourceId, entity, page('company', 'Carry Compare Co', 'Budget history.'));
        await insertFact('cc_jan19', 'Carry Compare Co budget was $100k.', entity, '2019-01-01', { slot: ['budget', '$100k'] });
        await insertFact('cc_aug19', 'Carry Compare Co raised budget to $200k.', entity, '2019-08-01', { slot: ['budget', '$200k'] });
        await insertFact('cc_jan21', 'Carry Compare Co updated budget to $300k.', entity, '2021-01-01', { slot: ['budget', '$300k'] });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        const res = await readSlotHistory(engine, 'Compare Carry Compare Co budgets in 2019 and 2023', scope, readScope, '2026-11-17');
        expect(res).not.toBeNull();
        const topTwo = res!.rows.slice(0, 2).map(r => r.fact).join('\n');
        expect(topTwo).toContain('$200k');
        expect(topTwo).toContain('$300k');
        // Unslotted carry-forward variant through SQL path too
        const unslottedEntity = 'companies/carry-unslotted-co';
        await putPage(engine, sourceId, unslottedEntity, page('company', 'Carry Unslotted Co', 'Tariff archive.'));
        await insertFact('cu_jan19', 'Carry Unslotted Co tariff was $10/mo.', unslottedEntity, '2019-01-01', { factSource: 'cli:extract-facts', validUntil: '2019-08-01' });
        await insertFact('cu_aug19', 'Carry Unslotted Co tariff was $20/mo.', unslottedEntity, '2019-08-01', { factSource: 'cli:extract-facts', validUntil: '2021-01-01' });
        await insertFact('cu_jan21', 'Carry Unslotted Co tariff was $30/mo.', unslottedEntity, '2021-01-01', { factSource: 'cli:extract-facts' });
        const resU = await readSlotHistory(engine, 'Compare Carry Unslotted Co tariff in 2019 and 2023', scope, readScope, '2026-11-17');
        expect(resU).not.toBeNull();
        const topTwoU = resU!.rows.slice(0, 2).map(r => r.fact).join('\n');
        expect(topTwoU).toContain('$20/mo');
        expect(topTwoU).toContain('$30/mo');
      });

      test('past-reference question ("before her current job") still admits ended facts in the rendered facts block', async () => {
        const entity = 'people/nora-prior-example';
        await putPage(engine, sourceId, entity, page('person', 'Nora Prior Example', 'Profile.'));
        await insertFact('np_old', 'Nora Prior Example worked at OldCorp before her current job.', entity, '2019-01-01', {
          factSource: 'cli:extract-facts',
          validUntil: '2022-01-01',
        });
        await insertFact('np_cur', 'Nora Prior Example works at NewCorp.', entity, '2022-01-01', {
          factSource: 'cli:extract-facts',
        });
        const rendered = (await block('Where did Nora Prior Example work before her current job?', [sourceId])).map(r => r.chunk_text ?? '').join('\n');
        expect(rendered).toContain('OldCorp');
      });

      test('bare non-temporal numbers (2000 or more, $2020) and plural managers never fire history or leak ended facts', async () => {
        const entity = 'companies/harbor-count-co';
        await putPage(engine, sourceId, entity, page('company', 'Harbor Count Co', 'Customer stats and leadership.'));
        await insertFact('hc_cust_old', 'Harbor Count Co had 500 customers previously.', entity, '2020-01-01', { factSource: 'cli:extract-facts', validUntil: '2022-01-01' });
        await insertFact('hc_cust_cur', 'Harbor Count Co has 2500 active customers.', entity, '2025-01-01', { factSource: 'cli:extract-facts' });
        await insertFact('hc_mgr_old', 'Harbor Count Co manager was Sam Prior.', entity, '2020-01-01', { factSource: 'cli:extract-facts', validUntil: '2023-01-01' });
        await insertFact('hc_mgr_cur', 'Harbor Count Co managers are Pat Current and Lee Current.', entity, '2024-01-01', { factSource: 'cli:extract-facts' });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        expect(await readSlotHistory(engine, 'How many customers does Harbor Count Co have, 2000 or more?', scope, readScope, '2026-11-17')).toBeNull();
        expect(await readSlotHistory(engine, 'Is $2020 the price of the Harbor Count Co annual plan?', scope, readScope, '2026-11-17')).toBeNull();
        expect(await readSlotHistory(engine, "Who are Harbor Count Co's managers?", scope, readScope, '2026-11-17')).toBeNull();
        const custRows = (await block('How many customers does Harbor Count Co have, 2000 or more?', [sourceId])).map(r => r.chunk_text ?? '').join('\n');
        expect(custRows).not.toContain('500 customers');
        const mgrRows = (await block("Who are Harbor Count Co's managers?", [sourceId])).map(r => r.chunk_text ?? '').join('\n');
        expect(mgrRows).not.toContain('Sam Prior');
      });

      test('orderSlotStints delegates end derivation to deriveSlotEnds so restated ended stints do not outrank active carry-forward stints', async () => {
        const entity = 'people/owen-restate-example';
        await putPage(engine, sourceId, entity, page('person', 'Owen Restate Example', 'Career profile.'));
        await insertFact('or_d1', 'Owen Restate Example worked as Designer.', entity, '2018-01-01', { slot: ['role', 'Designer'], page: 'conversations/talk-1' });
        await insertFact('or_d2', 'Owen Restate Example remained Designer.', entity, '2019-01-01', { slot: ['role', 'Designer'], page: 'conversations/talk-1' });
        await insertFact('or_eng', 'Owen Restate Example became Engineer.', entity, '2020-01-01', { slot: ['role', 'Engineer'], page: 'conversations/talk-1' });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        const res = await readSlotHistory(engine, 'What role did Owen Restate Example have in 2023?', scope, readScope, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('Engineer');
      });

      test('half-open valid_until boundary excludes a stint ending exactly at window.start (2023-01-01)', async () => {
        const entity = 'companies/boundary-tariff-co';
        await putPage(engine, sourceId, entity, page('company', 'Boundary Tariff Co', 'Tariff archive.'));
        await insertFact('bt_ended', 'Boundary Tariff Co tariff was $15/mo through 2022.', entity, '2021-01-01', { factSource: 'cli:extract-facts', validUntil: '2023-01-01' });
        await insertFact('bt_active', 'Boundary Tariff Co tariff was $25/mo starting late 2022.', entity, '2022-06-01', { factSource: 'cli:extract-facts' });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        const res = await readSlotHistory(engine, 'What was Boundary Tariff Co tariff in 2023?', scope, readScope, '2026-11-17');
        expect(res).not.toBeNull();
        expect(res!.rows[0]?.fact).toContain('$25/mo');
      });

      test('ontology alias dimension (salary) is retained when querying canonical dimension compensation', async () => {
        const entity = 'people/tessa-alias-example';
        await putPage(engine, sourceId, entity, page('person', 'Tessa Alias Example', 'Comp archive.'));
        await insertFact('ta_old', 'Tessa Alias Example earned $105,000.', entity, '2021-01-01', { slot: ['salary', '$105,000'] });
        await insertFact('ta_new', 'Tessa Alias Example raised compensation to $145,000.', entity, '2024-01-01', { slot: ['compensation', '$145,000'] });
        const scope = { sourceIds: [sourceId], worldOnly: false, excludePrivate: false };
        const readScope = { sourceIds: [sourceId], excludePrivate: false };
        const res = await readSlotHistory(engine, "How has Tessa Alias Example's compensation changed over time?", scope, readScope, '2026-11-17');
        expect(res).not.toBeNull();
        const facts = res!.rows.map(r => r.fact).join('\n');
        expect(facts).toContain('$105,000');
        expect(facts).toContain('$145,000');
      });

      test('a failed general temporal-history read marks rows history_unavailable and reports facts_history_unavailable', async () => {
        const q = "In plain words, how has Acme Example's primary database changed over time?";
        const failing = new Proxy(engine, {
          get(target, prop) {
            // The dated entity read: the typed reader on an engine that has it, the raw SQL text otherwise.
            if (prop === 'listFactsForRelevance') {
              return (q: { arm?: string }) => q?.arm === 'entity_dated'
                ? Promise.reject(new Error('general history read failed'))
                : target.listFactsForRelevance(q as Parameters<BrainEngine['listFactsForRelevance']>[0]);
            }
            if (prop === 'executeRaw') {
              return (sql: string, params?: unknown[]) => sql.includes("COALESCE(f.dim_status, 'active') = 'active'")
                ? Promise.reject(new Error('general history read failed'))
                : target.executeRaw(sql, params);
            }
            const v = (target as unknown as Record<string, unknown>)[prop as string];
            return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
          },
        }) as BrainEngine;
        const rows = ((await applyFactsBlock(failing, q, [], { sourceIds: [sourceId], remote: false, budget: 5500, tokenBudget: 5500, rowCap: async () => 50 })) as Row[])
          .filter(r => r.result_type === 'fact');
        expect(rows.length).toBeGreaterThan(0);
        expect(rows.every(r => r.fact_row?.history_unavailable)).toBe(true);
      });
    });
  });
}
