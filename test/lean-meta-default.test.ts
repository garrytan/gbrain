/**
 * Lean default MCP payloads and opt-in full metadata (`include_meta: true`, GST-4959).
 *
 * 1. Protects: remote MCP callers receive compact entity cards, recall results,
 *    and `_meta` by default (no routine timings, delivery stats, default access,
 *    or ride-along hot memory), while preserving every active safety, trust,
 *    degraded, room, paging, and citation signal. Passing `include_meta: true`
 *    (on verbs, starter, or full) or `_meta.include_meta: true` restores the
 *    full verbose payload; `remote: false` and `thinClient: true` stay full.
 * 2. Fails when: verbose diagnostics leak into lean defaults, active degraded/
 *    safety/trust/access signals are stripped in lean mode, `include_meta: true`
 *    fails on a narrower surface or fails to restore full metadata, or
 *    `_meta.hot_memory: "off"` is bypassed by `include_meta: true`.
 * 3. Real seams: `dispatchToolCall` across `verbs`/`starter`/`full` surfaces on
 *    an in-memory keyless PGLite brain plus `formatEntityResult` and pure helpers.
 */
import { withConfig } from './helpers/long-page-fixture.ts';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { extractStaleFromDB } from '../src/commands/extract.ts';
import { operations } from '../src/core/operations.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { getBrainHotMemoryMeta, __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { __resetProcessNoticeLedgerForTests } from '../src/core/notice-ledger.ts';
import { formatEntityResult } from '../src/cli/entity-format.ts';
import {
  hasNonDefaultAccess,
  includeFullMeta,
  leanDeliveredField,
  leanEntityCard,
  leanResponseMeta,
  leanRetrievalMeta,
  recallDeliveredField,
  resolveDispatchMetaMode,
  shouldKeepDeliveryMeta,
  stripResponseMetaParams,
} from '../src/core/lean-meta.ts';
import { asOwner } from './helpers/owner-tier.ts';
import { withEnv } from './helpers/with-env.ts';

describe('lean-meta pure helpers', () => {
  test('includeFullMeta precedence: explicit param > _meta > ctx.includeMeta > local/thin > lean', () => {
    expect(includeFullMeta({ remote: true })).toBe(false);
    expect(includeFullMeta({ remote: false })).toBe(true);
    expect(includeFullMeta({ remote: true, thinClient: true })).toBe(true);
    expect(includeFullMeta({ remote: true, includeMeta: true })).toBe(true);
    expect(includeFullMeta({ remote: false, includeMeta: false })).toBe(false);
    expect(includeFullMeta({ remote: true }, { include_meta: true })).toBe(true);
    expect(includeFullMeta({ remote: false }, { include_meta: false })).toBe(false);
    expect(includeFullMeta({ remote: true }, { _meta: { include_meta: true } })).toBe(true);
    expect(includeFullMeta({ remote: true, includeMeta: true }, { include_meta: false })).toBe(false);
  });

  test('hasNonDefaultAccess is false only for default unbound single-user access', () => {
    expect(hasNonDefaultAccess({ member: null, groups: [], audience: null, policy_rev: null, relaxation: 'none' })).toBe(false);
    expect(hasNonDefaultAccess({ member: 'alice-example', groups: [], audience: null, policy_rev: null, relaxation: 'none' })).toBe(true);
    expect(hasNonDefaultAccess({ member: null, groups: ['team-a'], audience: null, policy_rev: null, relaxation: 'none' })).toBe(true);
    expect(hasNonDefaultAccess({ member: null, groups: [], audience: ['guest'], policy_rev: null, relaxation: 'none' })).toBe(true);
    expect(hasNonDefaultAccess({ member: null, groups: [], audience: null, policy_rev: { default: 1 }, relaxation: 'none' })).toBe(true);
    expect(hasNonDefaultAccess({ member: null, groups: [], audience: null, policy_rev: null, relaxation: 'owner' })).toBe(true);
    expect(hasNonDefaultAccess({ member: null, groups: [], audience: null, policy_rev: null, relaxation: 'none', requester_scope: { code: 'warn' } })).toBe(true);
  });

  test('leanRetrievalMeta strips diagnostics and preserves active signals', () => {
    expect(leanRetrievalMeta({
      returned_count: 4,
      retrieved_count: 4,
      vector_enabled: false,
      expansion_applied: false,
      cache: 'disabled',
      rows: 'lean',
      keyword_total: 4,
      keyword_truncated: false,
      token_budget: { budget: 4000, used: 145, dropped: 0, kept: 4 },
      degraded: [{ stage: 'embed_unavailable', reason: 'embedding_disabled' }, { stage: 'reranker_skipped', reason: 'no_key' }],
      projection_readiness: { status: 'ready', ready: true },
      delivery: { dropped: 0, fallbacks: [] },
      timings: { total_ms: 50, stages_ms: { setup: 10 } },
      crag: { confidence: 'high', escalated: false },
      freshness: [{ source_id: 'default', state: 'current', observed_head: 'abc', observed_at: null, mode: 'hook', held_count: 0 }],
    })).toBeUndefined();

    const active = leanRetrievalMeta({
      returned_count: 2,
      degraded: [{ stage: 'embed_unavailable', reason: 'provider_error' }, { stage: 'reranker_skipped' }],
      rerank_degraded: { reason: 'timeout', fallback: 'fused_order', calls_this_session: 1 },
      coverage: { held_files: 1, could_affect: { held_files: 1 } },
      token_budget: { budget: 1000, used: 900, dropped: 3, kept: 2 },
      projection_readiness: { status: 'projection_pending', ready: false },
      freshness: [
        { source_id: 'clean', state: 'current', observed_head: 'aaa', observed_at: null, mode: 'hook', held_count: 0 },
        { source_id: 'lagging', state: 'behind', observed_head: 'bbb', observed_at: null, mode: 'hook', held_count: 0 },
        { source_id: 'held', state: 'current', observed_head: 'ccc', observed_at: null, mode: 'hook', held_count: 2 },
      ],
      crag: { confidence: 'weak', reason: 'low_top_score', escalated: true, escalate_to_think: true },
      delivery: { dropped: 1, fallbacks: ['long_page_over_budget'] },
      match: 'keyword',
      total: 12,
      truncated: true,
      next: { query: 'x', match: 'keyword', cursor: 'abc' },
      timings: { total_ms: 99 },
    });
    expect(active).toEqual({
      degraded: [{ stage: 'embed_unavailable', reason: 'provider_error' }],
      rerank_degraded: { reason: 'timeout', fallback: 'fused_order', calls_this_session: 1 },
      coverage: { held_files: 1, could_affect: { held_files: 1 } },
      token_budget: { budget: 1000, used: 900, dropped: 3, kept: 2 },
      projection_readiness: { status: 'projection_pending', ready: false },
      freshness: [
        { source_id: 'lagging', state: 'behind', observed_head: 'bbb', observed_at: null, mode: 'hook', held_count: 0 },
        { source_id: 'held', state: 'current', observed_head: 'ccc', observed_at: null, mode: 'hook', held_count: 2 },
      ],
      crag: { confidence: 'weak', reason: 'low_top_score', escalated: true, escalate_to_think: true },
      delivery: { dropped: 1, fallbacks: ['long_page_over_budget'] },
      match: 'keyword',
      total: 12,
      truncated: true,
      next: { query: 'x', match: 'keyword', cursor: 'abc' },
    });
    expect(leanResponseMeta({ warnings: [{ code: 'w' }], retrieval: { returned_count: 1 } })).toEqual({ warnings: [{ code: 'w' }] });
  });

  test('leanDeliveredField, recallDeliveredField, and shouldKeepDeliveryMeta preserve citations and active signals', () => {
    expect(leanDeliveredField({ unit: 'chunk', tokens: 30, truncated: false, reason: 'not_conversation' })).toBeUndefined();
    expect(leanDeliveredField({ unit: 'chunk', tokens: 30, truncated: true, reason: 'budget' })).toEqual({ truncated: true });
    expect(leanDeliveredField({ unit: 'section', tokens: 300, truncated: false, reason: 'long_page' })).toEqual({ unit: 'section', reason: 'long_page' });
    expect(recallDeliveredField({
      unit: 'chunk',
      chunk_ids: [11, 12],
      match_spans: [{ chunk_id: 11, start: 0, end: 40 }],
      tokens: 80,
      truncated: false,
      revision: 'rev1',
      unmapped_chunk_ids: [12],
      reason: 'not_conversation',
    }, false)).toEqual({
      chunk_ids: [11, 12],
      match_spans: [{ chunk_id: 11, start: 0, end: 40 }],
      revision: 'rev1',
      unmapped_chunk_ids: [12],
    });
    expect(recallDeliveredField({ unit: 'chunk', chunk_ids: [], match_spans: [], tokens: 10, truncated: false }, false)).toBeUndefined();
    expect(shouldKeepDeliveryMeta({ dropped: 0, fallbacks: [] })).toBe(false);
    expect(shouldKeepDeliveryMeta({ dropped: 1, fallbacks: [] })).toBe(true);
    expect(shouldKeepDeliveryMeta({ dropped: 0, fallbacks: ['long_page_over_budget'] })).toBe(true);
  });

  test('leanEntityCard keeps safety/degraded fields and drops verbose optional metadata', () => {
    const base = {
      entity: { slug: 'people/alice-example', title: 'Alice Example', type: 'person', source_id: 'default' },
      trust_tier: 'operator_curated' as const,
      origin: 'managed_file_import',
      precedence: 'curated',
      aka: ['Alice'],
      summary: 'Alice leads engineering.',
      last_touched: { updated_at: '2026-04-25T00:00:00Z', last_retrieved_at: null, last_timeline_date: null },
      open_threads: [],
      edges: [
        { type: 'works_at', direction: 'out' as const, slug: 'companies/acme-example', context: 'Long snippet here', status: 'live', since: null, until: null },
        { type: 'worked_at', direction: 'out' as const, slug: 'companies/old-example', context: 'Old snippet', status: 'ended', since: '2020-01-01', until: '2023-06-01' },
      ],
      backlink_count: 3,
      active_fact_count: 1,
      referenced_by_count: 3,
      referenced_by: [{ canonical_type: 'note', total: 3, rows: [] }],
      coverage: { state: 'complete' as const, scanned_pages: 4, pending_pages: 0, last_sweep_at: '2026-04-25T00:00:00Z' },
      aka_sources: [{ alias: 'Alice', origin: 'frontmatter' as const, slug: 'people/alice-example' }],
      identity_excerpt: [{ slug: 'people/alice-example', line: 'Alice Example' }],
      alias_guidance: { scope: 'declared_only' as const, names_to_search: ['Alice Example'], note: 'long boilerplate' },
    };
    const lean = leanEntityCard(base as never);
    expect(lean.referenced_by).toBeUndefined();
    expect(lean.referenced_by_count).toBe(3);
    expect(lean.alias_guidance).toBeUndefined();
    expect(lean.aka_sources).toBeUndefined();
    expect(lean.identity_excerpt).toBeUndefined();
    expect(lean.coverage).toBeUndefined();
    expect((lean as unknown as Record<string, unknown>).precedence).toBeUndefined();
    expect(lean.trust_tier).toBe('operator_curated');
    expect(lean.origin).toBe('managed_file_import');
    expect(lean.edges).toEqual([
      { type: 'works_at', direction: 'out', slug: 'companies/acme-example', status: 'live' },
      { type: 'worked_at', direction: 'out', slug: 'companies/old-example', status: 'ended', since: '2020-01-01', until: '2023-06-01' },
    ]);

    const degraded = leanEntityCard({ ...base, coverage: { state: 'pending', pending_pages: 4, last_pass_at: null }, unconfirmed: true } as never);
    expect(degraded.coverage).toEqual({ state: 'pending', pending_pages: 4, last_pass_at: null });
    expect(degraded.unconfirmed).toBe(true);
  });

  test('formatEntityResult formats a lean card without referenced_by without throwing', () => {
    const text = formatEntityResult({
      found: true,
      latency_ms: 5,
      card: {
        entity: { slug: 'people/alice-example', title: 'Alice Example', type: 'person', source_id: 'default' },
        aka: [],
        summary: 'Leads engineering.',
        last_touched: {},
        open_threads: [],
        edges: [{ type: 'works_at', direction: 'out', slug: 'companies/acme-example' }],
        backlink_count: 2,
        active_fact_count: 1,
        referenced_by_count: 2,
      },
    });
    expect(text).toContain('Alice Example (people/alice-example)');
    expect(text).toContain('referenced by 2 page(s)');
  });
});

describe('lean MCP default and include_meta opt-in (PGLite end-to-end)', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('embedding_disabled', 'true');
    await asOwner(engine, async tx => {
      await importFromContent(tx, 'people/alice-example', [
        '---', 'type: person', 'company: "[[companies/acme-example]]"', '---',
        'Alice Example leads engineering at [[companies/acme-example]].',
        'She owns the enterprise pricing roadmap and security review.',
        'Met in San Francisco in April 2026.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'companies/acme-example', [
        '---', 'type: company', '---',
        'Acme Example is a Series B fintech building enterprise billing and pricing tools.',
        '[[people/alice-example]] leads engineering there.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'meetings/2026-04-22-pricing', [
        '---', 'type: meeting', 'date: 2026-04-22', '---',
        'Met with [[people/alice-example]] from [[companies/acme-example]] on enterprise pricing tier.',
        'Security review was due May 1.',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await importFromContent(tx, 'notes/2026-04-25-quote', [
        '---', 'type: note', 'date: 2026-04-25', '---',
        'Sent a 500-seat enterprise pricing quote to [[people/alice-example]] at [[companies/acme-example]].',
      ].join('\n'), { sourceId: 'default', noEmbed: true, forceRechunk: true });
      await tx.insertFact(
        { fact: 'Alice Example prefers quarterly roadmap reviews', kind: 'preference', entity_slug: 'people/alice-example', visibility: 'world', source: 'test' },
        { source_id: 'default' },
      );
    });
  }, 120_000);

  afterAll(async () => { await engine?.disconnect(); });

  const KEYLESS_ENV = {
    GBRAIN_BACKUP_CHECK: '0',
    OPENAI_API_KEY: undefined,
    VOYAGE_API_KEY: undefined,
    GEMINI_API_KEY: undefined,
    COHERE_API_KEY: undefined,
  };
  const starterOpts = () => ({
    remote: true,
    transport: 'stdio' as const,
    sourceId: 'default',
    surface: 'starter' as const,
    allowedOps: allowedOpNames(operations, 'starter'),
    metaHook: getBrainHotMemoryMeta,
  });

  test('pre-extract entity keeps active mention_index degraded notice/stamp while shrinking card body', async () => {
    __resetHotMemoryCacheForTests();
    __resetProcessNoticeLedgerForTests();
    const lean = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example' }, starterOpts()));
    __resetProcessNoticeLedgerForTests();
    const full = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example', include_meta: true }, starterOpts()));

    expect(lean.isError).toBeFalsy();
    expect(full.isError).toBeFalsy();
    const leanBody = JSON.parse(lean.content[0]!.text);
    const fullBody = JSON.parse(full.content[0]!.text);

    // Active degraded coverage, notice, and stamp stay intact in lean mode.
    expect(leanBody.card.coverage?.state).toBe('pending');
    expect((lean._meta as Record<string, unknown>)?.degraded).toEqual({ reasons: ['mention_index'] });
    expect(lean.content.some(c => c.text.includes('[gbrain degraded: mention_index]'))).toBe(true);
    // Verbose card metadata and hot memory/access omit in lean and return in include_meta.
    expect(leanBody.card.referenced_by).toBeUndefined();
    expect(leanBody.card.alias_guidance).toBeUndefined();
    expect(lean._meta?.brain_hot_memory).toBeUndefined();
    expect(lean._meta?.access).toBeUndefined();
    expect(fullBody.card.referenced_by).toBeDefined();
    expect(fullBody.card.alias_guidance).toBeDefined();
    expect(full._meta?.brain_hot_memory).toBeUndefined();
    expect(full._meta?.access).toBeDefined();
    expect(lean.content[0]!.text.length).toBeLessThan(full.content[0]!.text.length * 0.75);
    expect(JSON.stringify(lean).length).toBeLessThan(JSON.stringify(full).length * 0.75);
  });

  test('post-extract clean brain: lean entity, search, query, and recall shrink sharply and include_meta restores full on starter and verbs', async () => {
    await extractStaleFromDB(engine, { dryRun: false, jsonMode: false, quiet: true, catchUp: true });
    __resetHotMemoryCacheForTests();
    __resetProcessNoticeLedgerForTests();

    const entityLean = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example' }, starterOpts()));
    const entityFull = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example', include_meta: true }, starterOpts()));
    expect(entityLean._meta).toBeUndefined();
    expect(JSON.stringify(entityLean).length).toBeLessThan(JSON.stringify(entityFull).length * 0.4);
    const leanCard = JSON.parse(entityLean.content[0]!.text).card;
    expect(leanCard.entity.slug).toBe('people/alice-example');
    expect(leanCard.referenced_by_count).toBeGreaterThan(0);
    expect(leanCard.referenced_by).toBeUndefined();
    expect(leanCard.recent_facts?.length).toBeGreaterThan(0);
    expect(leanCard.trust_tier).toBe('operator_curated');

    // Batch entity names next hint includes include_meta: true on remote so following it yields referenced_by.
    const batchRes = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { names: ['people/alice-example'] }, starterOpts()));
    const batchNext = JSON.parse(batchRes.content[0]!.text).results[0].next;
    expect(batchNext).toEqual({ tool: 'entity', arguments: { name: 'people/alice-example', include_meta: true } });
    const followed = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, batchNext.tool, batchNext.arguments, starterOpts()));
    expect(JSON.parse(followed.content[0]!.text).card.referenced_by?.length).toBeGreaterThan(0);

    for (const op of ['search', 'query'] as const) {
      const lean = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'pricing' }, starterOpts()));
      const full = await withEnv(KEYLESS_ENV, () =>
        dispatchToolCall(engine, op, { query: 'pricing', include_meta: true }, starterOpts()));
      expect(lean._meta).toBeUndefined();
      expect((full._meta?.retrieval as Record<string, unknown>)?.timings).toBeDefined();
      expect(full._meta?.brain_hot_memory).toBeUndefined();
      expect(full._meta?.access).toBeDefined();
      expect(JSON.stringify(lean).length).toBeLessThan(JSON.stringify(full).length * 0.75);
      const rows = JSON.parse(lean.content[0]!.text) as Array<Record<string, unknown>>;
      expect(rows.length).toBe(4);
      for (const r of rows) {
        expect(r.slug).toBeDefined();
        expect(r.chunk_text).toBeDefined();
        expect(r.trust_tier).toBe('operator_curated');
        expect(r.origin).toBeDefined();
      }
    }

    const verbsOpts = {
      remote: true,
      transport: 'stdio' as const,
      sourceId: 'default',
      surface: 'verbs' as const,
      allowedOps: allowedOpNames(operations, 'verbs'),
      metaHook: getBrainHotMemoryMeta,
    };
    const ranked = { 'search.long_page_unit': 'section' };
    const recallLean = await withConfig(engine, ranked, () => withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'recall', { query: 'pricing' }, verbsOpts)));
    const recallFull = await withConfig(engine, ranked, () => withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'recall', { query: 'pricing', include_meta: true }, verbsOpts)));
    expect(recallLean.isError).toBeFalsy();
    expect(recallFull.isError).toBeFalsy();
    expect(recallLean._meta).toBeUndefined();
    expect(recallFull._meta?.access).toBeDefined();
    const rLeanBody = JSON.parse(recallLean.content[0]!.text);
    const rFullBody = JSON.parse(recallFull.content[0]!.text);
    expect(rLeanBody.delivery).toBeUndefined();
    expect(rFullBody.delivery).toBeDefined();
    expect(rLeanBody.results.every((r: { delivered?: Record<string, unknown> }) => Array.isArray(r.delivered?.chunk_ids) && r.delivered?.tokens === undefined)).toBe(true);
    expect(rFullBody.results.every((r: { delivered?: Record<string, unknown> }) => typeof r.delivered?.tokens === 'number')).toBe(true);
    expect(JSON.stringify(recallLean).length).toBeLessThan(JSON.stringify(recallFull).length);

    // Harness opt-in via request-level _meta (opts.includeMeta / opts.hotMemoryOn) enables hot memory; tool-arg _meta never does; "off" in either place still wins.
    const argMetaOnly = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'pricing', _meta: { include_meta: true, hot_memory: 'on' } }, starterOpts()));
    expect(argMetaOnly._meta?.brain_hot_memory).toBeUndefined();
    expect((argMetaOnly._meta?.retrieval as Record<string, unknown>)?.timings).toBeDefined();
    const harnessOn = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'pricing' }, { ...starterOpts(), includeMeta: true }));
    expect(harnessOn._meta?.brain_hot_memory).toBeDefined();
    const channelOff = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'pricing', _meta: { hot_memory: 'off' } }, { ...starterOpts(), includeMeta: true }));
    expect(channelOff._meta?.brain_hot_memory).toBeUndefined();
    expect((channelOff._meta?.retrieval as Record<string, unknown>)?.timings).toBeDefined();
  });

  test('Option A regressions: hot memory harness-only, source_id preserved on names next, conversation_over_budget, paired keyword_zero, token_budget.truncated, and _meta stripped from write params', async () => {
    // 1. Decoupling: neither tool-arg include_meta nor tool-arg _meta can enable hot memory on remote MCP; only transport/harness opts can, while either location forces off.
    expect(resolveDispatchMetaMode({ remote: true }, { include_meta: true })).toEqual({ fullMeta: true, wantHotMemory: false });
    expect(resolveDispatchMetaMode({ remote: true }, { _meta: { include_meta: true } })).toEqual({ fullMeta: true, wantHotMemory: false });
    expect(resolveDispatchMetaMode({ remote: true }, { _meta: { hot_memory: 'on' } })).toEqual({ fullMeta: false, wantHotMemory: false });
    expect(resolveDispatchMetaMode({ remote: true, includeMeta: true }, {})).toEqual({ fullMeta: true, wantHotMemory: true });
    expect(resolveDispatchMetaMode({ remote: true, hotMemoryOn: true }, {})).toEqual({ fullMeta: false, wantHotMemory: true });
    expect(resolveDispatchMetaMode({ remote: true, includeMeta: true }, { _meta: { hot_memory: 'off' } })).toEqual({ fullMeta: true, wantHotMemory: false });
    expect(resolveDispatchMetaMode({ remote: true, hotMemoryOn: true, hotMemoryOff: true }, {})).toEqual({ fullMeta: false, wantHotMemory: false });
    expect(resolveDispatchMetaMode({ remote: true, thinClient: true }, { include_meta: false })).toEqual({ fullMeta: false, wantHotMemory: false });

    // Following entity(names, source_id) preserves source_id and never leaks hot memory.
    const pinnedBatch = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { names: ['people/alice-example'], source_id: 'default' }, starterOpts()));
    const pinnedNext = JSON.parse(pinnedBatch.content[0]!.text).results[0].next;
    expect(pinnedNext).toEqual({ tool: 'entity', arguments: { name: 'people/alice-example', include_meta: true, source_id: 'default' } });
    const pinnedCard = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, pinnedNext.tool, pinnedNext.arguments, starterOpts()));
    expect(JSON.parse(pinnedCard.content[0]!.text).card.referenced_by?.length).toBeGreaterThan(0);
    expect(pinnedCard._meta?.brain_hot_memory).toBeUndefined();

    // 2. conversation_over_budget preserves unit + reason in leanDeliveredField and recallDeliveredField.
    expect(leanDeliveredField({ unit: 'chunk', tokens: 120, truncated: false, reason: 'conversation_over_budget' })).toEqual({
      unit: 'chunk', reason: 'conversation_over_budget',
    });
    expect(recallDeliveredField({
      unit: 'chunk', chunk_ids: [7], match_spans: [{ chunk_id: 7, start: 0, end: 20 }], tokens: 120, truncated: false, reason: 'conversation_over_budget',
    }, false)).toEqual({
      unit: 'chunk', reason: 'conversation_over_budget', chunk_ids: [7], match_spans: [{ chunk_id: 7, start: 0, end: 20 }],
    });

    // 3. Paired keyword_zero suppresses only alongside embedding_disabled, not real provider errors.
    expect(leanRetrievalMeta({
      degraded: [{ stage: 'embed_unavailable', reason: 'embedding_disabled' }, { stage: 'keyword_zero' }],
    })).toBeUndefined();
    expect(leanRetrievalMeta({
      degraded: [{ stage: 'embed_unavailable', reason: 'provider_error' }, { stage: 'keyword_zero' }],
    })).toEqual({
      degraded: [{ stage: 'embed_unavailable', reason: 'provider_error' }, { stage: 'keyword_zero' }],
    });

    // 4. token_budget (truncated === true) and bounded-vector incompleteness (vector_pool_underfilled) stay in lean _meta.retrieval.
    expect(leanRetrievalMeta({ token_budget: { budget: 100, used: 100, dropped: 0, kept: 1, truncated: true } })).toEqual({
      token_budget: { budget: 100, used: 100, dropped: 0, kept: 1, truncated: true },
    });
    expect(leanRetrievalMeta({ vector_pool_underfilled: { escalations: 3, innerLimit: 1600, candidatePool: 0, incomplete: true } })).toEqual({
      vector_pool_underfilled: { escalations: 3, innerLimit: 1600, candidatePool: 0, incomplete: true },
    });

    // 5. Response-only _meta keys and empty _meta: {} canonicalize identically before handlers compute write requestIntent while _meta.session_id stays.
    expect(stripResponseMetaParams({ fact: 'x', _meta: {} })).toEqual({ fact: 'x' });
    expect(stripResponseMetaParams({ fact: 'x', _meta: { include_meta: true, hot_memory: 'off' } })).toEqual({ fact: 'x' });
    expect(stripResponseMetaParams({ fact: 'x', _meta: { include_meta: true, session_id: 's1' } })).toEqual({ fact: 'x', _meta: { session_id: 's1' } });
    const reqId = '11111111-1111-4111-8111-111111111111';
    const w1 = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'remember', { fact: 'Replay test fact', provenance: 'test', request_id: reqId, _meta: {} }, { remote: true, transport: 'stdio', sourceId: 'default' }));
    const w2 = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'remember', { fact: 'Replay test fact', provenance: 'test', request_id: reqId, _meta: { include_meta: true, hot_memory: 'off' } }, { remote: true, transport: 'stdio', sourceId: 'default' }));
    expect(w1.isError).toBeFalsy();
    expect(w2.isError).toBeFalsy();
  });

  test('local CLI and thin client stay full by default and honor include_meta: false', async () => {
    const localFull = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example' }, { remote: false, sourceId: 'default' }));
    expect(JSON.parse(localFull.content[0]!.text).card.referenced_by).toBeDefined();

    const localLean = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'entity', { name: 'people/alice-example', include_meta: false }, { remote: false, sourceId: 'default' }));
    expect(JSON.parse(localLean.content[0]!.text).card.referenced_by).toBeUndefined();

    const thinFull = await withEnv(KEYLESS_ENV, () =>
      dispatchToolCall(engine, 'search', { query: 'pricing' }, { ...starterOpts(), thinClient: true }));
    expect((thinFull._meta?.retrieval as Record<string, unknown>)?.timings).toBeDefined();
  });
});
