/**
 * GST-5567: MCP `recall` inline payload budget.
 *
 * 1. Protects: a remote MCP `recall` call (especially Claude Code's starter
 *    mode, where `limit` and `max_chars` are omitted by default) stays
 *    comfortably inside Claude Code's inline tool-result threshold (<= 23 KB
 *    JSON body / <= 25 KB total model-visible text) instead of returning 50
 *    full chunks (~130-163 KB) that spill to disk and force extra Bash turns.
 *    Explicit caller sizing (`limit`, `budget_tokens`, `max_chars`,
 *    `return_unit`), local CLI (`remote: false`), thin CLI (`thinClient`), and
 *    `mcp.result_rows: full` keep their full uncompacted response, and small
 *    responses already under the budget stay byte-identical.
 * 2. Fails when: starter-mode `recall` exceeds the inline byte budget, drops
 *    the top-ranked hits, starves one arm when both facts and results exist,
 *    breaks quote fences / UTF-16 surrogates / redaction markers, violates
 *    `RESPONSE_SCHEMAS.recall`, or overrides explicit caller controls.
 * 3. Real seams: `dispatchToolCall` on in-memory PGLite with 50 realistic
 *    multi-paragraph pages and world facts, plus unit tests on
 *    `budgetMcpRecallResult`.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { budgetMcpRecallResult, DEFAULT_RECALL_INLINE_BYTES } from '../src/mcp/recall-inline-budget.ts';
import { fenceTranscriptText } from '../src/core/search/transcript-quote.ts';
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

function makeRealisticBody(index: number): string {
  const lead = `# Harbor Retry Middleware Spec ${index}\n\nThe harbor retry middleware coordinates exponential backoff and idempotency checks for shard ${index}.`;
  const paragraph = `Section ${index}: harbor retry middleware tracks request deadlines, jitter windows, circuit breaker half-open probes, and structured audit receipts across worker restarts without duplicating committed side effects. `;
  return `${lead}\n\n${paragraph.repeat(12)}`;
}

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');
  await asOwner(engine, async tx => {
    for (let i = 0; i < 50; i++) {
      const slug = `notes/harbor-retry-${String(i).padStart(2, '0')}`;
      const md = serializeMarkdown({}, makeRealisticBody(i), '', {
        type: 'note',
        title: `Harbor Retry Spec ${i}`,
        tags: ['harbor', 'middleware'],
      });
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
  test('starter-mode recall on a 50-hit realistic corpus stays <= 23 KB JSON (<= 25 KB visible) with top hits & continuation hints', async () => {
    const fullExplicit = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, limit: 50 }, STARTER_OPTS));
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
      process.stderr.write(`[gst-5567] before(limit=50)=${fullBytes}B after(default)=${jsonBytes}B visible=${totalBytes}B kept=${JSON.parse(jsonText).results.length}/50\n`);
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
    expect(body.inline_budget.continuation).toContain('get_page');

    // Top-ranked order is preserved verbatim, with richer excerpts on top-5 hits than tail hits.
    expect(body.results.length).toBeGreaterThanOrEqual(10);
    expect(body.results.map((r: { slug: string }) => r.slug)).toEqual(
      fullBody.results.slice(0, body.results.length).map((r: { slug: string }) => r.slug),
    );
    expect(body.results[0].chunk.length).toBeGreaterThan(body.results[5].chunk.length);

    // Compacted chunks carry get_page drill-down guidance and well-formed UTF-16.
    const compactedHit = body.results.find((r: { chunk?: string }) => typeof r.chunk === 'string' && r.chunk.includes('truncated '));
    expect(compactedHit).toBeDefined();
    expect(compactedHit.chunk).toContain(`get_page("${compactedHit.slug}")`);
    for (const r of body.results) {
      if (typeof r.chunk === 'string') expect(r.chunk.isWellFormed()).toBe(true);
    }
  });

  test('explicit caller controls (limit, budget_tokens, max_chars, remote=false, thinClient, resultRows=full) bypass inline trimming', async () => {
    const withLimit = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY, limit: 50 }, STARTER_OPTS));
    const limitBody = JSON.parse(withLimit.content[0]!.text);
    expect(limitBody.results.length).toBe(50);
    expect(limitBody.inline_budget).toBeUndefined();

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

  test('verbs surface never suggests uncallable get_page in inline_budget hint or chunk markers', async () => {
    const res = await withEnv({ GBRAIN_BACKUP_CHECK: '0' }, () =>
      dispatchToolCall(engine, 'recall', { query: QUERY }, VERBS_OPTS));
    expect(res.isError).toBeFalsy();
    expect(Buffer.byteLength(res.content[0]!.text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const body = JSON.parse(res.content[0]!.text);
    expect(body.truncated).toBe(true);
    expect(body.inline_budget.continuation).not.toContain('get_page');
    expect(body.inline_budget.continuation).toContain('limit');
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

  test('preserves a single giant conversation hit instead of dropping results to empty, with #line= and clipped match_spans', () => {
    const giantBody = 'conversation turn '.repeat(2500);
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: [{
        slug: 'chat/giant-session',
        title: 'Giant Session',
        chunk: fenceTranscriptText(giantBody, 'chat/giant-session'),
        evidence: 'direct_hit',
        create_safety: 'exists',
        provenance: 'chat/giant-session',
        source_id: 'default',
        quoted: 'transcript',
        delivered: {
          unit: 'page',
          chunk_ids: [77],
          line_start: 12,
          line_end: 240,
          match_spans: [{ chunk_id: 77, start: 20, end: 80 }, { chunk_id: 77, start: 5000, end: 5100 }],
          truncated: false,
        },
      }],
    };
    const out = budgetMcpRecallResult(raw, { query: 'turn' }, { remote: true, canGetPage: true }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    expect(out.results.length).toBe(1);
    expect(out.truncated).toBe(true);
    expect(out.inline_budget).toMatchObject({ results_kept: 1, results_dropped: 0, excerpts_compacted: 1 });
    expect(out.results[0].chunk).toContain('get_page("chat/giant-session") #line=12-240');
    expect(out.results[0].delivered.truncated).toBe(true);
    expect(out.results[0].delivered.match_spans).toEqual([{ chunk_id: 77, start: 20, end: 80 }]);
  });

  test('uses around_chunk_id hint when line range is absent', () => {
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: [{
        slug: 'docs/architecture',
        title: 'Architecture',
        chunk: 'architecture detail '.repeat(1500),
        evidence: 'direct_hit',
        create_safety: 'exists',
        provenance: 'docs/architecture',
        delivered: { unit: 'chunk', chunk_ids: [404], truncated: false },
      }],
    };
    const out = budgetMcpRecallResult(raw, { query: 'architecture' }, { remote: true, canGetPage: true }) as any;
    expect(out.results[0].chunk).toContain('get_page("docs/architecture", around_chunk_id=404)');
  });

  test('never splits <REDACTED:...> markers or UTF-16 surrogate pairs at the excerpt cut boundary', () => {
    const marker = '<REDACTED:secret:ss_0123456789ab>';
    const chunkWithRedaction = 'a'.repeat(1190) + marker + 'b'.repeat(25_000);
    const chunkWithEmoji = 'a'.repeat(1199) + '🚀' + 'b'.repeat(25_000);
    const raw = {
      protocol_version: 1,
      facts: [],
      total: 0,
      results: [
        { slug: 'notes/redacted', title: 'R', chunk: chunkWithRedaction, evidence: 'direct_hit', create_safety: 'exists', provenance: 'notes/redacted' },
        { slug: 'notes/emoji', title: 'E', chunk: chunkWithEmoji, evidence: 'direct_hit', create_safety: 'exists', provenance: 'notes/emoji' },
      ],
    };
    const out = budgetMcpRecallResult(raw, { query: 'test' }, { remote: true, canGetPage: true }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
    const r0: string = out.results[0].chunk;
    expect(r0.includes('<REDACTED:')).toBe(false); // split atomically before the partial marker
    const r1: string = out.results[1].chunk;
    expect(r1.isWellFormed()).toBe(true);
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
    // Force a tight budget that keeps only fact 1 (compacted).
    const out = budgetMcpRecallResult(raw, {}, { remote: true, maxBytes: 2_500 }) as any;
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(2_500);
    expect(out.facts.length).toBe(1);
    expect(out.total).toBe(1);
    expect(out.facts_groups).toEqual([{ source_id: 'default', entity_slug: 'people/alice-example', fact_ids: ['1'] }]);
    // Fewer than 2 entity candidates remain, so entity_unspecified is dropped cleanly.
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
        evidence: 'direct_hit', create_safety: 'exists', provenance: `notes/n-${i}`,
      })),
    };
    // Null/empty optional sizing params do NOT bypass budgeting.
    const out = budgetMcpRecallResult(big, { limit: null, budget_tokens: '' }, { remote: true }) as any;
    expect(out.truncated).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(out), 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
  });
});
