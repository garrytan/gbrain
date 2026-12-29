/**
 * GST-5567: MCP `recall` inline payload budget.
 *
 * 1. Protects: a remote MCP `recall` call (especially Claude Code's starter
 *    mode, where `limit` and `max_chars` are omitted by default) stays
 *    comfortably inside Claude Code's inline tool-result threshold (<= 23 KB
 *    JSON body / <= 25 KB total model-visible text, including when room access
 *    marks attach) instead of returning 50 full chunks (~130-163 KB) that
 *    spill to disk and force extra Bash turns. A call that names a size (`limit`,
 *    `budget_tokens`, `max_chars`, `return_unit`) keeps its rows whole up to
 *    what a client shows (45,000 bytes) and names the call for the rest; local
 *    CLI (`remote: false`), thin CLI (`thinClient`), and `mcp.result_rows: full`
 *    keep their full uncompacted response, small responses already under the budget stay
 *    byte-identical, and GBRA-498 Rule 1 holds (a room declaration never
 *    shortens or reorders a recall reply and its room summary/notices match
 *    the exact emitted rows).
 * 2. Fails when: starter-mode `recall` exceeds the inline byte budget, drops
 *    the top-ranked hits, starves one arm when both facts and results exist,
 *    over-reserves unpruned `facts_groups`/`entity_unspecified` metadata, lets
 *    an unshrinkable row discard later valid hits, breaks quote fences /
 *    UTF-16 surrogates / redaction markers, leaves stale `answer_id`/`feedback`
 *    or `delivery`/`room` counts on row-dropped replies, omits `source_id` or
 *    advertises hidden parameters, violates `RESPONSE_SCHEMAS.recall`, or
 *    overrides explicit caller controls.
 * 3. Real seams: `dispatchToolCall` on in-memory PGLite with 50 realistic
 *    multi-paragraph pages (including a private page for room-marked recall)
 *    and world facts, plus unit tests on `budgetMcpRecallResult`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { budgetMcpRecallResult, DEFAULT_RECALL_INLINE_BYTES } from '../src/mcp/recall-inline-budget.ts';
import { MAX_ANSWER_BYTES } from '../src/core/search/answer-size.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
import { readRoomDeclaration } from '../src/core/access/room.ts';
import { RESPONSE_SCHEMAS } from '../src/core/verbs.ts';
import { validateAgainstSchema } from '../src/core/verbs/conformance.ts';
import { withEnv } from './helpers/with-env.ts';
import { asOwner } from './helpers/owner-tier.ts';

const QUERY = 'harbor retry middleware';
const INLINE_VISIBLE_CEILING_BYTES = 25_000;

const STARTER_OPTS = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'starter' as const,
  allowedOps: allowedOpNames(operations, 'starter'),
  sourceId: 'default',
};

const VERBS_OPTS = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'verbs' as const,
  allowedOps: allowedOpNames(operations, 'verbs'),
  sourceId: 'default',
};

const FULL_OPTS = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'full' as const,
  allowedOps: allowedOpNames(operations, 'full'),
  sourceId: 'default',
};

function makeRealisticBody(index: number): string {
  const lead = `# Harbor Retry Middleware Spec ${index}\n\nThe harbor retry middleware coordinates exponential backoff and idempotency checks for shard ${index}.`;
  const paragraph = `Section ${index}: harbor retry middleware tracks request deadlines, jitter windows, circuit breaker half-open probes, and structured audit receipts across worker restarts without duplicating committed side effects. `;
  return `${lead}\n\n${paragraph.repeat(12)}`;
}

function stripRoomAccess(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripRoomAccess);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => k !== 'room_access')
        .map(([k, v]) => [k, stripRoomAccess(v)]),
    );
  }
  return value;
}

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  // Long rows, so that an answer has something to cut; the default rows are short (question-passages.test.ts).
  await engine.setConfig('search.long_page_unit', 'section');
  await asOwner(engine, async tx => {
    for (let i = 0; i < 50; i++) {
      const slug = `notes/harbor-retry-${String(i).padStart(2, '0')}`;
      const md = serializeMarkdown(
        i === 0 ? { privacy: 'private' } : {},
        makeRealisticBody(i),
        '',
        { type: 'note', title: `Harbor Retry Spec ${i}`, tags: ['harbor', 'middleware'] },
      );
      await importFromContent(tx, slug, md, { noEmbed: true, forceRechunk: true });
    }
    // Multiple oversized chat pages (> 30 KB combined) with multi-byte UTF-8 and backticks to force quoted compaction.
    for (let i = 0; i < 12; i++) {
      const chatBody = `**user:** transcript lantern protocol ${i} 🚀✨ 日本語テキスト \`inline code\`\n\n${`transcript lantern protocol ${i} detail 🚀✨ `.repeat(70)}`;
      await importFromContent(
        tx,
        `chat/lantern-session-${String(i).padStart(2, '0')}`,
        serializeMarkdown({}, chatBody, '', { type: 'chat', title: `Lantern Chat ${i}`, tags: ['lantern'] }),
        { noEmbed: true, forceRechunk: true },
      );
    }
    // Small isolated page for under-budget invariance test.
    await importFromContent(
      tx,
      'notes/unique-kestrel-beacon',
      serializeMarkdown({}, 'Unique kestrel beacon calibration value is K-91.', '', { type: 'note', title: 'Kestrel Beacon', tags: [] }),
      { noEmbed: true, forceRechunk: true },
    );
  });
}, 180_000);

afterAll(async () => {
  await engine?.disconnect();
});

const visibleBytes = (res: Awaited<ReturnType<typeof dispatchToolCall>>) =>
  Buffer.byteLength(res.content.map(c => c.text).join('\n'), 'utf8');

describe('MCP recall inline payload budget (GST-5567)', () => {
  test('starter-mode recall on a 50-hit realistic corpus stays <= 23 KB JSON (<= 25 KB visible) with top hits & surface-safe continuation', async () => {
    const fullExplicit = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, { ...STARTER_OPTS, resultRows: 'full' }));
    expect(fullExplicit.isError).toBeFalsy();
    const fullBytes = Buffer.byteLength(fullExplicit.content[0]!.text, 'utf8');
    const fullBody = JSON.parse(fullExplicit.content[0]!.text);
    expect(fullBody.results.length).toBe(50);
    expect(fullBytes).toBeGreaterThan(100_000);

    const starterDefault = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, STARTER_OPTS));
    expect(starterDefault.isError).toBeFalsy();

    const jsonText = starterDefault.content[0]!.text;
    const jsonBytes = Buffer.byteLength(jsonText, 'utf8');
    const totalBytes = visibleBytes(starterDefault);
    if (process.env.PRINT_RECALL_SIZES === '1') {
      process.stderr.write(`[gst-5567] before(result_rows=full)=${fullBytes}B after(default)=${jsonBytes}B visible=${totalBytes}B kept=${JSON.parse(jsonText).results.length}/50\n`);
    }

    expect(jsonBytes).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(totalBytes).toBeLessThanOrEqual(INLINE_VISIBLE_CEILING_BYTES);

    const body = JSON.parse(jsonText);
    expect(validateAgainstSchema(body, RESPONSE_SCHEMAS.recall)).toEqual([]);
    expect(body.truncated).toBe(true);
    expect(body.total_available).toEqual({ facts: fullBody.facts.length, results: 50 });
    expect(body.inline_budget).toMatchObject({
      max_bytes: DEFAULT_RECALL_INLINE_BYTES,
      results_kept: body.results.length,
      results_dropped: 50 - body.results.length,
    });
    expect(body.inline_budget.excerpts_compacted).toBeGreaterThan(0);
    expect(body.inline_budget.continuation).toContain('get_page("slug", source_id=...)');
    expect(body.inline_budget.continuation).toContain('budget_tokens');
    // Starter schema hides around_chunk_id and limit; continuation names only advertised params.
    expect(body.inline_budget.continuation).not.toContain('around_chunk_id');
    expect(body.inline_budget.continuation).not.toContain('limit');
    // Dropped rows suppress answer_id / feedback so rate_answer never rates unseen pages.
    expect(body.answer_id).toBeUndefined();
    expect(body.feedback).toBeUndefined();

    // Top-ranked order is preserved verbatim, with richer excerpts on top-5 hits than tail hits.
    expect(body.results.length).toBe(8);
    expect(body.results.map((r: { slug: string }) => r.slug)).toEqual(
      fullBody.results.slice(0, body.results.length).map((r: { slug: string }) => r.slug),
    );
    expect(body.results[0].chunk.length).toBeGreaterThan(body.results[5].chunk.length);

    // Compacted chunks carry get_page drill-down guidance with source_id and well-formed UTF-16.
    const compactedHit = body.results.find((r: { chunk?: string }) => typeof r.chunk === 'string' && r.chunk.includes('truncated '));
    expect(compactedHit).toBeDefined();
    expect(compactedHit.chunk).toContain(`get_page("${compactedHit.slug}", source_id="default") for full text]`);
    expect(compactedHit.chunk).not.toContain('around_chunk_id');
    for (const r of body.results) {
      if (typeof r.chunk === 'string') expect(r.chunk.isWellFormed()).toBe(true);
    }
  });

  test('room-marked recall stays <= 23 KB, preserves identical rows to unmarked recall (GBRA-498 Rule 1), and matches room.meta counts', async () => {
    const { declaration } = readRoomDeclaration({ header: 'guest' }, {});
    expect(declaration).not.toBeNull();

    const unmarkedRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, STARTER_OPTS));
    const roomRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, { ...STARTER_OPTS, roomDeclaration: declaration!, includeMeta: true }));

    expect(roomRes.isError).toBeFalsy();
    const roomJsonText = roomRes.content[0]!.text;
    const roomBytes = Buffer.byteLength(roomJsonText, 'utf8');
    expect(roomBytes).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(visibleBytes(roomRes)).toBeLessThanOrEqual(INLINE_VISIBLE_CEILING_BYTES);

    const unmarkedBody = JSON.parse(unmarkedRes.content[0]!.text);
    const roomBody = JSON.parse(roomJsonText);
    expect(validateAgainstSchema(roomBody, RESPONSE_SCHEMAS.recall)).toEqual([]);

    // GBRA-498 Rule 1: adding a room declaration never drops, shortens, or reorders any row.
    expect(stripRoomAccess(roomBody)).toEqual(unmarkedBody);

    // Every emitted row has room_access, and _meta.room counts/above describe ONLY emitted rows.
    const emittedSlugs = new Set(roomBody.results.map((r: { slug: string }) => r.slug));
    for (const r of roomBody.results) expect(r.room_access).toBeDefined();
    const roomMeta = (roomRes._meta as { room?: { counts: { items: number }; above: Array<{ slug?: string }> } })?.room;
    expect(roomMeta).toBeDefined();
    expect(roomMeta!.counts.items).toBe(roomBody.results.length + roomBody.facts.length);
    for (const aboveRef of roomMeta!.above) {
      if (aboveRef.slug) expect(emittedSlugs.has(aboveRef.slug)).toBe(true);
    }
  });

  test('full-surface recall through dispatchToolCall with include_meta emits reachable around_chunk_id markers', async () => {
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, include_meta: true }, FULL_OPTS));
    expect(res.isError).toBeFalsy();
    expect(Buffer.byteLength(res.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const body = JSON.parse(res.content[0]!.text);
    expect(body.truncated).toBe(true);
    expect(body.inline_budget.continuation).toContain('around_chunk_id');
    const hitWithChunkId = body.results.find((r: { chunk?: string; delivered?: { chunk_ids?: number[] } }) =>
      typeof r.chunk === 'string' && r.chunk.includes('truncated ') && Array.isArray(r.delivered?.chunk_ids) && r.delivered!.chunk_ids!.length > 0);
    if (hitWithChunkId) {
      const cid = hitWithChunkId.delivered.chunk_ids[0];
      expect(hitWithChunkId.chunk).toContain(`get_page("${hitWithChunkId.slug}", source_id="default", around_chunk_id=${cid})]`);
    }
  });

  test('explicit caller controls (budget_tokens, max_chars, remote=false, thinClient, resultRows=full) bypass inline trimming; limit keeps rows whole and names the rest', async () => {
    const withLimit = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, limit: 50 }, STARTER_OPTS));
    const limitBody = JSON.parse(withLimit.content[0]!.text);
    expect(Buffer.byteLength(withLimit.content.map(c => c.text).join('\n'), 'utf8')).toBeLessThanOrEqual(MAX_ANSWER_BYTES);
    expect(limitBody.results.length).toBeGreaterThan(10);
    expect(limitBody.inline_budget).toMatchObject({ results_dropped: 50 - limitBody.results.length, excerpts_compacted: 0 });
    expect(withLimit.content.some(c => c.text.includes(`Next part: recall {"query":${JSON.stringify(QUERY)},"limit":50,"cursor":"rows:0.${limitBody.results.length}"}`))).toBe(true);

    const localCli = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, { remote: false, sourceId: 'default' }));
    const localBody = JSON.parse(localCli.content[0]!.text);
    expect(localBody.results.length).toBe(50);
    expect(localBody.inline_budget).toBeUndefined();

    const thinCli = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, { ...STARTER_OPTS, thinClient: true }));
    const thinBody = JSON.parse(thinCli.content[0]!.text);
    expect(thinBody.results.length).toBe(50);
    expect(thinBody.inline_budget).toBeUndefined();

    const fullRows = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, { ...STARTER_OPTS, resultRows: 'full' }));
    const fullRowsBody = JSON.parse(fullRows.content[0]!.text);
    expect(fullRowsBody.results.length).toBe(50);
    expect(fullRowsBody.inline_budget).toBeUndefined();

    const withBudget = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, budget_tokens: 6000 }, STARTER_OPTS));
    const budgetBody = JSON.parse(withBudget.content[0]!.text);
    expect(budgetBody.budget_tokens).toBe(6000);
    expect(budgetBody.inline_budget).toBeUndefined();

    const withMaxChars = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, max_chars: 4000 }, STARTER_OPTS));
    const maxCharsBody = JSON.parse(withMaxChars.content[0]!.text);
    expect(maxCharsBody.truncated).toBe(true);
    expect(maxCharsBody.inline_budget).toBeUndefined();
  });

  test('under-budget responses stay untouched (zero added fields)', async () => {
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: 'unique kestrel beacon' }, STARTER_OPTS));
    expect(res.isError).toBeFalsy();
    const body = JSON.parse(res.content[0]!.text);
    expect(body.results.length).toBe(1);
    expect(body.truncated).toBeUndefined();
    expect(body.total_available).toBeUndefined();
    expect(body.inline_budget).toBeUndefined();
  });

  test('verbs surface never suggests uncallable get_page and names budget_tokens or limit', async () => {
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, VERBS_OPTS));
    expect(res.isError).toBeFalsy();
    expect(Buffer.byteLength(res.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const body = JSON.parse(res.content[0]!.text);
    expect(body.truncated).toBe(true);
    expect(body.inline_budget.continuation).not.toContain('get_page');
    expect(body.inline_budget.continuation).toContain('budget_tokens or limit');
    for (const r of body.results) {
      if (typeof r.chunk === 'string' && r.chunk.includes('truncated ')) {
        expect(r.chunk).not.toContain('get_page');
      }
    }
  });

  test('oversized quoted transcript chunks keep their quote fence closed before the truncation marker', async () => {
    const full = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: 'transcript lantern protocol', limit: 50 }, STARTER_OPTS));
    expect(Buffer.byteLength(full.content[0]!.text, 'utf8')).toBeGreaterThan(DEFAULT_RECALL_INLINE_BYTES);

    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: 'transcript lantern protocol' }, STARTER_OPTS));
    expect(res.isError).toBeFalsy();
    expect(Buffer.byteLength(res.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const body = JSON.parse(res.content[0]!.text);
    expect(body.truncated).toBe(true);
    expect(body.inline_budget.excerpts_compacted).toBeGreaterThan(0);

    const quotedHits = body.results.filter((r: { quoted?: string }) => r.quoted === 'transcript');
    expect(quotedHits.length).toBeGreaterThan(0);
    let verifiedCompactedFence = 0;
    for (const hit of quotedHits) {
      const chunk: string = hit.chunk;
      expect(chunk.isWellFormed()).toBe(true);
      const markerIdx = chunk.indexOf('\n… [truncated ');
      if (markerIdx >= 0) verifiedCompactedFence++;
      const fencedPart = markerIdx >= 0 ? chunk.slice(0, markerIdx) : chunk;
      const fenceMatch = fencedPart.match(/(?:^|\n)(`{3,})text\n/);
      expect(fenceMatch).not.toBeNull();
      const fence = fenceMatch![1]!;
      expect(fencedPart.endsWith(`\n${fence}`)).toBe(true);
    }
    expect(verifiedCompactedFence).toBeGreaterThan(0);
  });

  describe('two-arm fairness and facts-only oversized entity recall', () => {
    let factsEngine: PGLiteEngine;

    beforeAll(async () => {
      factsEngine = new PGLiteEngine();
      await factsEngine.connect({ engine: 'pglite' } as never);
      await factsEngine.initSchema();
      await factsEngine.setConfig('search.track_retrieval', 'false');
      await asOwner(factsEngine, async tx => {
        for (let i = 0; i < 50; i++) {
          await tx.insertFact({
            fact: `Harbor retry middleware policy fact ${i}: backoff cap is ${i + 5}s with jitter enabled. ${'detail '.repeat(40)}`,
            kind: 'fact',
            entity_slug: 'projects/harbor-example',
            source: 'test-seed',
            visibility: 'world',
          }, { source_id: 'default' });
        }
        for (let i = 0; i < 40; i++) {
          await importFromContent(
            tx,
            `notes/harbor-dual-${String(i).padStart(2, '0')}`,
            serializeMarkdown({}, makeRealisticBody(i), '', { type: 'note', title: `Harbor Dual ${i}`, tags: [] }),
            { noEmbed: true, forceRechunk: true },
          );
        }
      });
    }, 120_000);

    afterAll(async () => {
      await factsEngine?.disconnect();
    });

    test('dual-arm recall keeps both facts and results inside budget with legacy fact keys intact', async () => {
      const dualRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(factsEngine, 'recall', { query: QUERY }, STARTER_OPTS));
      expect(dualRes.isError).toBeFalsy();
      expect(Buffer.byteLength(dualRes.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
      expect(visibleBytes(dualRes)).toBeLessThanOrEqual(INLINE_VISIBLE_CEILING_BYTES);

      const dualBody = JSON.parse(dualRes.content[0]!.text);
      expect(validateAgainstSchema(dualBody, RESPONSE_SCHEMAS.recall)).toEqual([]);
      expect(dualBody.facts.length).toBeGreaterThan(0);
      expect(dualBody.results.length).toBeGreaterThan(0);
      expect(dualBody.total).toBe(dualBody.facts.length);
      expect(dualBody.truncated).toBe(true);
      expect(dualBody.total_available).toEqual({ facts: 50, results: 40 });
      expect(dualBody.inline_budget.facts_kept).toBe(dualBody.facts.length);
      expect(dualBody.inline_budget.facts_dropped).toBe(50 - dualBody.facts.length);
      expect(dualBody.inline_budget.results_kept).toBe(dualBody.results.length);
      expect(dualBody.inline_budget.results_dropped).toBe(40 - dualBody.results.length);
      const LEGACY_FACT_KEYS = [
        'id', 'fact', 'kind', 'entity_slug', 'visibility', 'notability', 'valid_from',
        'valid_until', 'expired_at', 'superseded_by', 'consolidated_at',
        'consolidated_into', 'source', 'source_session', 'confidence', 'created_at',
        'fact_id', 'provenance',
      ];
      for (const k of LEGACY_FACT_KEYS) expect(k in dualBody.facts[0]).toBe(true);
    });

    test('facts-only oversized entity recall stays under budget and omits get_page guidance', async () => {
      const entityRes = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
        dispatchToolCall(factsEngine, 'recall', { entity: 'projects/harbor-example' }, STARTER_OPTS));
      expect(entityRes.isError).toBeFalsy();
      expect(Buffer.byteLength(entityRes.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
      const entityBody = JSON.parse(entityRes.content[0]!.text);
      expect(validateAgainstSchema(entityBody, RESPONSE_SCHEMAS.recall)).toEqual([]);
      expect(entityBody.results).toBeUndefined();
      expect(entityBody.total).toBe(entityBody.facts.length);
      expect(entityBody.facts.length).toBeGreaterThan(0);
      expect(entityBody.facts.length).toBeLessThan(50);
      expect(entityBody.truncated).toBe(true);
      expect(entityBody.total_available).toEqual({ facts: 50 });
      expect(entityBody.inline_budget.facts_dropped).toBe(50 - entityBody.facts.length);
      expect(entityBody.inline_budget.continuation).not.toContain('get_page');
    });
  });
});

describe('budgetMcpRecallResult unit edge cases', () => {
  const makeFact = (id: number, text: string, entity = 'companies/acme-example') => ({
    id,
    fact_id: String(id),
    fact: text,
    kind: 'fact',
    entity_slug: entity,
    source_id: 'default',
    visibility: 'world',
    notability: 'medium',
    valid_from: null,
    valid_until: null,
    expired_at: null,
    superseded_by: null,
    consolidated_at: null,
    consolidated_into: null,
    source: 'test',
    source_session: null,
    context: null,
    confidence: 1,
    created_at: '2026-12-07T00:00:00.000Z',
    provenance: 'test',
  });

  test('charges marginal group metadata per kept fact instead of starving grouped recalls with 50 long entity slugs', () => {
    const longEntities = Array.from({ length: 50 }, (_, i) =>
      `companies/example-group-${String(i).padStart(2, '0')}-${'segment-'.repeat(21)}x`);
    const facts = longEntities.map((slug, i) => makeFact(i + 1, `Fact ${i} short policy note.`, slug));
    const facts_groups = longEntities.map((slug, i) => ({
      source_id: 'default',
      entity_slug: slug,
      fact_ids: [String(i + 1)],
    }));
    const entity_unspecified = {
      candidates: longEntities.map(slug => ({ source_id: 'default', entity_slug: slug })),
    };
    const results = Array.from({ length: 10 }, (_, i) => ({
      slug: `notes/grouped-hit-${i}`,
      title: `Grouped Hit ${i}`,
      chunk: `grouped page detail ${i} `.repeat(30),
      evidence: 'keyword_exact',
      create_safety: 'exists',
      provenance: `notes/grouped-hit-${i}`,
      source_id: 'default',
    }));
    const raw = {
      protocol_version: 1,
      facts,
      total: facts.length,
      facts_groups,
      entity_unspecified,
      results,
    };
    expect(Buffer.byteLength(JSON.stringify({ facts_groups, entity_unspecified }), 'utf8')).toBeGreaterThan(DEFAULT_RECALL_INLINE_BYTES);

    const out = budgetMcpRecallResult(raw, { query: 'policy' }, { remote: true, surface: 'starter', canGetPage: true }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(validateAgainstSchema(out, RESPONSE_SCHEMAS.recall)).toEqual([]);
    // Both arms keep substantial evidence instead of returning empty arrays.
    expect(out.facts.length).toBeGreaterThan(0);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.facts_groups.length).toBe(out.facts.length);
    if (out.facts.length >= 2) {
      expect(out.entity_unspecified.candidates.length).toBe(out.facts.length);
    }
  });

  test('reconciles match_spans, unmapped_chunk_ids, tokens, and delivery when compacting a single oversized hit', () => {
    const giantBody = 'conversation turn '.repeat(2500);
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      answer_id: 'ans_keep_same_pages',
      feedback: { rate_tool: 'rate_answer' },
      delivery: {
        requested_unit: 'auto',
        applied_unit: 'auto',
        return_window: 1,
        budget_tokens: 24000,
        budget_used: 9500,
        tokens_delivered: 9490,
        tokenizer: 'heuristic',
        coordinates: 'utf16',
        blocks: 1,
        dropped: 0,
        dropped_reasons: {},
        fallbacks: [],
      },
      results: [{
        slug: 'chat/giant-session',
        title: 'Giant Session',
        chunk: fenceTranscriptText(giantBody, 'chat/giant-session'),
        evidence: 'keyword_exact',
        create_safety: 'exists',
        provenance: 'chat/giant-session',
        source_id: 'peer',
        quoted: 'transcript',
        delivered: {
          unit: 'page',
          chunk_ids: [77, 78],
          tokens: 9490,
          match_spans: [
            { chunk_id: 77, start: 20, end: 80 },
            { chunk_id: 78, start: 5000, end: 5100 },
          ],
          truncated: false,
        },
      }],
    };
    const starterOut = budgetMcpRecallResult(raw, { query: 'turn' }, { remote: true, surface: 'starter', canGetPage: true }) as any;
    expect(Buffer.byteLength(JSON.stringify(starterOut), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(starterOut.results.length).toBe(1);
    expect(starterOut.truncated).toBe(true);
    expect(starterOut.inline_budget).toMatchObject({ results_kept: 1, results_dropped: 0, excerpts_compacted: 1 });
    expect(starterOut.results[0].chunk).toContain('get_page("chat/giant-session", source_id="peer") for full text]');
    expect(starterOut.results[0].chunk).not.toContain('around_chunk_id');
    expect(starterOut.results[0].delivered.truncated).toBe(true);
    expect(starterOut.results[0].delivered.match_spans).toEqual([{ chunk_id: 77, start: 20, end: 80 }]);
    expect(starterOut.results[0].delivered.unmapped_chunk_ids).toEqual([78]);
    expect(starterOut.results[0].delivered.tokens).toBeLessThan(1300);
    expect(starterOut.delivery.blocks).toBe(1);
    expect(starterOut.delivery.tokens_delivered).toBe(starterOut.results[0].delivered.tokens);
    expect(starterOut.delivery.budget_used).toBeGreaterThanOrEqual(starterOut.delivery.tokens_delivered);
    // Same page set (results_dropped === 0) keeps answer_id intact.
    expect(starterOut.answer_id).toBe('ans_keep_same_pages');

    const fullOut = budgetMcpRecallResult(raw, { query: 'turn' }, { remote: true, surface: 'full', canGetPage: true }) as any;
    expect(fullOut.results[0].chunk).toContain('get_page("chat/giant-session", source_id="peer", around_chunk_id=77)]');
  });

  test('suppresses answer_id & feedback and updates delivery.dropped when results are dropped', () => {
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      answer_id: 'ans_dropped_pages',
      feedback: { rate_tool: 'rate_answer' },
      delivery: {
        tokenizer: 'heuristic',
        blocks: 30,
        dropped: 0,
        dropped_reasons: {},
        tokens_delivered: 25000,
        budget_used: 25100,
      },
      results: Array.from({ length: 30 }, (_, i) => ({
        slug: `docs/page-${i}`,
        title: `Page ${i}`,
        chunk: `page ${i} detail `.repeat(200),
        evidence: 'keyword_exact',
        create_safety: 'exists',
        provenance: `docs/page-${i}`,
        source_id: 'peer',
        delivered: { unit: 'chunk', chunk_ids: [400 + i], tokens: 800, truncated: false },
      })),
    };
    const fullOut = budgetMcpRecallResult(raw, { query: 'page' }, { remote: true, surface: 'full', canGetPage: true }) as any;
    expect(fullOut.results.length).toBeLessThan(30);
    expect(fullOut.answer_id).toBeUndefined();
    expect(fullOut.feedback).toBeUndefined();
    expect(fullOut.delivery.blocks).toBe(fullOut.results.length);
    expect(fullOut.delivery.dropped).toBe(30 - fullOut.results.length);
    expect(fullOut.delivery.dropped_reasons.inline_budget).toBe(30 - fullOut.results.length);
    // The first three passages are whole; the fourth is the first excerpt.
    expect(fullOut.results.slice(0, 3).map((x: { chunk: string }) => x.chunk)).toEqual(raw.results.slice(0, 3).map(x => x.chunk));
    expect(fullOut.results[3].chunk).toContain('get_page("docs/page-3", source_id="peer", around_chunk_id=403)]');

    const starterOut = budgetMcpRecallResult(raw, { query: 'page' }, { remote: true, surface: 'starter', canGetPage: true }) as any;
    expect(starterOut.results[3].chunk).toContain('get_page("docs/page-3", source_id="peer") for full text]');
    expect(starterOut.results[3].chunk).not.toContain('around_chunk_id');
  });

  test('strictly meets maxBytes even with a 24 KB title, 24 KB fact context, or huge non-array metadata', () => {
    const giantTitle = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: [{
        slug: 'notes/huge-title',
        title: 'T'.repeat(24_000),
        chunk: 'abc',
        evidence: 'keyword_exact',
        create_safety: 'exists',
        provenance: 'notes/huge-title',
      }],
    };
    const outTitle = budgetMcpRecallResult(giantTitle, { query: 'abc' }, { remote: true, surface: 'starter' }) as any;
    expect(Buffer.byteLength(JSON.stringify(outTitle), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(validateAgainstSchema(outTitle, RESPONSE_SCHEMAS.recall)).toEqual([]);
    expect(outTitle.results.length).toBe(1);
    expect(outTitle.results[0].title.length).toBeLessThanOrEqual(300);

    const giantContext = {
      protocol_version: 1,
      facts: [{ ...makeFact(1, 'short fact'), context: 'C'.repeat(24_000) }],
      total: 1,
    };
    const outContext = budgetMcpRecallResult(giantContext, {}, { remote: true, surface: 'starter' }) as any;
    expect(Buffer.byteLength(JSON.stringify(outContext), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(validateAgainstSchema(outContext, RESPONSE_SCHEMAS.recall)).toEqual([]);
    expect(outContext.facts.length).toBe(1);
    expect(outContext.facts[0].context.length).toBeLessThanOrEqual(300);

    const giantEnvelope = {
      protocol_version: 1,
      facts: [makeFact(1, 'short fact')],
      total: 1,
      facts_order: 'newest',
      ambiguous_entity: { suggestion: 'X'.repeat(30_000), candidates: [] },
    };
    const outEnvelope = budgetMcpRecallResult(giantEnvelope, {}, { remote: true, surface: 'starter' }) as any;
    expect(Buffer.byteLength(JSON.stringify(outEnvelope), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(validateAgainstSchema(outEnvelope, RESPONSE_SCHEMAS.recall)).toEqual([]);
    expect(outEnvelope.truncated).toBe(true);
    expect(outEnvelope.total_available).toEqual({ facts: 1 });
  });

  test('fails closed on an unparseable quoted row and skips it so later valid hits survive in rank order', () => {
    const customRow = {
      slug: 'chat/custom-fence',
      title: 'Custom Fence',
      chunk: '<<<custom-unrecognized-fence>>>\n' + 'untrusted '.repeat(3000) + '\n<<<end-custom>>>',
      evidence: 'keyword_exact',
      create_safety: 'exists',
      provenance: 'chat/custom-fence',
      quoted: 'transcript',
    };
    const plainA = {
      slug: 'notes/plain-a',
      title: 'Plain A',
      chunk: 'safe plain note A',
      evidence: 'keyword_exact',
      create_safety: 'exists',
      provenance: 'notes/plain-a',
    };
    const plainB = {
      slug: 'notes/plain-b',
      title: 'Plain B',
      chunk: 'safe plain note B',
      evidence: 'keyword_exact',
      create_safety: 'exists',
      provenance: 'notes/plain-b',
    };

    // Unrepresentable row at rank 0 is skipped without discarding later hits.
    const firstBad = budgetMcpRecallResult(
      { protocol_version: 1, facts: [], total: 0, results: [customRow, plainA, plainB] },
      { query: 'test' },
      { remote: true, surface: 'starter' },
    ) as any;
    expect(Buffer.byteLength(JSON.stringify(firstBad), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(firstBad.results.map((r: { slug: string }) => r.slug)).toEqual(['notes/plain-a', 'notes/plain-b']);

    // Unrepresentable row in the middle is skipped while preserving rank order around it.
    const middleBad = budgetMcpRecallResult(
      { protocol_version: 1, facts: [], total: 0, results: [plainA, customRow, plainB] },
      { query: 'test' },
      { remote: true, surface: 'starter' },
    ) as any;
    expect(Buffer.byteLength(JSON.stringify(middleBad), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(middleBad.results.map((r: { slug: string }) => r.slug)).toEqual(['notes/plain-a', 'notes/plain-b']);
  });

  test('never splits <REDACTED:...> markers or UTF-16 surrogate pairs at the excerpt cut boundary', () => {
    const marker = '<REDACTED:secret:ss_0123456789ab>';
    // Two cut places: a first result past its share of the answer (20% of 23,000), and the 1,200 characters of the fourth and fifth.
    const redactionAt = (cut: number) => 'a'.repeat(cut - 10) + marker + 'b'.repeat(25_000);
    const emojiAt = (cut: number) => 'a'.repeat(cut - 1) + '🚀' + 'b'.repeat(25_000);
    const hit = (slug: string, chunk: string) => ({ slug, title: slug, chunk, evidence: 'keyword_exact', create_safety: 'exists', provenance: slug });
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: [
        hit('notes/redacted', redactionAt(4_599)),
        hit('notes/emoji', emojiAt(4_599)),
        hit('notes/short', 'short'),
        hit('notes/redacted-4', redactionAt(1_200)),
        hit('notes/emoji-5', emojiAt(1_200)),
      ],
    };
    const out = budgetMcpRecallResult(raw, { query: 'test' }, { remote: true, canGetPage: true }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const cuts = out.results.map((x: { chunk: string }) => x.chunk.indexOf('… [truncated '));
    expect(cuts).toEqual([4_589, 4_598, -1, 1_190, 1_199]);
    for (const x of out.results) {
      expect(x.chunk.includes('<REDACTED:')).toBe(false);
      expect(x.chunk.isWellFormed()).toBe(true);
    }
  });

  test('prunes facts_groups and entity_unspecified to kept facts and keeps single giant quoted fact intact', () => {
    const giantQuotedFact = fenceTranscriptText('oversized fact text '.repeat(1500), 'fact 1');
    const raw = {
      protocol_version: 1,
      facts: [
        { ...makeFact(1, giantQuotedFact, 'people/alice-example'), quoted: 'transcript' },
        makeFact(2, 'second fact '.repeat(50), 'people/bob-example'),
        makeFact(3, 'third fact '.repeat(50), 'people/carol-example'),
      ],
      total: 3,
      facts_groups: [
        { source_id: 'default', entity_slug: 'people/alice-example', fact_ids: ['1'] },
        { source_id: 'default', entity_slug: 'people/bob-example', fact_ids: ['2'] },
        { source_id: 'default', entity_slug: 'people/carol-example', fact_ids: ['3'] },
      ],
      entity_unspecified: {
        candidates: [
          { source_id: 'default', entity_slug: 'people/alice-example' },
          { source_id: 'default', entity_slug: 'people/bob-example' },
          { source_id: 'default', entity_slug: 'people/carol-example' },
        ],
      },
    };
    const out = budgetMcpRecallResult(raw, {}, { remote: true, surface: 'starter', maxBytes: 2_500 }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(2_500);
    expect(out.facts.length).toBe(1);
    expect(out.total).toBe(1);
    expect(out.facts_groups).toEqual([{ source_id: 'default', entity_slug: 'people/alice-example', fact_ids: ['1'] }]);
    expect(out.entity_unspecified).toBeUndefined();
    const f0: string = out.facts[0].fact;
    const markerIdx = f0.indexOf('\n… [truncated ');
    expect(markerIdx).toBeGreaterThan(0);
    expect(f0.slice(0, markerIdx).endsWith('\n```')).toBe(true);
  });

  test('passes through non-recall envelopes and respects null/empty optional params', () => {
    const dryRun = { dry_run: true, action: 'recall' };
    expect(budgetMcpRecallResult(dryRun, {}, { remote: true })).toBe(dryRun);
    expect(budgetMcpRecallResult(null, {}, { remote: true })).toBe(null);
    const big = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: Array.from({ length: 20 }, (_, i) => ({
        slug: `notes/n-${i}`, title: `N${i}`, chunk: 'word '.repeat(500),
        evidence: 'keyword_exact', create_safety: 'exists', provenance: `notes/n-${i}`,
      })),
    };
    const out = budgetMcpRecallResult(big, { limit: null, budget_tokens: '' }, { remote: true }) as any;
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
  });
});
