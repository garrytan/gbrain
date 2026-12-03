/**
 * Issue #10924: cross-source derived page hidden by `gbrain delete --purge`
 * (`needs_rederive` mark with `deleted_at IS NULL`) must stay hidden across
 * every page, chunk, search, graph, projection, HTTP MCP, and grade_takes read
 * surface — and survive deletion of the purged input's source.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: when a page in federated source `fixture-a` is purged and a
 *    derived page in `default` is marked `needs_rederive` (leaving
 *    `deleted_at IS NULL` cross-source), `get_page`, `search` (keyword, vector,
 *    hybrid, exact scan), `query`, `list_pages`, `find_pages`, `get_stats`,
 *    `get_chunks`, `getChunkWindows`, `get_links`, `get_backlinks`,
 *    `traverse_graph`, `get_versions`, `recall`, `takes_list`, `get_timeline`,
 *    `serve --http` with a `default`-scoped read token, and `grade_takes`
 *    (both evidence retrieval and candidate take selection) all exclude the
 *    marked page and its unmarked children; deleting `fixture-a` does not
 *    cascade-remove `default`'s suppression mark; and `explainTrust` still
 *    reports `needs_rederive: true` without exposing the body.
 *  - Regression: `buildVisibilityClause`, `pageReadFilter`, `exact-scan`,
 *    `page-lookup`, `listPages`, `chunks`, `links`, `grade_takes`, and
 *    projection readers omitted `rederiveHiddenSql('pages', ...)`, and
 *    `hideDerivedRows` filed cross-source marks under the purged source's
 *    `source_id` (`ON DELETE CASCADE`).
 *  - Why existing coverage misses it: `test/purge-read-surfaces.test.ts` only
 *    purges same-source derived pages (which also set `deleted_at`) and does
 *    not cover cross-source `markedOnly` pages across search, HTTP MCP,
 *    `grade_takes`, or source deletion.
 *  - Seam: `grade_takes` uses an injectable stub judge function so no external
 *    model call is made; every DB, search, and HTTP MCP path runs real code
 *    on PGLite always and Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { OperationContext } from '../src/core/ops/contract.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { registerLocalWriter } from '../src/core/persistence/identity.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { recordDerivationInputs } from '../src/core/facts/derivation-inputs.ts';
import { operations } from '../src/core/operations.ts';
import { runExactScan } from '../src/core/search/exact-scan.ts';
import { defaultEvidenceRetriever, runPhaseGradeTakes } from '../src/core/cycle/grade-takes.ts';
import { explainTrust } from '../src/core/eligibility/explain.ts';
import { mintLegacyToken } from '../src/core/token-mint.ts';
import { callTool, startServeHttp } from './helpers/live-mcp-servers.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { withEnv } from './helpers/with-env.ts';

const SECRET_PHRASE = 'cedar drawers stay unlatched on market days';
const SECRET_TOKEN = 'CEDAR_SYNTHETIC_TOKEN_9412';
const ANCHOR_SLUG = 'wiki/market-policy-example';
const INPUT_SLUG = 'wiki/cedar-evidence-example';
const DERIVED_SLUG = 'synthesis/cedar-policy-example';
const SURVIVOR_SLUG = 'wiki/cedar-public-schedule-example';

const home = mkdtempSync(join(tmpdir(), 'gbrain-rederive-10924-'));
const engines: BrainEngine[] = [];
const cleanups: Array<() => Promise<void>> = [];

function opCtx(engine: BrainEngine, remote = false, sourceId = 'default'): OperationContext {
  return {
    engine,
    config: { engine: engine.kind } as OperationContext['config'],
    sourceId,
    remote,
    dryRun: false,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  };
}

async function callOp(engine: BrainEngine, name: string, params: Record<string, unknown>, remote = false, sourceId = 'default') {
  const op = operations.find(o => o.name === name);
  if (!op) throw new Error(`missing op ${name}`);
  return op.handler(opCtx(engine, remote, sourceId), params);
}

function unitVec(dim: number, index: number): Float32Array {
  const v = new Float32Array(dim);
  v[index] = 1;
  return v;
}

const carriesSecret = (value: unknown): boolean => {
  const s = typeof value === 'string' ? value : JSON.stringify(value ?? null);
  return s.includes(SECRET_TOKEN) || s.includes(DERIVED_SLUG);
};

beforeAll(async () => withEnv({ GBRAIN_HOME: home }, async () => {
  const pglite = new PGLiteEngine();
  await pglite.connect({});
  await pglite.initSchema();
  await registerLocalWriter(pglite, 'cli');
  engines.push(pglite);
  cleanups.push(() => pglite.disconnect());
  const url = process.env.DATABASE_URL;
  if (url) {
    const pg = await isolatedPersistencePostgres(url);
    await registerLocalWriter(pg.engine, 'cli');
    engines.push(pg.engine);
    cleanups.push(pg.close);
  }
}), 180_000);

afterAll(async () => {
  for (const close of cleanups) await close().catch(() => {});
  rmSync(home, { recursive: true, force: true });
});

describe('#10924: cross-source purge needs_rederive hiding across all read surfaces', () => {
  test('hides cross-source derived page and its children across search, query, list, find, chunks, links, HTTP MCP, grade_takes, and survives source deletion', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const engine of engines) {
      // 1. Add federated source fixture-a.
      await callOp(engine, 'sources_add', { id: 'fixture-a', federated: true });

      // 2. Seed input page in fixture-a, anchor page + survivor page + derived synthesis page in default.
      const dim = 1536;
      const queryVec = unitVec(dim, 7);

      await importFromContent(
        engine,
        INPUT_SLUG,
        `---\ntitle: Cedar Evidence\ntype: note\n---\n\n${SECRET_PHRASE}. ${SECRET_TOKEN}.\n`,
        { noEmbed: true, sourceId: 'fixture-a' },
      );
      await importFromContent(
        engine,
        ANCHOR_SLUG,
        `---\ntitle: Market Policy\ntype: note\n---\n\nMarket policy anchor for cedar drawer guidelines.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      await importFromContent(
        engine,
        SURVIVOR_SLUG,
        `---\ntitle: Cedar Public Schedule\ntype: note\n---\n\nCedar public market schedule for open trading days.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      await importFromContent(
        engine,
        DERIVED_SLUG,
        `---\ntitle: Cedar Policy Synthesis\ntype: concept\n---\n\nSynthesis: ${SECRET_PHRASE}. ${SECRET_TOKEN}. See [[${ANCHOR_SLUG}]].\n`,
        { noEmbed: true, sourceId: 'default' },
      );

      // Attach deterministic vectors to survivor and derived chunks so vector + hybrid search exercise both.
      for (const slug of [SURVIVOR_SLUG, DERIVED_SLUG]) {
        const existing = await engine.getChunks(slug, { sourceId: 'default', includeUnsealed: true });
        expect(existing.length).toBeGreaterThan(0);
        await engine.upsertChunks(
          slug,
          existing.map(c => ({
            chunk_index: c.chunk_index,
            chunk_text: c.chunk_text,
            chunk_source: c.chunk_source,
            token_count: c.token_count ?? 16,
            embedding: unitVec(dim, 7),
          })),
          { sourceId: 'default' },
        );
      }

      // Record derivation edge from fixture-a input page -> default derived page,
      // plus unmarked child projections (fact, take, timeline_entry) and a link on the derived page.
      const [inputRow] = await engine.executeRaw<{ id: number; revision: string }>(
        `SELECT id, knowledge_revision::text AS revision FROM pages WHERE source_id = 'fixture-a' AND slug = $1`,
        [INPUT_SLUG],
      );
      const [derivedRow] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM pages WHERE source_id = 'default' AND slug = $1`,
        [DERIVED_SLUG],
      );
      const [anchorRow] = await engine.executeRaw<{ id: number }>(
        `SELECT id FROM pages WHERE source_id = 'default' AND slug = $1`,
        [ANCHOR_SLUG],
      );
      expect(inputRow).toBeDefined();
      expect(derivedRow).toBeDefined();
      expect(anchorRow).toBeDefined();

      await engine.transaction(tx => withCoordinatedWrite(tx, ['default'], async () => {
        await recordDerivationInputs(
          tx,
          { table: 'pages', id: derivedRow!.id, sourceId: 'default' },
          [{ table: 'pages', id: inputRow!.id }],
        );
        await tx.executeRaw(
          `INSERT INTO facts(source_id, fact, entity_slug, source_markdown_slug, visibility, source)
           VALUES ('default', $1, $2, $2, 'world', 'extract')`,
          [`Child fact: ${SECRET_TOKEN}`, DERIVED_SLUG],
        );
        await tx.executeRaw(
          `INSERT INTO timeline_entries(page_id, date, summary, detail, source)
           VALUES ($1, '2025-01-15', $2, $3, 'extract')`,
          [derivedRow!.id, `Child timeline ${SECRET_TOKEN}`, SECRET_PHRASE],
        );
      }, TEST_WRITE_ATTRIBUTION));

      await engine.addLink(DERIVED_SLUG, ANCHOR_SLUG, 'synthesis link', 'references', 'manual', undefined, undefined, {
        fromSourceId: 'default',
        toSourceId: 'default',
      });
      await callOp(engine, 'takes_add', {
        slug: ANCHOR_SLUG,
        claim: 'Cedar drawers ought to remain open on market days',
        kind: 'take',
        holder: 'world',
        weight: 0.6,
        since: '2023-04',
        source: 'fixture',
      });
      // Add an active take directly on the derived page (old enough to grade!).
      await callOp(engine, 'takes_add', {
        slug: DERIVED_SLUG,
        claim: `Derived take claim ${SECRET_TOKEN}`,
        kind: 'take',
        holder: 'world',
        weight: 0.7,
        since: '2023-04',
        source: 'fixture',
      });

      // 3. Purge the input page in fixture-a.
      const purgeRes = await callOp(engine, 'delete_page', {
        slug: INPUT_SLUG,
        source_id: 'fixture-a',
        purge: true,
        expected_revision: inputRow!.revision,
        request_id: randomUUID(),
      }) as { state: string; purge?: { derived?: { markedOnly?: Record<string, number> } } };
      expect(purgeRes.state).toBe('committed');
      expect(purgeRes.purge?.derived?.markedOnly?.pages).toBe(1);

      // Confirm derived page in default stays deleted_at IS NULL and is marked needs_rederive under its OWN source ('default').
      const [afterPage] = await engine.executeRaw<{ deleted_at: string | null }>(
        `SELECT deleted_at FROM pages WHERE id = $1`,
        [derivedRow!.id],
      );
      expect(afterPage!.deleted_at).toBeNull();
      const [markRow] = await engine.executeRaw<{ source_id: string | null }>(
        `SELECT source_id FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`,
        [String(derivedRow!.id)],
      );
      expect(markRow).toBeDefined();
      expect(markRow!.source_id).toBe('default');

      // 4. Verify get_page hides it (local, remote, and include_deleted).
      await expect(callOp(engine, 'get_page', { slug: DERIVED_SLUG })).rejects.toThrow();
      await expect(callOp(engine, 'get_page', { slug: DERIVED_SLUG, include_deleted: true })).rejects.toThrow();
      await expect(callOp(engine, 'get_page', { slug: DERIVED_SLUG }, true)).rejects.toThrow();

      // 5. Verify keyword, vector, hybrid, title, exact-scan, and query searches ALL exclude the marked page.
      const kwHits = await engine.searchKeyword(SECRET_TOKEN, { limit: 20 });
      expect(carriesSecret(kwHits)).toBe(false);
      const kwChunkHits = await engine.searchKeywordChunks(SECRET_TOKEN, { limit: 20 });
      expect(carriesSecret(kwChunkHits)).toBe(false);
      const titleHits = await engine.searchTitles('Cedar Policy Synthesis', { limit: 20 });
      expect(carriesSecret(titleHits)).toBe(false);
      const vecHits = await engine.searchVector(queryVec, { limit: 20 });
      expect(carriesSecret(vecHits)).toBe(false);
      expect(vecHits.some(h => h.slug === SURVIVOR_SLUG)).toBe(true);

      const searchOpRes = await callOp(engine, 'search', { query: 'cedar drawers market days', limit: 20 });
      expect(carriesSecret(searchOpRes)).toBe(false);
      const searchSecretRes = await callOp(engine, 'search', { query: SECRET_TOKEN, limit: 20 });
      expect(carriesSecret(searchSecretRes)).toBe(false);
      const queryOpRes = await callOp(engine, 'query', { query: 'cedar drawers market days', limit: 20 });
      expect(carriesSecret(queryOpRes)).toBe(false);
      const exactRes = await runExactScan(engine, {
        phrase: SECRET_TOKEN,
        excludeSlugPrefixes: [],
        excludePrivate: false,
        remote: false,
        limit: 20,
        deadlineMs: Date.now() + 10_000,
      });
      expect(exactRes.complete).toBe(true);
      expect(exactRes.matches).toEqual([]);
      const exactSurvivor = await runExactScan(engine, {
        phrase: 'Cedar public market schedule',
        excludeSlugPrefixes: [],
        excludePrivate: false,
        remote: false,
        limit: 20,
        deadlineMs: Date.now() + 10_000,
      });
      expect(exactSurvivor.complete).toBe(true);
      expect(exactSurvivor.matches.map(m => m.slug)).toEqual([SURVIVOR_SLUG]);

      // 6. Verify list_pages, find_pages, countPagesBy, resolveSlugs, get_chunks, getChunkWindows, links/backlinks/graph, versions.
      const listed = await callOp(engine, 'list_pages', { source_id: 'default', limit: 50 });
      expect(carriesSecret(listed)).toBe(false);
      const listedDeleted = await callOp(engine, 'list_pages', { source_id: 'default', include_deleted: true, limit: 50 });
      expect(carriesSecret(listedDeleted)).toBe(false);
      const found = await callOp(engine, 'find_pages', { pattern: 'Cedar*', source_id: 'default', limit: 50 });
      expect(carriesSecret(found)).toBe(false);
      const statsBy = await engine.countPagesBy({ sourceId: 'default' });
      expect(statsBy.total.pages).toBe(2); // anchor + survivor only
      const resolved = await engine.resolveSlugs(DERIVED_SLUG, { sourceId: 'default' });
      expect(resolved).toEqual([]);
      const chunkPage = await callOp(engine, 'get_chunks', { slug: DERIVED_SLUG });
      expect(carriesSecret(chunkPage)).toBe(false);
      const chunkWin = await engine.getChunkWindows(
        [{ page_id: derivedRow!.id, from_index: 0, to_index: 2, priority: 0 }],
        { sourceId: 'default', chunkSources: ['compiled_truth', 'timeline'], maxRows: 10 },
      );
      expect(carriesSecret(chunkWin)).toBe(false);
      const backlinks = await engine.getBacklinks(ANCHOR_SLUG, { sourceId: 'default' });
      expect(carriesSecret(backlinks)).toBe(false);
      const links = await engine.getLinks(DERIVED_SLUG, { sourceId: 'default' });
      expect(carriesSecret(links)).toBe(false);
      const graph = await engine.traverseGraph(ANCHOR_SLUG, 2, { sourceId: 'default' });
      expect(carriesSecret(graph)).toBe(false);
      const versions = await engine.getVersions(DERIVED_SLUG, { sourceId: 'default', includeBody: true });
      expect(versions).toEqual([]);

      // 7. Verify unmarked children (facts, takes, timeline) attached to the marked page stay hidden.
      const recalled = await callOp(engine, 'recall', { entity: DERIVED_SLUG, include_expired: true });
      expect(carriesSecret(recalled)).toBe(false);
      const takesOnDerived = await callOp(engine, 'takes_list', { page_slug: DERIVED_SLUG, active: true });
      expect(carriesSecret(takesOnDerived)).toBe(false);
      const allTakes = await engine.listTakes({ active: true, limit: 50 });
      expect(carriesSecret(allTakes)).toBe(false);
      const timeline = await engine.getTimeline(DERIVED_SLUG, { sourceId: 'default' });
      expect(timeline).toEqual([]);

      // 8. Verify grade_takes: neither evidence retrieval nor take selection leaks the marked page or its take.
      const anchorTakes = await engine.listTakes({ page_slug: ANCHOR_SLUG, active: true });
      expect(anchorTakes.length).toBe(1);
      const evidenceBlock = await defaultEvidenceRetriever(engine, anchorTakes[0]!, {});
      expect(carriesSecret(evidenceBlock)).toBe(false);

      const seenPrompts: Array<{ claim: string; evidence: string }> = [];
      await runPhaseGradeTakes(opCtx(engine), {
        minAgeMonths: 6,
        judge: async (input) => {
          seenPrompts.push({ claim: input.take.claim, evidence: input.evidence });
          return { verdict: 'unresolvable', confidence: 0.1, reasoning: 'stub' };
        },
      });
      expect(seenPrompts.length).toBe(1);
      expect(seenPrompts[0]!.claim).toContain('Cedar drawers ought to remain open');
      expect(carriesSecret(seenPrompts)).toBe(false);

      // 9. Verify serve --http with a read token scoped to 'default' hides the marked page on both get_page and search/list/find/get_chunks.
      const serve = await startServeHttp(engine, { surface: 'full' });
      try {
        const { token } = await mintLegacyToken(engine, {
          name: 'rederive-10924-read',
          scopes: ['read'],
          sourceGrant: ['default'],
          takesHolders: ['world'],
        });
        const httpGet = await callTool(serve.base, token, 'get_page', { slug: DERIVED_SLUG });
        expect(httpGet.isError).toBe(true);
        const httpSearch = await callTool(serve.base, token, 'search', { query: 'cedar drawers market days', limit: 20 });
        expect(carriesSecret(httpSearch)).toBe(false);
        const httpQuery = await callTool(serve.base, token, 'query', { query: 'cedar drawers market days', limit: 20 });
        expect(carriesSecret(httpQuery)).toBe(false);
        const httpList = await callTool(serve.base, token, 'list_pages', { source_id: 'default', limit: 50 });
        expect(carriesSecret(httpList)).toBe(false);
        const httpFind = await callTool(serve.base, token, 'find_pages', { pattern: 'Cedar*', source_id: 'default', limit: 50 });
        expect(carriesSecret(httpFind)).toBe(false);
        const httpChunks = await callTool(serve.base, token, 'get_chunks', { slug: DERIVED_SLUG });
        expect(carriesSecret(httpChunks)).toBe(false);
      } finally {
        await serve.close();
      }

      // 10. Verify intentional inspection exception: explainTrust still sees the marked page and reports needs_rederive without body text.
      const explained = await explainTrust(engine, `p:default/${DERIVED_SLUG}`);
      expect(explained.found).toBe(true);
      expect(explained.needs_rederive).toBe(true);
      expect(JSON.stringify(explained)).not.toContain(SECRET_TOKEN);

      // 11. Verify marker lifetime durability: deleting purged source fixture-a must NOT cascade-remove default's needs_rederive mark!
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        await tx.executeRaw(`DELETE FROM sources WHERE id = 'fixture-a'`);
      });
      const [survivingMark] = await engine.executeRaw<{ source_id: string | null }>(
        `SELECT source_id FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1`,
        [String(derivedRow!.id)],
      );
      expect(survivingMark).toBeDefined();
      expect(survivingMark!.source_id).toBe('default');
      await expect(callOp(engine, 'get_page', { slug: DERIVED_SLUG })).rejects.toThrow();
      const searchAfterSourceDelete = await callOp(engine, 'search', { query: 'cedar drawers market days', limit: 20 });
      expect(carriesSecret(searchAfterSourceDelete)).toBe(false);
    }
  }), 300_000);
});
