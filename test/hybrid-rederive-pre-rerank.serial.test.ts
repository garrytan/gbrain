/**
 * Regression test for #10923 (excludeRederivePages in hybridSearch):
 *  - Pages with needs_rederive = true are dropped BEFORE hosted reranking so
 *    redacted/quarantined/rederive-pending chunk text never leaves the host.
 *  - Dropping needs_rederive pages happens BEFORE limit slicing so live pages
 *    are not displaced by hidden ones.
 *  - Keyword-only (keyless) search also excludes needs_rederive pages.
 *  - dropRederivePages rethrows GBrainCapabilityRefusalError and fails closed
 *    per single page on transient storage errors without dropping valid hits.
 *
 * Serial: mutates the module-global gateway transports.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { dropRederivePages } from '../src/core/search/hybrid/rank.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import type { SearchResult } from '../src/core/types.ts';

const { hybridSearch } = await import('../src/core/search/hybrid.ts');
const {
  configureGateway,
  resetGateway,
  __setEmbedTransportForTests,
  __setRerankTransportForTests,
} = await import('../src/core/ai/gateway.ts');
const { PGLiteEngine } = await import('../src/core/pglite-engine.ts');

let engine: InstanceType<typeof PGLiteEngine>;
let tmpHome: string;
const savedGbrainHome = process.env.GBRAIN_HOME;
const savedAuditDir = process.env.GBRAIN_AUDIT_DIR;
const savedVoyage = process.env.VOYAGE_API_KEY;

beforeAll(async () => {
  tmpHome = mkdtempSync(join(tmpdir(), 'gbrain-rederive-prerank-'));
  process.env.GBRAIN_HOME = tmpHome;
  process.env.GBRAIN_AUDIT_DIR = join(tmpHome, 'audit');
  delete process.env.VOYAGE_API_KEY;

  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();

  const rows: Array<{ slug: string; title: string; content: string; vecVal: number }> = [
    {
      slug: 'hidden-rederive-page',
      title: 'Acme Revenue Rederive Secret',
      content: 'Acme Revenue Rederive Secret REDACTED_MARKER_99999 annual revenue 99M',
      vecVal: 0.25,
    },
    {
      slug: 'live-page-one',
      title: 'Acme Revenue Public Note One',
      content: 'Acme Revenue Public Note One reported 10M annual revenue',
      vecVal: 0.2,
    },
    {
      slug: 'live-page-two',
      title: 'Acme Revenue Public Note Two',
      content: 'Acme Revenue Public Note Two reported 12M annual revenue',
      vecVal: 0.2,
    },
  ];
  for (const row of rows) {
    await engine.putPage(row.slug, { type: 'company', title: row.title, compiled_truth: row.content });
    await installFixtureChunks(engine, row.slug, [
      {
        chunk_index: 0,
        chunk_text: row.content,
        chunk_source: 'compiled_truth',
        embedding: new Float32Array(1536).fill(row.vecVal),
      },
    ]);
  }

  const [hiddenPage] = await engine.executeRaw<{ id: number }>(
    `SELECT id FROM pages WHERE slug = 'hidden-rederive-page'`,
  );
  await engine.executeRaw(
    `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_lowered')`,
    [String(hiddenPage!.id)],
  );
});

afterEach(() => {
  __setEmbedTransportForTests(null);
  __setRerankTransportForTests(null);
  resetGateway();
});

afterAll(async () => {
  await engine.disconnect();
  rmSync(tmpHome, { recursive: true, force: true });
  if (savedGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = savedGbrainHome;
  if (savedAuditDir === undefined) delete process.env.GBRAIN_AUDIT_DIR; else process.env.GBRAIN_AUDIT_DIR = savedAuditDir;
  if (savedVoyage === undefined) delete process.env.VOYAGE_API_KEY; else process.env.VOYAGE_API_KEY = savedVoyage;
});

describe('hybridSearch excludeRederivePages (#10923)', () => {
  test('filters needs_rederive pages BEFORE hosted reranker and preserves top-K live hits', async () => {
    resetGateway();
    configureGateway({
      embedding_model: 'openai:text-embedding-3-large',
      embedding_dimensions: 1536,
      env: { OPENAI_API_KEY: 'sk-fake', VOYAGE_API_KEY: 'pa-fake' },
    });
    __setEmbedTransportForTests((async (args: { values: string[] }) => ({
      embeddings: Array.from({ length: args.values.length }, () => Array.from({ length: 1536 }, () => 0.25)),
    })) as never);

    const rerankedDocs: string[] = [];
    __setRerankTransportForTests(async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { documents?: string[] };
      const docs = Array.isArray(body.documents) ? body.documents : [];
      rerankedDocs.push(...docs);
      return new Response(
        JSON.stringify({
          results: docs.map((_, index) => ({ index, relevance_score: 0.95 - index * 0.05 })),
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    });

    const hits = await hybridSearch(engine, 'Acme Revenue', {
      limit: 2,
      excludeRederivePages: true,
    });

    expect(rerankedDocs.length).toBe(2);
    expect(rerankedDocs.some((d) => d.includes('REDACTED_MARKER_99999'))).toBe(false);
    expect(hits.map((h) => h.slug).sort()).toEqual(['live-page-one', 'live-page-two']);
  });

  test('keyword-only keyless path drops needs_rederive pages before slicing', async () => {
    resetGateway();
    configureGateway({ embedding_model: 'none', env: {} });
    const hits = await hybridSearch(engine, 'Acme Revenue', {
      limit: 2,
      excludeRederivePages: true,
    });
    expect(hits.map((h) => h.slug).sort()).toEqual(['live-page-one', 'live-page-two']);
  });

  test('dropRederivePages rethrows capability refusals and fails closed per page on transient errors', async () => {
    const sample: SearchResult[] = [
      { chunk_id: 1, page_id: 1, slug: 'ok-page', title: 'Ok', type: 'note', chunk_text: 'ok', chunk_source: 'compiled_truth', score: 0.9, chunk_index: 0, stale: false },
      { chunk_id: 2, page_id: 2, slug: 'flaky-page', title: 'Flaky', type: 'note', chunk_text: 'flaky', chunk_source: 'compiled_truth', score: 0.8, chunk_index: 0, stale: false },
    ];

    const transientEngine = {
      async pageAwaitsRederive(id: number) {
        if (id === 2) throw new Error('transient connection reset');
        return false;
      },
    } as unknown as BrainEngine;
    const kept = await dropRederivePages(transientEngine, sample);
    expect(kept.map((r) => r.slug)).toEqual(['ok-page']);

    const refusedEngine = {
      async pageAwaitsRederive() {
        throw Object.assign(new Error('engine lacks pageAwaitsRederive'), { code: 'engine_capability_missing' });
      },
    } as unknown as BrainEngine;
    await expect(dropRederivePages(refusedEngine, sample)).rejects.toThrow('engine lacks pageAwaitsRederive');
  });
});
