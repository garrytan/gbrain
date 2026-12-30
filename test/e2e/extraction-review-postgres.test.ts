/**
 * Extraction quarantine lane (issue #160) — LIVE Postgres parity.
 *
 * The PGLite coverage lives in test/extraction-review.test.ts; this file
 * re-runs the SQL-touching pieces on a real Postgres so the shared
 * `unverifiedExtractionFragment` predicate, the engine method
 * `getUnverifiedExtractionPageIds`, the source-boost guard inside
 * `buildSourceFactorCase`, and the review-op raw SQL are proven on both
 * engines (PGLite can hide postgres.js-specific behavior).
 *
 * Gated by DATABASE_URL via hasDatabase(); skips cleanly when unset.
 *
 *   Run: DATABASE_URL=... bun test test/e2e/extraction-review-postgres.test.ts
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { hasDatabase, setupLegacyEmbeddingDB, teardownDB } from './helpers.ts';
import { enrichEntity } from '../../src/core/enrichment-service.ts';
import { isUnverifiedExtraction, STATUS_VERIFIED, EXTRACTION_STATUS_KEY } from '../../src/core/extraction-review.ts';
import { operationsByName, type OperationContext } from '../../src/core/operations.ts';
import { unquoteFactText } from '../../src/core/search/transcript-quote.ts';

const RUN = hasDatabase();
const d = RUN ? describe : describe.skip;

let engine: PostgresEngine;

function ctx(over: Partial<OperationContext> = {}): OperationContext {
  return {
    engine,
    config: {} as OperationContext['config'],
    logger: { info() {}, warn() {}, error() {}, debug() {} } as unknown as OperationContext['logger'],
    dryRun: false,
    remote: true,
    sourceId: 'default',
    ...over,
  } as OperationContext;
}

/** A real write (import) seals each page's text projection; seal the fixture pages the same way so they read as live pages. */
async function seal(): Promise<void> {
  await engine.executeRaw(`UPDATE pages SET text_projection_revision = knowledge_revision WHERE text_projection_revision IS NULL`);
}

d('extraction quarantine lane (live Postgres)', () => {
  beforeAll(async () => {
    engine = await setupLegacyEmbeddingDB();
  }, 60_000);

  afterAll(async () => {
    await teardownDB();
  }, 60_000);

  test('untrusted enrichEntity → markers; getUnverifiedExtractionPageIds sees them', async () => {
    await enrichEntity(engine, { entityName: 'Pg Fake', entityType: 'person', context: 'c', sourceSlug: 's' });
    await enrichEntity(engine, { entityName: 'Pg Real', entityType: 'person', context: 'c', sourceSlug: 's' }, { trusted: true });
    const fake = await engine.getPage('people/pg-fake');
    const real = await engine.getPage('people/pg-real');
    expect(isUnverifiedExtraction(fake!.frontmatter)).toBe(true);
    expect(isUnverifiedExtraction(real!.frontmatter)).toBe(false);
    const marks = await engine.getUnverifiedExtractionPageIds([fake!.id, real!.id]);
    expect(marks.get(fake!.id)).toEqual({ unverified: true, status: 'unverified' });
    expect(marks.has(real!.id)).toBe(false);
  });

  test('SQL source-boost guard: unverified stub loses the people/ 1.2x in searchKeyword', async () => {
    await engine.upsertChunks('people/pg-fake', [{ chunk_index: 0, chunk_text: 'flurbo synergy report alpha', chunk_source: 'compiled_truth', token_count: 4 }]);
    await engine.upsertChunks('people/pg-real', [{ chunk_index: 0, chunk_text: 'flurbo synergy report bravo', chunk_source: 'compiled_truth', token_count: 4 }]);
    const rows = await engine.searchKeyword('flurbo', { limit: 10, source_boosts: { 'people/': 1.2 } });
    const fake = rows.find((r) => r.slug === 'people/pg-fake')!;
    const real = rows.find((r) => r.slug === 'people/pg-real')!;
    expect(fake).toBeDefined();
    expect(real).toBeDefined();
    // Same base ts_rank; only the verified page carries the 1.2 factor.
    expect(real.score / fake.score).toBeCloseTo(1.2, 5);
  });

  test('vector arm: unverified stub gets source factor 1.0 in searchVector re-rank', async () => {
    // The 1.2x people/ factor multiplies raw_score inside the scored CTE,
    // pre-LIMIT — the guard column projected in hnsw_candidates must zero it
    // out for unverified stubs. Identical basis embeddings → identical
    // cosine → the score ratio IS the factor. (1536-dim basis vectors match
    // the shared e2e schema, same as test/e2e/engine-parity.test.ts.)
    const basis = new Float32Array(1536);
    basis[7] = 1.0;
    await engine.upsertChunks('people/pg-fake', [{ chunk_index: 1, chunk_text: 'vec alpha', chunk_source: 'compiled_truth', embedding: basis, token_count: 2 }]);
    await engine.upsertChunks('people/pg-real', [{ chunk_index: 1, chunk_text: 'vec bravo', chunk_source: 'compiled_truth', embedding: basis, token_count: 2 }]);
    const rows = await engine.searchVector(basis, { limit: 10, source_boosts: { 'people/': 1.2 } });
    const fake = rows.find((r) => r.slug === 'people/pg-fake')!;
    const real = rows.find((r) => r.slug === 'people/pg-real')!;
    expect(fake).toBeDefined();
    expect(real).toBeDefined();
    expect(real.score / fake.score).toBeCloseTo(1.2, 5);
  });

  test('extraction_pending + extraction_review promote/reject run on Postgres', async () => {
    const pending = (await operationsByName['extraction_pending']!.handler(ctx(), {})) as {
      pending: Array<{ slug: string }>;
    };
    expect(pending.pending.map((r) => r.slug)).toContain('people/pg-fake');

    const out = (await operationsByName['extraction_review']!.handler(ctx({ remote: false }), {
      action: 'promote', slugs: ['people/pg-fake'],
    })) as { results: Array<{ slug: string; status: string }> };
    expect(out.results[0].status).toBe('promoted');
    const promoted = await engine.getPage('people/pg-fake');
    expect(promoted!.frontmatter[EXTRACTION_STATUS_KEY]).toBe(STATUS_VERIFIED);

    await enrichEntity(engine, { entityName: 'Pg Reject', entityType: 'person', context: 'c', sourceSlug: 's' });
    const rej = (await operationsByName['extraction_review']!.handler(ctx({ remote: false }), {
      action: 'reject', slugs: ['people/pg-reject'],
    })) as { results: Array<{ slug: string; status: string }> };
    expect(rej.results[0].status).toBe('rejected');
    expect(await engine.getPage('people/pg-reject')).toBeNull();
  });
  test('review lists (#2942/#2947): unattributed world-only for remote, possible_duplicates flags a near name', async () => {
    await engine.executeRaw(`INSERT INTO facts (fact, source, source_id, visibility) VALUES ('pg world claim', 'fixture', 'default', 'world'), ('pg private claim', 'fixture', 'default', 'private')`);
    await engine.putPage('companies/pg-acme', { title: 'PGACME', type: 'company', compiled_truth: '# PGACME', timeline: '', frontmatter: {} });
    await engine.putPage('companies/pg-acmx', { title: 'PGACMX', type: 'company', compiled_truth: '# PGACMX', timeline: '', frontmatter: {} });
    await seal();
    const out = await operationsByName['extraction_pending']!.handler(ctx(), { include: ['unattributed', 'possible_duplicates'] }) as Record<string, any>;
    const facts = out.unattributed.rows.map((r: any) => unquoteFactText(r.fact));
    expect(facts).toContain('pg world claim');
    expect(facts).not.toContain('pg private claim');
    const flagged = out.possible_duplicates.rows.flatMap((r: any) => [r.slug, ...r.near.map((n: any) => n.slug)]);
    expect(flagged).toContain('companies/pg-acme');
    expect(flagged).toContain('companies/pg-acmx');
  });
  // Each way a read surface hides a page (buildVisibilityClause); the hidden pages must never be flagged or named.
  describe('possible_duplicates leaves out hidden pages', () => {
    const hidden: Array<[string, string]> = [
      ['companies/pg-zorq', 'marked needs_rederive'],
      ['companies/pg-zorz', 'soft-deleted'],
      ['companies/pg-zorv', 'quarantined'],
      ['companies/pg-zorw', 'whose served text is hidden (projection not current)'],
    ];
    // Near names, one page hidden each way, and two pages in a source that is archived after a live check.
    beforeAll(async () => {
      for (const slug of ['companies/pg-zork', 'companies/pg-zorx', ...hidden.map(([s]) => s)]) {
        const title = slug.slice('companies/'.length).toUpperCase().replace('-', '');
        await engine.putPage(slug, { title, type: 'company', compiled_truth: `# ${title}`, timeline: '', frontmatter: {} });
      }
      await engine.executeRaw(`INSERT INTO sources (id, name) VALUES ('pg-arch', 'pg-arch') ON CONFLICT (id) DO NOTHING`);
      for (const slug of ['companies/pg-arka', 'companies/pg-arkx']) {
        await engine.putPage(slug, { title: slug.slice(10).toUpperCase(), type: 'company', compiled_truth: `# ${slug}`, timeline: '', frontmatter: {} }, { sourceId: 'pg-arch' });
      }
      await seal();
      const [marked] = await engine.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = 'companies/pg-zorq'`);
      await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'test')`, [String(marked!.id)]);
      await engine.executeRaw(`UPDATE pages SET deleted_at = now() WHERE slug = 'companies/pg-zorz'`);
      // The frontmatter write clears the text projection, so reseal it: only the quarantine gate may hide this page.
      await engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || '{"quarantine":{"reason":"junk_pattern","detail":"test"}}'::jsonb WHERE slug = 'companies/pg-zorv'`);
      await seal();
      const [q] = await engine.executeRaw<{ current: boolean }>(`SELECT text_projection_revision = knowledge_revision AS current FROM pages WHERE slug = 'companies/pg-zorv'`);
      expect(q!.current).toBe(true);
      await engine.executeRaw(`UPDATE pages SET text_projection_revision = NULL WHERE slug = 'companies/pg-zorw'`);
      const live = await operationsByName['extraction_pending']!.handler(ctx({ sourceId: 'pg-arch' }), { include: ['possible_duplicates'] }) as Record<string, any>;
      expect(live.possible_duplicates.rows.map((r: any) => r.slug)).toContain('companies/pg-arkx');
      await engine.executeRaw(`UPDATE sources SET archived = true, archived_at = now() WHERE id = 'pg-arch'`);
    });
    for (const remote of [true, false]) {
      const who = remote ? 'a remote caller' : 'the local owner';
      const flaggedFor = async () => {
        const out = await operationsByName['extraction_pending']!.handler(ctx({ remote }), { include: ['possible_duplicates'] }) as Record<string, any>;
        const flagged: string[] = out.possible_duplicates.rows.flatMap((r: any) => [r.slug, ...r.near.map((n: any) => n.slug)]);
        expect(flagged).toContain('companies/pg-zorx');
        return flagged;
      };
      for (const [slug, kind] of hidden) {
        test(`possible_duplicates leaves out a page ${kind} for ${who}`, async () => {
          expect(await flaggedFor()).not.toContain(slug);
        });
      }
      test(`possible_duplicates leaves out pages in an archived source for ${who}`, async () => {
        const [arch] = await engine.executeRaw<{ archived: boolean; n: number }>(
          `SELECT s.archived, (SELECT count(*)::int FROM pages p WHERE p.source_id = s.id AND p.deleted_at IS NULL) AS n FROM sources s WHERE s.id = 'pg-arch'`);
        expect(arch).toEqual({ archived: true, n: 2 });
        const out = await operationsByName['extraction_pending']!.handler(ctx({ remote, sourceId: 'pg-arch' }), { include: ['possible_duplicates'] }) as Record<string, any>;
        expect(JSON.stringify(out.possible_duplicates)).not.toContain('companies/pg-ark');
      });
    }
  });

  describe('possible_duplicates leaves out pages below the read floor', () => {
    beforeAll(async () => {
      for (const slug of ['companies/pg-trsk', 'companies/pg-trsx', 'companies/pg-trsu']) {
        const title = slug.slice('companies/'.length).toUpperCase().replace('-', '');
        await engine.putPage(slug, { title, type: 'company', compiled_truth: `# ${title}`, timeline: '', frontmatter: {} });
      }
      await engine.executeRaw(`UPDATE pages SET trust_tier = 'external_untrusted' WHERE slug = 'companies/pg-trsu'`);
      await seal();
    });
    const flagged = async (c: OperationContext) => {
      const out = await operationsByName['extraction_pending']!.handler(c, { include: ['possible_duplicates'] }) as Record<string, any>;
      const slugs: string[] = out.possible_duplicates.rows.flatMap((r: any) => [r.slug, ...r.near.map((n: any) => n.slug)]);
      expect(slugs).toContain('companies/pg-trsx');
      return slugs;
    };
    test('a remote caller with no floor still sees the untrusted page', async () => {
      expect(await flagged(ctx())).toContain('companies/pg-trsu');
    });
    test('a remote caller whose token sets a read floor never sees the untrusted page', async () => {
      expect(await flagged(ctx({ auth: { minTrust: 'unknown' } as OperationContext['auth'] }))).not.toContain('companies/pg-trsu');
    });
    test('the brain-wide filter read policy hides the untrusted page for the local owner', async () => {
      await engine.setConfig('trust.read_policy', 'filter');
      try {
        expect(await flagged(ctx({ remote: false }))).not.toContain('companies/pg-trsu');
      } finally {
        await engine.setConfig('trust.read_policy', 'label');
      }
    });
  });
});
