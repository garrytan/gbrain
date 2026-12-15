/**
 * #7491: a question naming an identifier ("What did the latest weekly digest
 * (#412) say?") must return the one page holding it. Three shapes lost it:
 * (1) no chunk holds every word, the any-word retry ranks the target first,
 * and hybrid drops relaxed rows while the vector arm is healthy; (2) the retry
 * ranks long chunks repeating common words above the short chunk holding the
 * identifier; (3) an unrelated chunk holds every word, so the strict match
 * never reaches the target. The identifier probe
 * (search/keyword-identifier-probe.ts) matches the AND of the query's
 * identifier tokens under the same scope and filters, and its rows vote like
 * strict rows.
 *
 * PGLite here, PostgreSQL through test/e2e/identifier-probe-postgres.test.ts.
 * Serial: it stubs the process-wide embedding transport.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { hybridSearch } from '../../src/core/search/hybrid.ts';
import { configureGateway, resetGateway, __setEmbedTransportForTests, __setRerankTransportForTests } from '../../src/core/ai/gateway.ts';
import type { SearchOpts } from '../../src/core/types.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { callSearch } from '../helpers/keyword-paging-fixture.ts';
import { identifierProbeQuery } from '../../src/core/search/keyword-identifier-probe.ts';
import { degradedStampFor, degradedStampLine } from '../../src/core/degraded-stamp.ts';
import type { HybridSearchMeta } from '../../src/core/types.ts';

const DIMS = 1536;
const MODEL = 'openai:text-embedding-3-large';
/** The query embeds to e0; template pages sit closer to it than the target. */
const QUERY_VEC = Array.from({ length: DIMS }, (_, j) => (j === 0 ? 1 : 0));
const vec = (spread: number) => '[' + Array.from({ length: DIMS }, (_, j) => (j === 0 ? 1 : j === 1000 ? spread : 0)).join(',') + ']';
const CLOSE = vec(0.05);
const FAR = vec(0.6);

const DIGEST_Q = 'What did the latest weekly digest (#412) say?';
const REPORT_Q = 'What did digest report #412 say?';
const TARGET = 'digests/weekly-digest-412';
const REPORT_TARGET = 'reports/digest-412';
const REMOTE: SearchOpts = { requireSafeChunks: true, excludePrivate: true, sourceId: 'default' };

let prevHome: string | undefined;
let home: string;

beforeAll(() => {
  prevHome = process.env.GBRAIN_HOME;
  home = mkdtempSync(join(tmpdir(), 'gbrain-identifier-probe-'));
  process.env.GBRAIN_HOME = home;
  configureGateway({ embedding_model: MODEL, embedding_dimensions: DIMS, env: { OPENAI_API_KEY: 'sk-test', VOYAGE_API_KEY: 'pa-test' } });
  __setEmbedTransportForTests(async (args: any) => ({ embeddings: args.values.map(() => QUERY_VEC) }) as any);
});

afterAll(() => {
  __setRerankTransportForTests(null);
  __setEmbedTransportForTests(null);
  resetGateway();
  if (prevHome === undefined) delete process.env.GBRAIN_HOME;
  else process.env.GBRAIN_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

for (const kind of testBackends()) {
  describe('identifier probe (' + kind + ')', () => {
    let engine: BrainEngine;
    let close: () => Promise<void>;

    beforeAll(async () => {
      if (kind === 'postgres') {
        ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
      } else {
        engine = new PGLiteEngine();
        await engine.connect({});
        await engine.initSchema();
        close = () => engine.disconnect();
      }
      await engine.executeRaw("INSERT INTO sources(id,name,config) VALUES ('other','other','{}') ON CONFLICT DO NOTHING");
    }, 120_000);

    afterAll(async () => {
      await close?.();
    });

    async function page(slug: string, title: string, body: string, embedding: string, extra: { sourceId?: string; frontmatter?: Record<string, unknown> } = {}) {
      const sourceId = extra.sourceId ?? 'default';
      await engine.putPage(slug, { type: 'note', title, compiled_truth: body, frontmatter: extra.frontmatter ?? {} } as never, { sourceId } as never);
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: body, chunk_source: 'compiled_truth' }], { sourceId });
      await engine.executeRaw(
        'UPDATE content_chunks SET embedding = $1::vector, model = $4, embedded_text_hash = md5(chunk_text) WHERE page_id = (SELECT id FROM pages WHERE slug = $2 AND source_id = $3)',
        [embedding, slug, sourceId, MODEL],
      );
    }

    const slugs = (rows: Array<{ slug: string }>) => rows.map((r) => r.slug);

    describe('template digests: strict empty, relaxed row demoted (shape 1)', () => {
      beforeAll(async () => {
        await engine.executeRaw('DELETE FROM pages');
        for (let n = 300; n < 420; n++) {
          if (n === 412) continue;
          await page('digests/weekly-digest-' + n, 'Weekly digest (#' + n + ')', 'Weekly digest #' + n + ': channel summary for the week, items reviewed and owners noted.', CLOSE);
        }
        await page(TARGET, 'Weekly digest (#412)', 'Weekly digest #412: channel summary for the week, items reviewed and owners noted.', FAR);
      }, 300_000);

      test('the keyword arm returns the target first, as a row that votes like a strict row', async () => {
        const rows = await engine.searchKeyword(DIGEST_Q, { limit: 20, orFallback: true });
        expect(rows[0]?.slug).toBe(TARGET);
        expect(rows[0]?.keyword_relaxed).toBeUndefined();
      });

      test('hybrid search ranks the target first while the vector arm is healthy', async () => {
        const results = await hybridSearch(engine, DIGEST_Q, { limit: 10, expansion: false });
        expect(results.length).toBeGreaterThan(0);
        expect(results[0]?.slug).toBe(TARGET);
      });

      test('a query of the identifier and template words alone still ranks the target first', async () => {
        const results = await hybridSearch(engine, 'weekly digest #412', { limit: 10, expansion: false });
        expect(results[0]?.slug).toBe(TARGET);
      });

      test('without an identifier the relaxed rows are still dropped from fusion', async () => {
        const q = 'What did the latest weekly digest say?';
        const relaxed = await engine.searchKeyword(q, { limit: 20, orFallback: true });
        expect(relaxed.length).toBeGreaterThan(0);
        expect(relaxed.every((r) => r.keyword_relaxed === true)).toBe(true);
        const results = await hybridSearch(engine, q, { limit: 10, expansion: false });
        expect(results.every((r) => r.keyword_relaxed !== true)).toBe(true);
      });

      test('precision callers (no orFallback) keep the strict-AND contract', async () => {
        expect(await engine.searchKeyword(DIGEST_Q, { limit: 20 })).toHaveLength(0);
      });
    });

    describe('common-word chunks outrank the identifier chunk (shapes 2 and 3)', () => {
      const filler = 'They say the digest report was fine. The digest report says they say the report was fine and the digest was fine.';

      beforeAll(async () => {
        await engine.executeRaw('DELETE FROM pages');
        for (let i = 0; i < 60; i++) await page('reports/filler-' + i, 'Status note ' + i, filler + ' Note ' + i + '.', CLOSE);
        // The vector arm cannot tell these pages apart: every page ties with the target.
        await page(REPORT_TARGET, 'Channel summary', 'Digest 412 channel summary.', CLOSE);
      }, 300_000);

      test('shape 2: strict empty, the any-word retry alone leaves the target out', async () => {
        const rows = await engine.searchKeyword(REPORT_Q, { limit: 20, orFallback: true });
        expect(slugs(rows)).toContain(REPORT_TARGET);
        expect(rows[0]?.slug).toBe(REPORT_TARGET);
        const results = await hybridSearch(engine, REPORT_Q, { limit: 10, expansion: false });
        expect(slugs(results).slice(0, 5)).toContain(REPORT_TARGET);
      });

      test('shape 3: a strict hit on an unrelated chunk does not hide the target', async () => {
        await page('reports/filler-412', 'Status note 412', filler + ' Ticket 412.', CLOSE);
        try {
          const strict = await engine.searchKeyword(REPORT_Q, { limit: 20 });
          expect(slugs(strict)).toEqual(['reports/filler-412']);
          const rows = await engine.searchKeyword(REPORT_Q, { limit: 20, orFallback: true });
          expect(slugs(rows)).toEqual(['reports/filler-412', REPORT_TARGET]);
          expect(rows.every((r) => r.keyword_relaxed !== true)).toBe(true);
          const results = await hybridSearch(engine, REPORT_Q, { limit: 10, expansion: false });
          expect(slugs(results).slice(0, 5)).toContain(REPORT_TARGET);
        } finally {
          await engine.executeRaw("DELETE FROM pages WHERE slug = 'reports/filler-412'");
        }
      });

    });

    describe('scope and visibility (remote caller)', () => {
      beforeAll(async () => {
        await engine.executeRaw('DELETE FROM pages');
        for (let n = 300; n < 330; n++) {
          await page('digests/weekly-digest-' + n, 'Weekly digest (#' + n + ')', 'Weekly digest #' + n + ': channel summary for the week.', CLOSE);
        }
        await page(TARGET, 'Weekly digest (#412)', 'Weekly digest #412: channel summary for the week.', FAR);
        await page('digests/other-source-412', 'Weekly digest (#412) mirror', 'Weekly digest #412: mirrored channel summary for the week.', FAR, { sourceId: 'other' });
        await page('digests/private-412', 'Weekly digest (#412) draft', 'Weekly digest #412: private draft of the channel summary.', FAR, { frontmatter: { visibility: 'private' } });
        await page('digests/unsealed-412', 'Weekly digest (#412) pending', 'Weekly digest #412: pending copy of the channel summary.', FAR);
        await engine.executeRaw("UPDATE pages SET text_projection_revision = NULL WHERE slug = 'digests/unsealed-412'");
      }, 300_000);

      test('a local unscoped read sees the other-source and private copies (the fixture can leak)', async () => {
        const rows = await engine.searchKeyword(DIGEST_Q, { limit: 20, orFallback: true });
        expect(slugs(rows)).toEqual(expect.arrayContaining([TARGET, 'digests/other-source-412', 'digests/private-412']));
      });

      test('a remote read gets the target and no cross-source, private or unsealed row', async () => {
        const rows = await engine.searchKeyword(DIGEST_Q, { ...REMOTE, limit: 20, orFallback: true });
        expect(rows[0]?.slug).toBe(TARGET);
        for (const leaked of ['digests/other-source-412', 'digests/private-412', 'digests/unsealed-412']) expect(slugs(rows)).not.toContain(leaked);
        const results = await hybridSearch(engine, DIGEST_Q, { ...REMOTE, limit: 10, expansion: false });
        expect(results[0]?.slug).toBe(TARGET);
        for (const leaked of ['digests/other-source-412', 'digests/private-412', 'digests/unsealed-412']) expect(slugs(results)).not.toContain(leaked);
      });

      test.skipIf(kind !== 'pglite')('a probe that times out stamps the result degraded, never a silent miss', async () => {
        const db = (engine as unknown as { db: { query: (...args: unknown[]) => Promise<unknown> } }).db;
        const query = db.query;
        const probe = identifierProbeQuery(DIGEST_Q);
        db.query = function (this: unknown, ...args: unknown[]) {
          if ((args[1] as unknown[] | undefined)?.[0] === probe) return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { name: 'TimeoutError' }));
          return query.apply(this, args);
        };
        try {
          let meta: HybridSearchMeta | undefined;
          await hybridSearch(engine, DIGEST_Q, { limit: 10, expansion: false, onMeta: m => { meta = m; } });
          expect(meta?.degraded).toContainEqual({ stage: 'keyword_candidates_incomplete', reason: 'timeout' });
          const { rows, retrieval } = await callSearch(engine, { query: DIGEST_Q }, false);
          expect(retrieval.degraded).toContainEqual({ stage: 'keyword_candidates_incomplete', reason: 'timeout' });
          const stamp = degradedStampFor('search', rows, { retrieval });
          expect(stamp?.reasons).toContain('keyword_candidates_incomplete');
          expect(degradedStampLine(stamp!)).toStartWith('[gbrain degraded: keyword_candidates_incomplete');
        } finally {
          db.query = query;
        }
      });
    });

    describe('GST-6937 A2: high-DF region probe saturation guard & rank.ts:611 abstention preservation', () => {
      const REGION_Q = 'What policy applies to payments-api in sa-east-2 when zqxraresymptom occurs during failover?';
      const RARE_TARGET = 'incidents/zqxraresymptom-policy';
      const ERROR_CODE_Q = 'What mitigation applies to ERR-BURST-429 when qzxburstnote triggers throttling?';

      beforeAll(async () => {
        await engine.executeRaw('DELETE FROM pages');
        const rev = '00000000-0000-4000-8000-000000000001';
        // Bulk-seed 505 high-DF sa-east-2 flood pages in 'default' (>= PROBE_SATURATION_MIN_PAGES = 500).
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
           SELECT 'logs/sa-east-2-noise-' || i, 'default', 'note', 'Payments log ' || i,
             'Routine payments-api deployment log ' || i || ' in sa-east-2: status ok, failover nominal.',
             '${rev}'::uuid, '${rev}'::uuid, 4
           FROM generate_series(1, 505) i`,
        );
        await engine.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
           SELECT p.id, 0, p.compiled_truth, 'compiled_truth'
           FROM pages p WHERE p.slug LIKE 'logs/sa-east-2-noise-%'`,
        );
        await engine.executeRaw(
          `UPDATE content_chunks SET embedding = $1::vector, model = $2, embedded_text_hash = md5(chunk_text)
           WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE 'logs/sa-east-2-noise-%' ORDER BY id LIMIT 35)`,
          [CLOSE, MODEL],
        );
        await page(
          RARE_TARGET,
          'Payments failover policy',
          'When zqxraresymptom occurs, switch traffic immediately using the manual override procedure.',
          FAR,
        );
        // Selective ~200-page error-code fixture (pt-24 shape: < 500 threshold, MUST NOT falsely saturate).
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
           SELECT 'logs/err-burst-429-' || i, 'default', 'note', 'Burst log ' || i,
             'Service alert ' || i || ' for ERR-BURST-429 in ap-southeast-1.',
             '${rev}'::uuid, '${rev}'::uuid, 4
           FROM generate_series(1, 200) i`,
        );
        await engine.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
           SELECT p.id, 0, p.compiled_truth, 'compiled_truth'
           FROM pages p WHERE p.slug LIKE 'logs/err-burst-429-%'`,
        );
        await engine.executeRaw(
          `UPDATE content_chunks SET embedding = $1::vector, model = $2, embedded_text_hash = md5(chunk_text)
           WHERE page_id IN (SELECT id FROM pages WHERE slug LIKE 'logs/err-burst-429-%' ORDER BY id LIMIT 35)`,
          [CLOSE, MODEL],
        );
        await page(
          'incidents/qzxburstnote-runbook',
          'Burst throttling runbook',
          'When qzxburstnote triggers throttling, apply circuit breaker step 2.',
          FAR,
        );
        // Remote excludePrivate scoping fixture: 505 visibility:private pages holding 'eu-central-2' + 1 public page in 'default'.
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, knowledge_revision, text_projection_revision, chunker_version)
           SELECT 'private/eu-central-2-' || i, 'default', 'note', 'Private eu-central-2 ' || i,
             'Private eu-central-2 record ' || i || '.', '{"visibility":"private"}'::jsonb,
             '${rev}'::uuid, '${rev}'::uuid, 4
           FROM generate_series(1, 505) i`,
        );
        await engine.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
           SELECT p.id, 0, p.compiled_truth, 'compiled_truth'
           FROM pages p WHERE p.slug LIKE 'private/eu-central-2-%'`,
        );
        await page(
          'incidents/public-eu-central-2-only',
          'Public eu-central-2 note',
          'Single public eu-central-2 escalation note.',
          FAR,
          { sourceId: 'default' },
        );
        // Cross-scope isolation fixture: 505 pages in 'other' holding 'ap-south-1', only 1 in 'default'.
        await engine.executeRaw(
          `INSERT INTO pages (slug, source_id, type, title, compiled_truth, knowledge_revision, text_projection_revision, chunker_version)
           SELECT 'logs/other-ap-south-1-' || i, 'other', 'note', 'Other region log ' || i,
             'Routine log ' || i || ' in ap-south-1 for other source.',
             '${rev}'::uuid, '${rev}'::uuid, 4
           FROM generate_series(1, 505) i`,
        );
        await engine.executeRaw(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source)
           SELECT p.id, 0, p.compiled_truth, 'compiled_truth'
           FROM pages p WHERE p.slug LIKE 'logs/other-ap-south-1-%'`,
        );
        await page(
          'incidents/default-ap-south-1-only',
          'Default ap-south-1 note',
          'Single ap-south-1 escalation note in default source.',
          FAR,
          { sourceId: 'default' },
        );
      }, 300_000);

      test('high-DF sa-east-2 probe saturates (>= 500), keeps runRelaxed rare hit at rank 1, and leaves zero untagged noise', async () => {
        const rows = await engine.searchKeyword(REGION_Q, { limit: 50, orFallback: true, sourceId: 'default' });
        expect(rows.length).toBeGreaterThan(0);
        expect(rows[0]?.slug).toBe(RARE_TARGET);
        expect(rows[0]?.keyword_relaxed).toBe(true);
        expect((rows[0] as { keyword_rarity_ranked?: boolean }).keyword_rarity_ranked).toBe(true);
        // Zero untagged high-DF sa-east-2 rows may spoof strictKeywordCount.
        expect(rows.filter((r) => !r.keyword_relaxed).length).toBe(0);
      });

      test('selective ~200-page ERR-BURST-429 probe stays unsaturated (keyword_probe=true) and still reserves tail slots for runRelaxed', async () => {
        const rows = await engine.searchKeyword(ERROR_CODE_Q, { limit: 50, orFallback: true, sourceId: 'default' });
        expect(rows.length).toBe(50);
        // Selective 200-page error-code probe is kept as unsaturated keyword_probe=true.
        expect((rows[0] as { keyword_probe?: boolean }).keyword_probe).toBe(true);
        expect(rows[0]?.keyword_relaxed).toBeUndefined();
        // Tail-slot reservation still admits the rare qzxburstnote runbook from runRelaxed.
        expect(rows.some((r) => r.slug === 'incidents/qzxburstnote-runbook' && r.keyword_relaxed === true)).toBe(true);
      });

      test('hybridSearch with healthy vector arm admits the rare target into rerank pool without extra orFill call', async () => {
        let receivedDocs: string[] = [];
        let searchKeywordCalls = 0;
        const origSearchKeyword = engine.searchKeyword.bind(engine);
        const spyEngine = Object.create(engine) as BrainEngine;
        spyEngine.searchKeyword = (async (...args: Parameters<BrainEngine['searchKeyword']>) => {
          searchKeywordCalls++;
          return origSearchKeyword(...args);
        }) as BrainEngine['searchKeyword'];

        __setRerankTransportForTests(async (_url, init) => {
          const payload = JSON.parse(init.body as string) as { documents: string[] };
          receivedDocs = payload.documents;
          const results = payload.documents.map((doc, index) => ({
            index,
            relevance_score: doc.includes('zqxraresymptom') ? 0.98 : 0.1 - index * 0.001,
          }));
          results.sort((a, b) => b.relevance_score - a.relevance_score);
          return new Response(JSON.stringify({ results }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        try {
          const results = await hybridSearch(spyEngine, REGION_Q, {
            limit: 10,
            expansion: false,
            sourceId: 'default',
            reranker: { enabled: true, model: 'voyage:rerank-2.5', topNIn: 25, topNOut: null },
          });
          expect(receivedDocs.some((d) => d.includes('zqxraresymptom'))).toBe(true);
          expect(results[0]?.slug).toBe(RARE_TARGET);
          // Reused relaxedKeywordCandidates from the single searchKeyword call; zero extra orFill scan.
          expect(searchKeywordCalls).toBe(1);
        } finally {
          __setRerankTransportForTests(null);
        }
      });

      test('hybridSearch unsaturated >=5-row ERR-BURST-429 probe does not inflate strictKeywordCount and admits rare runbook to rerank', async () => {
        let receivedDocs: string[] = [];
        __setRerankTransportForTests(async (_url, init) => {
          const payload = JSON.parse(init.body as string) as { documents: string[] };
          receivedDocs = payload.documents;
          const results = payload.documents.map((doc, index) => ({
            index,
            relevance_score: doc.includes('qzxburstnote') ? 0.99 : 0.1 - index * 0.001,
          }));
          results.sort((a, b) => b.relevance_score - a.relevance_score);
          return new Response(JSON.stringify({ results }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        try {
          const results = await hybridSearch(engine, ERROR_CODE_Q, {
            limit: 10,
            expansion: false,
            sourceId: 'default',
            reranker: { enabled: true, model: 'voyage:rerank-2.5', topNIn: 25, topNOut: null },
          });
          expect(receivedDocs.some((d) => d.includes('qzxburstnote'))).toBe(true);
          expect(results[0]?.slug).toBe('incidents/qzxburstnote-runbook');
        } finally {
          __setRerankTransportForTests(null);
        }
      });

      test('saturation is scoped: 505 pages in other source do not saturate a single hit in default source', async () => {
        const q = 'What is the escalation note for ap-south-1 outage?';
        const rows = await engine.searchKeyword(q, { limit: 50, orFallback: true, sourceId: 'default' });
        expect(rows[0]?.slug).toBe('incidents/default-ap-south-1-only');
        expect((rows[0] as { keyword_probe?: boolean }).keyword_probe).toBe(true);
        expect(rows[0]?.keyword_relaxed).toBeUndefined();
      });

      test('saturation is visibility-scoped: 505 private pages do not saturate matched_pages under excludePrivate', async () => {
        const q = 'What is the escalation note for eu-central-2 outage?';
        const rows = await engine.searchKeyword(q, { limit: 50, orFallback: true, ...REMOTE });
        expect(rows[0]?.slug).toBe('incidents/public-eu-central-2-only');
        expect((rows[0] as { keyword_probe?: boolean }).keyword_probe).toBe(true);
        expect(rows[0]?.keyword_relaxed).toBeUndefined();
      });

      test('rank.ts:611 strictKeywordCount===0 abstention guard stays intact with zero redundant OR scan', async () => {
        let searchKeywordCalls = 0;
        const origSearchKeyword = engine.searchKeyword.bind(engine);
        const spyEngine = Object.create(engine) as BrainEngine;
        spyEngine.searchKeyword = (async (...args: Parameters<BrainEngine['searchKeyword']>) => {
          searchKeywordCalls++;
          return origSearchKeyword(...args);
        }) as BrainEngine['searchKeyword'];

        __setRerankTransportForTests(async (_url, init) => {
          const payload = JSON.parse(init.body as string) as { documents: string[] };
          const results = payload.documents.map((_doc, index) => ({
            index,
            relevance_score: 0.05 - index * 0.001,
          }));
          return new Response(JSON.stringify({ results }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        });
        try {
          // Query whose terms (including identifier UNSEEN-99999) match zero chunks in default source.
          await hybridSearch(spyEngine, 'unseenwidget UNSEEN-99999 nonexistenttoken', {
            limit: 10,
            expansion: false,
            sourceId: 'default',
            reranker: { enabled: true, model: 'voyage:rerank-2.5', topNIn: 25, topNOut: null },
          });
          // Exactly one searchKeyword call (keyword arm); fetchRareLexCandidates MUST NOT fire a second OR scan.
          expect(searchKeywordCalls).toBe(1);
        } finally {
          __setRerankTransportForTests(null);
        }
      });
    });
  });
}
