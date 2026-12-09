/**
 * GST-5929: MCP recall({ question }) without query must not silently skip
 * page search on factless brains (HARN-326: 46.5% of Opus calls passed
 * { question, budget_tokens } without query and got empty facts: []).
 *
 * Protects:
 * - recall({ question, budget_tokens }) on a factless page-populated brain
 *   returns ranked results[] bounded by budget_tokens (local and remote MCP).
 * - Remote MCP recall({ question }) enforces excludePrivate, eligibility
 *   (quarantine), and recall-inline-budget.ts (<= 23 KB when unsized).
 * - Explicit fact-only selectors (entity, session_id, since, grep) do not
 *   trigger the page-search fallback when query is omitted.
 * - Natural-language punctuation in question (colons, hyphens, quotes) never
 *   triggers search-operator invalid_params refusals.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { operations, operationsByName, type OperationContext } from '../src/core/operations.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { allowedOpNames } from '../src/mcp/surface.ts';
import { DEFAULT_RECALL_INLINE_BYTES } from '../src/mcp/recall-inline-budget.ts';
import { configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { asOwner } from './helpers/owner-tier.ts';

const STARTER_OPTS = {
  remote: true,
  transport: 'stdio' as const,
  surface: 'starter' as const,
  allowedOps: allowedOpNames(operations, 'starter'),
  sourceId: 'default',
};

const noopLogger = { info() {}, warn() {}, error() {}, debug() {} };

let engine: PGLiteEngine;

function localCtx(): OperationContext {
  return {
    engine,
    config: { engine: 'pglite' },
    logger: noopLogger,
    dryRun: false,
    remote: false,
    sourceId: 'default',
  } as OperationContext;
}

beforeAll(async () => {
  configureGateway({ env: {} });
  engine = new PGLiteEngine();
  await engine.connect({ engine: 'pglite' } as never);
  await engine.initSchema();
  await engine.setConfig('search.track_retrieval', 'false');

  await asOwner(engine, async tx => {
    await importFromContent(
      tx,
      'architecture/token-bucket-limiter',
      serializeMarkdown(
        {},
        '# Token Bucket Limiter\n\nThe gateway token bucket limiter enforces per-tenant burst capacity and refill rate across edge workers. Refill jitter uses deterministic seeded backoff.',
        '',
        { type: 'concept', title: 'Token Bucket Limiter', tags: ['gateway', 'rate-limit'] },
      ),
      { noEmbed: true, forceRechunk: true },
    );
    await importFromContent(
      tx,
      'private/secret-limiter-keys',
      serializeMarkdown(
        { privacy: 'private' },
        '# Secret Limiter Keys\n\nPrivate token bucket limiter override keys for emergency bypass.',
        '',
        { type: 'note', title: 'Secret Limiter Keys', tags: ['gateway'] },
      ),
      { noEmbed: true, forceRechunk: true },
    );
    await importFromContent(
      tx,
      'notes/quarantined-limiter',
      serializeMarkdown(
        {},
        '# Quarantined Limiter\n\nToken bucket limiter spam scrape payload.',
        '',
        { type: 'note', title: 'Quarantined Limiter', tags: ['gateway'] },
      ),
      { noEmbed: true, forceRechunk: true },
    );
    await tx.executeRaw(
      `UPDATE pages SET frontmatter = COALESCE(frontmatter, '{}'::jsonb) || '{"quarantine": {"reason": "junk_pattern", "detail": "test"}}'::jsonb WHERE slug = 'notes/quarantined-limiter'`,
    );
    // Bulk pages to verify recall-inline-budget.ts bounds unsized starter recall({ question }).
    for (let i = 0; i < 30; i++) {
      const slug = `notes/kestrel-telemetry-${String(i).padStart(2, '0')}`;
      const body = `# Kestrel Telemetry Pipeline ${i}\n\n` +
        `Kestrel telemetry pipeline stage ${i} aggregates latency histograms, span checkpoints, retry budgets, and backpressure counters across distributed worker nodes. `.repeat(16);
      await importFromContent(
        tx,
        slug,
        serializeMarkdown({}, body, '', { type: 'note', title: `Kestrel Telemetry ${i}`, tags: ['kestrel'] }),
        { noEmbed: true, forceRechunk: true },
      );
    }
  });
}, 120_000);

afterAll(async () => {
  resetGateway();
  await engine.disconnect();
});

describe('GST-5929: recall({ question }) without query searches pages on factless brains', () => {
  test('local recall({ question, budget_tokens }) returns ranked page results bounded by budget', async () => {
    const out = await operationsByName.recall.handler(localCtx(), {
      question: 'How does the token bucket limiter enforce burst capacity?',
      budget_tokens: 2000,
    }) as Record<string, any>;

    expect(out.facts).toEqual([]);
    expect(out.total).toBe(0);
    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.map((r: any) => r.slug)).toContain('architecture/token-bucket-limiter');
    expect(out.results.map((r: any) => r.slug)).not.toContain('notes/quarantined-limiter');
    expect(out.budget_tokens).toBe(2000);
    expect(out.budget_used).toBeGreaterThan(0);
    expect(out.budget_used).toBeLessThanOrEqual(2000);
  });

  test('remote MCP starter recall({ question, budget_tokens }) returns world pages and excludes private/quarantined pages', async () => {
    const res = await dispatchToolCall(
      engine,
      'recall',
      { question: 'token bucket limiter burst capacity', budget_tokens: 2000 },
      STARTER_OPTS,
    );
    expect(res.isError ?? false).toBe(false);
    const body = JSON.parse((res.content[0] as { text: string }).text) as Record<string, any>;

    expect(body.facts).toEqual([]);
    expect(Array.isArray(body.results)).toBe(true);
    const slugs = body.results.map((r: any) => r.slug);
    expect(slugs).toContain('architecture/token-bucket-limiter');
    expect(slugs).not.toContain('private/secret-limiter-keys');
    expect(slugs).not.toContain('notes/quarantined-limiter');
    expect(body.budget_used).toBeGreaterThan(0);
    expect(body.budget_used).toBeLessThanOrEqual(2000);
  });

  test('unsized remote MCP starter recall({ question }) is bounded by recall-inline-budget.ts', async () => {
    const res = await dispatchToolCall(
      engine,
      'recall',
      { question: 'How does the kestrel telemetry pipeline handle backpressure counters?' },
      STARTER_OPTS,
    );
    expect(res.isError ?? false).toBe(false);
    const text = (res.content[0] as { text: string }).text;
    const body = JSON.parse(text) as Record<string, any>;

    expect(Array.isArray(body.results)).toBe(true);
    expect(body.results.length).toBeGreaterThan(0);
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(DEFAULT_RECALL_INLINE_BYTES);
  });

  test('natural-language punctuation in question does not fail operator parsing', async () => {
    const out = await operationsByName.recall.handler(localCtx(), {
      question: 'What is our "token bucket" limiter policy: per-tenant - before Q2?',
      budget_tokens: 2000,
    }) as Record<string, any>;

    expect(Array.isArray(out.results)).toBe(true);
    expect(out.results.map((r: any) => r.slug)).toContain('architecture/token-bucket-limiter');
  });

  test('explicit fact-only selectors (entity, session_id, since, grep) skip page search when query is omitted', async () => {
    for (const selector of [
      { entity: 'architecture/token-bucket-limiter' },
      { session_id: 'sess-1' },
      { since: '7d' },
      { grep: 'token' },
    ]) {
      const out = await operationsByName.recall.handler(localCtx(), {
        question: 'token bucket limiter',
        ...selector,
      }) as Record<string, any>;
      expect(out.results).toBeUndefined();
    }
  });
});
