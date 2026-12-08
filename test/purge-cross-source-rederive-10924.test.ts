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
 *    reports `needs_rederive: true` without exposing the body. Round 2:
 *    `get_raw_data` returns [] for the marked page while a copy read
 *    (`includeDeleted`) still carries its rows; a directly marked take adds
 *    nothing to `getSalienceScores` or `getRecentSalience`; an exact-slug
 *    lookup finds an older live sibling in another source past newer prefix
 *    neighbours; a failed column probe stops the facts copy; an engine
 *    migration keeps a link's origin page and an event timeline row's event
 *    page (so marks on them hide the copies) and leaves out rows whose origin
 *    or event page is soft-deleted; and a mark filed under another source by
 *    an older release is re-homed to the row's own source by migration v348,
 *    by `deleteSourceRow`, and by the engine migration.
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
import { propagateTierLowering } from '../src/core/trust/propagation.ts';
import { exactPersonMatches } from '../src/core/apple-contacts/identity-match.ts';
import {
  COPIED_TIMELINE_COUNT_SQL, copyMigrationEventTimeline, copyMigrationFacts, copyMigrationNeedsRederive, copyMigrationSimpleTable,
  copyMigrationSources, copyPageLinksToTarget, copyPageToTarget,
} from '../src/commands/migrate-engine.ts';
import { deleteSourceRow } from '../src/core/source-delete.ts';
import { readMigrationRederiveState, readMigrationRows } from '../src/core/engine-sql/engine-migration.ts';
import { v348 } from '../src/core/schema-migrations/v348-backfill-needs-rederive-source-id.ts';
import { structuralExactLookup } from '../src/core/search/exact-lookup.ts';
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
let migSrc!: PGLiteEngine;
let migDst!: PGLiteEngine;
let originSrc!: PGLiteEngine;
let originDst!: PGLiteEngine;
let writePathEngine!: PGLiteEngine;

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
  migSrc = new PGLiteEngine();
  migDst = new PGLiteEngine();
  originSrc = new PGLiteEngine();
  originDst = new PGLiteEngine();
  writePathEngine = new PGLiteEngine();
  for (const e of [migSrc, migDst, originSrc, originDst, writePathEngine]) {
    await e.connect({});
    await e.initSchema();
    cleanups.push(() => e.disconnect());
  }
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

      await engine.putRawData(DERIVED_SLUG, 'provider-example', { payload: SECRET_TOKEN }, { sourceId: 'default' });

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
      expect(await callOp(engine, 'get_raw_data', { slug: DERIVED_SLUG })).toEqual([]);
      expect(await engine.getRawData(DERIVED_SLUG, undefined, { sourceId: 'default' })).toEqual([]);
      expect(await engine.getRawData(DERIVED_SLUG, 'provider-example')).toEqual([]);
      const rawForCopy = await engine.getRawData(DERIVED_SLUG, undefined, { sourceId: 'default', includeDeleted: true });
      expect(rawForCopy.map(r => r.source)).toEqual(['provider-example']);
      expect(JSON.stringify(rawForCopy)).toContain(SECRET_TOKEN);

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
        const httpRaw = await callTool(serve.base, token, 'get_raw_data', { slug: DERIVED_SLUG });
        expect(carriesSecret(httpRaw)).toBe(false);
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

  test('propagateTierLowering cross-source defer stores derived source_id and clears query_cache', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const engine of engines) {
      await callOp(engine, 'sources_add', { id: 'fixture-tier', federated: true });
      await importFromContent(
        engine,
        'wiki/cedar-source-note-example',
        `---\ntitle: Cedar Source Note\ntype: concept\n---\n\nCedar source note.\n`,
        { noEmbed: true, sourceId: 'fixture-tier' },
      );
      await importFromContent(
        engine,
        'synthesis/cedar-tier-derived-example',
        `---\ntitle: Cedar Tier Derived\ntype: concept\n---\n\nCedar derived synthesis.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      const [inputRow] = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM pages WHERE source_id = 'fixture-tier' AND slug = 'wiki/cedar-source-note-example'",
      );
      const [seededDerived] = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'synthesis/cedar-tier-derived-example'",
      );
      expect(inputRow).toBeDefined();
      expect(seededDerived).toBeDefined();

      await engine.transaction(tx => withCoordinatedWrite(tx, ['default', 'fixture-tier'], async () => {
        await recordDerivationInputs(
          tx,
          { table: 'pages', id: seededDerived!.id, sourceId: 'default' },
          [{ table: 'pages', id: inputRow!.id }],
        );
      }, TEST_WRITE_ATTRIBUTION));

      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        await tx.executeRaw('UPDATE persistence_brain SET enabled = true WHERE singleton = 1');
      });

      const [derivedRow] = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'synthesis/cedar-tier-derived-example'",
      );
      expect(derivedRow).toBeDefined();

      await engine.executeRaw(
        "INSERT INTO query_cache (id, query_text, source_id, results) VALUES ('cedar-tier-cache-key', 'cedar derived', 'default', '[]'::jsonb) ON CONFLICT (id) DO NOTHING",
      );

      await engine.transaction(tx => withCoordinatedWrite(tx, ['fixture-tier'], async () => {
        await tx.executeRaw("UPDATE pages SET trust_tier = 'external_untrusted' WHERE id = $1", [inputRow!.id]);
        await propagateTierLowering(tx, [{ table: 'pages', id: inputRow!.id }]);
      }, TEST_WRITE_ATTRIBUTION));

      const [mark] = await engine.executeRaw<{ source_id: string | null; reason: string }>(
        "SELECT source_id, reason FROM needs_rederive WHERE derived_table = 'pages' AND derived_id = $1",
        [String(derivedRow!.id)],
      );
      expect(mark).toEqual({ source_id: 'default', reason: 'input_lowered' });

      const cached = await engine.executeRaw<{ id: string }>(
        "SELECT id FROM query_cache WHERE id = 'cedar-tier-cache-key'",
      );
      expect(cached).toHaveLength(0);

      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        await tx.executeRaw('UPDATE persistence_brain SET enabled = false WHERE singleton = 1');
        await tx.executeRaw("DELETE FROM sources WHERE id = 'fixture-tier'");
      });
      await expect(callOp(engine, 'get_page', { slug: 'synthesis/cedar-tier-derived-example' })).rejects.toThrow();
    }
  }), 120_000);

  test('engine migration preserves links, timeline, and needs_rederive hiding on marked pages', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const src = migSrc;
    const dst = migDst;
    {
      await importFromContent(
        src,
        'wiki/mig-anchor-example',
        `---\ntitle: Migration Anchor\ntype: concept\n---\n\nAnchor note.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      await importFromContent(
        src,
        'wiki/mig-marked-example',
        `---\ntitle: Migration Marked\ntype: concept\n---\n\nMarked secret ${SECRET_TOKEN}.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      const [markedRow] = await src.executeRaw<{ id: number }>(
        "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'wiki/mig-marked-example'",
      );
      expect(markedRow).toBeDefined();

      await src.addLink('wiki/mig-marked-example', 'wiki/mig-anchor-example', 'cites anchor', 'mention', undefined, undefined, undefined, {
        fromSourceId: 'default',
        toSourceId: 'default',
      });
      await src.addTimelineEntry('wiki/mig-marked-example', {
        date: '2026-04-10',
        source: 'audit',
        summary: 'Marked timeline event',
        detail: 'Detail line',
      }, { sourceId: 'default' });
      // Also seed three timeline twins on the live anchor page sharing (date, summary) across distinct sources:
      // two marked (must NOT collide with SQLSTATE 21000) and one unmarked (must stay visible on target).
      for (const source of ['meeting-a', 'meeting-b', 'meeting-c']) {
        await src.addTimelineEntry('wiki/mig-anchor-example', {
          date: '2026-04-12',
          source,
          summary: 'Shared timeline event',
          detail: `Detail from ${source}`,
        }, { sourceId: 'default' });
      }
      const markedTwins = await src.executeRaw<{ id: number }>(
        "SELECT id FROM timeline_entries WHERE summary = 'Shared timeline event' AND source IN ('meeting-a', 'meeting-b') ORDER BY id",
      );
      expect(markedTwins.length).toBe(2);
      await src.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged'), ('timeline_entries', $2, 'default', 'input_purged'), ('timeline_entries', $3, 'default', 'input_purged')",
        [String(markedRow!.id), String(markedTwins[0]!.id), String(markedTwins[1]!.id)],
      );

      const pages = await src.executeRaw<Record<string, unknown>>(
        'SELECT * FROM pages WHERE deleted_at IS NULL ORDER BY id',
      );
      expect(pages.length).toBe(2);
      for (const p of pages) {
        await copyPageToTarget(src, dst, p as unknown as Parameters<typeof copyPageToTarget>[2]);
      }
      for (const p of pages) {
        await copyPageLinksToTarget(src, dst, { slug: String(p.slug), source_id: String(p.source_id) });
      }
      const copiedMarks = await copyMigrationNeedsRederive(src, dst);
      expect(copiedMarks).toBe(3);

      const [dstLinksCount] = await dst.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links');
      expect(Number(dstLinksCount!.n)).toBe(1);
      const [dstTlCount] = await dst.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM timeline_entries');
      expect(Number(dstTlCount!.n)).toBe(4);

      await expect(callOp(dst, 'get_page', { slug: 'wiki/mig-marked-example' })).rejects.toThrow();
      const dstSearch = await callOp(dst, 'search', { query: 'Migration Marked', limit: 10 });
      expect(JSON.stringify(dstSearch)).not.toContain(SECRET_TOKEN);
      expect(await dst.getLinks('wiki/mig-marked-example', { sourceId: 'default' })).toEqual([]);
      expect(await dst.getTimeline('wiki/mig-marked-example', { sourceId: 'default' })).toEqual([]);
      const anchorTimeline = await dst.getTimeline('wiki/mig-anchor-example', { sourceId: 'default' });
      expect(anchorTimeline.map(t => t.source)).toEqual(['meeting-c']);
      expect(await callOp(dst, 'get_page', { slug: 'wiki/mig-anchor-example' })).toBeDefined();
    }
  }), 120_000);

  test('internal write paths keep seeing marked pages while user-facing reads hide them', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const engine = writePathEngine;
    {
      await importFromContent(
        engine,
        'people/alice-marked-example',
        `---\ntitle: Alice Marked\ntype: person\nemail: alice-marked@example.test\naliases:\n  - people/alice-alias-example\n---\n\nPerson notes with ${SECRET_TOKEN}.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      const [personRow] = await engine.executeRaw<{ id: number }>(
        "SELECT id FROM pages WHERE source_id = 'default' AND slug = 'people/alice-marked-example'",
      );
      expect(personRow).toBeDefined();
      await engine.executeRaw(
        "INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes) VALUES ('default', 'people/alice-alias-example', 'people/alice-marked-example', 'fixture') ON CONFLICT DO NOTHING",
      );
      await engine.executeRaw(
        "INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')",
        [String(personRow!.id)],
      );

      // 1. Apple/Google contacts matcher still finds the marked person page so it won't unlink existing identities,
      // while user-facing whois hides it.
      const contactFound = await exactPersonMatches(engine, 'apple-contacts', ['alice-marked@example.test'], [], 'US');
      expect(contactFound.pages.some(p => p.slug === 'people/alice-marked-example')).toBe(true);
      const userWhois = await callOp(engine, 'whois', { query: 'alice-marked@example.test' }) as { matches?: unknown[] };
      expect(JSON.stringify(userWhois)).not.toContain('people/alice-marked-example');

      // 2. Write-path alias resolver still resolves the alias while user-facing get_page refuses it.
      const resolved = await engine.resolveSlugWithAlias('people/alice-alias-example', 'default');
      expect(resolved).toBe('people/alice-marked-example');
      await expect(callOp(engine, 'get_page', { slug: 'people/alice-marked-example' })).rejects.toThrow();

      // 3. Raw getChunks (used by import-chunk-reuse) still reads chunks while user-facing getChunkPage hides them.
      const rawChunks = await engine.getChunks('people/alice-marked-example', { sourceId: 'default' });
      expect(rawChunks.length).toBeGreaterThan(0);
      const userChunkPage = await engine.getChunkPage('people/alice-marked-example', { sourceId: 'default', fromIndex: 0, limit: 20 });
      expect(userChunkPage.chunks).toEqual([]);

      // 4. Exact-slug search and redirect-stub collapse must NOT leak the marked page or shadow a live sibling in another source.
      await callOp(engine, 'sources_add', { id: 'fixture-sibling', federated: true });
      await importFromContent(
        engine,
        'people/alice-marked-example',
        `---\ntitle: Alice Public Sibling\ntype: person\n---\n\nPublic sibling note in fixture-sibling.\n`,
        { noEmbed: true, sourceId: 'fixture-sibling' },
      );
      await importFromContent(
        engine,
        'people/alice-redirect-stub-example',
        `---\ntitle: Alice Redirect Stub\ntype: person\nredirect_to: people/alice-marked-example\n---\n\nMoved to [[people/alice-marked-example]] for market days.\n`,
        { noEmbed: true, sourceId: 'default' },
      );

      // Exact-slug search scoped to default returns nothing (marked page hidden); unscoped returns only the live sibling.
      const exactScoped = await callOp(engine, 'search', { query: 'people/alice-marked-example', source_id: 'default', limit: 10 });
      expect(JSON.stringify(exactScoped)).not.toContain(SECRET_TOKEN);
      expect(JSON.stringify(exactScoped)).not.toContain('Alice Marked');

      const exactUnscoped = await callOp(engine, 'search', { query: 'people/alice-marked-example', source_id: '__all__', limit: 10 }) as Array<{ slug: string; source_id?: string }>;
      expect(JSON.stringify(exactUnscoped)).not.toContain(SECRET_TOKEN);
      expect(exactUnscoped.some(r => r.slug === 'people/alice-marked-example' && r.source_id === 'fixture-sibling')).toBe(true);

      // Searching for the redirect stub must NOT pull the marked redirect target's secret into search results.
      const redirectSearch = await callOp(engine, 'search', { query: 'Alice Redirect Stub market days', source_id: 'default', limit: 10 });
      expect(JSON.stringify(redirectSearch)).not.toContain(SECRET_TOKEN);

      // Keyless anyWordFill (multi-word query where only some terms match) must not surface the marked page or consume fill slots.
      await importFromContent(
        engine,
        'notes/cedar-fill-survivor-example',
        `---\ntitle: Cedar Fill Survivor\ntype: note\n---\n\nUnrelated market schedule note with orchid token.\n`,
        { noEmbed: true, sourceId: 'default' },
      );
      const fillSearch = await callOp(engine, 'search', { query: 'orchid person notes', source_id: 'default', limit: 5 });
      expect(JSON.stringify(fillSearch)).not.toContain(SECRET_TOKEN);
      expect(JSON.stringify(fillSearch)).toContain('notes/cedar-fill-survivor-example');

      // Attribution on a marked page rejects with page_not_found.
      await expect(callOp(engine, 'get_write_attribution', { slug: 'people/alice-marked-example' })).rejects.toThrow();
    }
  }), 120_000);

  test('a directly marked take on an unmarked page adds nothing to salience', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const { computeEmotionalWeight } = await import('../src/core/cycle/emotional-weight.ts');
    for (const engine of engines) {
      const slug = 'notes/cedar-salience-example';
      await importFromContent(engine, slug, `---\ntitle: Cedar Salience\ntype: note\n---\n\nCedar salience note.\n`, { noEmbed: true, sourceId: 'default' });
      await callOp(engine, 'takes_add', { slug, claim: 'Cedar salience claim', kind: 'take', holder: 'world', weight: 0.8, source: 'fixture' });
      // Pre-compute emotional_weight while the take is live (0.18 from 1 world-held weight-0.8 take), adding 0.9 to score.
      const beforeInputs = (await engine.batchLoadEmotionalInputs([slug])).find(r => r.slug === slug)!;
      expect(beforeInputs.takes.length).toBe(1);
      const initialEw = computeEmotionalWeight({ tags: beforeInputs.tags, takes: beforeInputs.takes });
      expect(initialEw).toBeCloseTo(0.18, 5);
      await engine.setEmotionalWeightBatch([{ slug, source_id: 'default', weight: initialEw }]);

      await engine.transaction(async tx => {
        const recent = async () => (await tx.getRecentSalience({ days: 30, limit: 10, slugPrefix: slug })).find(r => r.slug === slug)!;
        const score = async () => (await tx.getSalienceScores([{ slug, source_id: 'default' }])).get(`default::${slug}`)!;
        const before = await recent();
        expect(before.emotional_weight).toBeCloseTo(0.18, 5);
        expect(before.take_count).toBe(1);
        expect(before.take_avg_weight).toBeCloseTo(0.8, 5);
        expect(await score()).toBeCloseTo(initialEw * 5 + Math.log(2), 5);

        const [take] = await tx.listTakes({ page_slug: slug, active: true });
        await tx.markNeedsRederive('takes', [String(take!.id)], 'default', null, 'input_purged', []);

        const after = await recent();
        expect(after.emotional_weight).toBe(0);
        expect(after.take_count).toBe(0);
        expect(after.take_avg_weight).toBe(0);
        // Must match the exact no-take baseline: zero emotional weight and zero takes.
        expect(await score()).toBe(0);
        expect(before.score - after.score).toBeCloseTo(initialEw * 5 + Math.log(2), 5);

        const afterInputs = (await tx.batchLoadEmotionalInputs([slug])).find(r => r.slug === slug)!;
        expect(afterInputs.takes).toEqual([]);
        expect(computeEmotionalWeight({ tags: afterInputs.tags, takes: afterInputs.takes })).toBe(0);
      });

      // Simulated in-flight recompute race: writing stale weight back after the mark still reads as 0 on every salience surface.
      await engine.setEmotionalWeightBatch([{ slug, source_id: 'default', weight: initialEw }]);
      const racedRecent = (await engine.getRecentSalience({ days: 30, limit: 10, slugPrefix: slug })).find(r => r.slug === slug)!;
      expect(racedRecent.emotional_weight).toBe(0);
      expect((await engine.getSalienceScores([{ slug, source_id: 'default' }])).get(`default::${slug}`)).toBe(0);
      // get_page, getPage, and listPages also mask stale cached emotional_weight / salience_touched_at after a raced write.
      const racedGetPageOp = await callOp(engine, 'get_page', { slug }) as { emotional_weight?: number; salience_touched_at?: unknown };
      expect(racedGetPageOp.emotional_weight).toBe(0);
      expect(racedGetPageOp.salience_touched_at ?? null).toBeNull();
      const racedPage = await engine.getPage(slug, { sourceId: 'default' });
      expect(racedPage?.emotional_weight).toBe(0);
      expect(racedPage?.salience_touched_at ?? null).toBeNull();
      const racedListed = (await engine.listPages({ slugPrefix: slug, sourceId: 'default' })).find(p => p.slug === slug);
      expect(racedListed?.emotional_weight).toBe(0);
      expect(racedListed?.salience_touched_at ?? null).toBeNull();
      const [racedExport] = await engine.readExportPageRows([String(racedPage!.id)]);
      expect(racedExport?.page.emotional_weight).toBe(0);
      expect(racedExport?.page.salience_touched_at ?? null).toBeNull();
      // Pre-upgrade stale emotional_weight on a page with an already-marked take is also scrubbed in storage by v348.
      await engine.executeRaw(v348.sql);
      const [ewAfterV348] = await engine.executeRaw<{ emotional_weight: number }>('SELECT emotional_weight FROM pages WHERE source_id = $1 AND slug = $2', ['default', slug]);
      expect(Number(ewAfterV348!.emotional_weight)).toBe(0);

      // Real production purge writer (hideDerivedRows) also scrubs pages.emotional_weight directly on storage and reads.
      const { hideDerivedRows } = await import('../src/core/facts/derivation-inputs.ts');
      const prodSlug = 'notes/cedar-salience-prod-purge-example';
      await importFromContent(engine, prodSlug, `---\ntitle: Cedar Prod Purge Salience\ntype: note\n---\n\nProd purge salience note.\n`, { noEmbed: true, sourceId: 'default' });
      await callOp(engine, 'takes_add', { slug: prodSlug, claim: 'Cedar prod purge claim', kind: 'take', holder: 'world', weight: 0.8, source: 'fixture' });
      await engine.setEmotionalWeightBatch([{ slug: prodSlug, source_id: 'default', weight: initialEw }]);
      const [prodTake] = await engine.listTakes({ page_slug: prodSlug, active: true });
      await hideDerivedRows(engine, [{ table: 'takes', id: String(prodTake!.id), depth: 1 }], { sourceId: 'default', requestId: null, reason: 'input_purged' });
      const [ewAfterPurge] = await engine.executeRaw<{ emotional_weight: number }>('SELECT emotional_weight FROM pages WHERE source_id = $1 AND slug = $2', ['default', prodSlug]);
      expect(Number(ewAfterPurge!.emotional_weight)).toBe(0);
      expect((await engine.getSalienceScores([{ slug: prodSlug, source_id: 'default' }])).get(`default::${prodSlug}`)).toBe(0);
    }
  }), 120_000);

  test('exact-slug lookup finds an older live sibling in another source past newer prefix neighbours', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const engine = writePathEngine;
    const slug = 'notes/cedar-sibling';
    await callOp(engine, 'sources_add', { id: 'fixture-cedar-b', federated: true });
    await importFromContent(engine, slug, `---\ntitle: Cedar Sibling Marked\ntype: note\n---\n\nMarked sibling ${SECRET_TOKEN}.\n`, { noEmbed: true, sourceId: 'default' });
    await importFromContent(engine, slug, `---\ntitle: Cedar Sibling Public\ntype: note\n---\n\nPublic sibling note.\n`, { noEmbed: true, sourceId: 'fixture-cedar-b' });
    await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '1 day' WHERE source_id = 'fixture-cedar-b' AND slug = $1", [slug]);
    for (let i = 1; i <= 6; i++) {
      await importFromContent(engine, `${slug}-${i}`, `---\ntitle: Cedar Neighbour ${i}\ntype: note\n---\n\nNeighbour note ${i}.\n`, { noEmbed: true, sourceId: 'fixture-cedar-b' });
    }
    const [marked] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [slug]);
    await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'default', 'input_purged')", [String(marked!.id)]);

    const hits = await structuralExactLookup(engine, slug, {});
    expect(hits.map(h => [h.slug, h.source_id])).toEqual([[slug, 'fixture-cedar-b']]);
    expect(JSON.stringify(hits)).not.toContain(SECRET_TOKEN);

    // Exhausting more than 5 marked sources still reaches a live 7th-source exact sibling.
    const sevenSlug = 'notes/cedar-seventh-sibling';
    for (let i = 1; i <= 6; i++) {
      const sid = `fixture-marked-${i}`;
      await callOp(engine, 'sources_add', { id: sid, federated: true });
      await importFromContent(engine, sevenSlug, `---\ntitle: Marked ${i}\ntype: note\n---\n\nMarked ${i} ${SECRET_TOKEN}.\n`, { noEmbed: true, sourceId: sid });
      const [row] = await engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sid, sevenSlug]);
      await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, $2, 'input_purged')", [String(row!.id), sid]);
    }
    await callOp(engine, 'sources_add', { id: 'fixture-z-seventh-live', federated: true });
    await importFromContent(engine, sevenSlug, `---\ntitle: Live Seventh\ntype: note\n---\n\nPublic seventh note.\n`, { noEmbed: true, sourceId: 'fixture-z-seventh-live' });
    const sevenHits = await structuralExactLookup(engine, sevenSlug, {});
    expect(sevenHits.map(h => [h.slug, h.source_id])).toEqual([[sevenSlug, 'fixture-z-seventh-live']]);
    expect(JSON.stringify(sevenHits)).not.toContain(SECRET_TOKEN);

    // Federated grant of 7 sources (first 5 marked, 6th live, 7th outside) finds the 6th and stays inside the grant.
    const grantSources = ['fixture-marked-1', 'fixture-marked-2', 'fixture-marked-3', 'fixture-marked-4', 'fixture-marked-5', 'fixture-z-seventh-live'];
    const fedHits = await structuralExactLookup(engine, sevenSlug, { sourceIds: grantSources });
    expect(fedHits.map(h => [h.slug, h.source_id])).toEqual([[sevenSlug, 'fixture-z-seventh-live']]);
    const restrictedGrant = await structuralExactLookup(engine, sevenSlug, { sourceIds: ['fixture-marked-1', 'fixture-marked-2', 'fixture-marked-3', 'fixture-marked-4', 'fixture-marked-5', 'fixture-marked-6'] });
    expect(restrictedGrant).toEqual([]);

    // Unscoped lookup when the newest match lives in an archived source (absent from listAllSources) still finds an active sibling.
    const archSlug = 'notes/cedar-archived-shadow';
    await callOp(engine, 'sources_add', { id: 'fixture-archived-first', federated: true });
    await importFromContent(engine, archSlug, `---\ntitle: Archived Active Live\ntype: note\n---\n\nLive active sibling.\n`, { noEmbed: true, sourceId: 'fixture-cedar-b' });
    await engine.executeRaw("UPDATE pages SET updated_at = now() - interval '2 days' WHERE source_id = 'fixture-cedar-b' AND slug = $1", [archSlug]);
    await importFromContent(engine, archSlug, `---\ntitle: Archived Marked First\ntype: note\n---\n\nArchived marked ${SECRET_TOKEN}.\n`, { noEmbed: true, sourceId: 'fixture-archived-first' });
    const [archRow] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'fixture-archived-first' AND slug = $1", [archSlug]);
    await engine.executeRaw("INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'fixture-archived-first', 'input_purged')", [String(archRow!.id)]);
    await engine.executeRaw("UPDATE sources SET archived = true WHERE id = 'fixture-archived-first'");
    const archHits = await structuralExactLookup(engine, archSlug, {});
    expect(archHits.map(h => [h.slug, h.source_id])).toEqual([[archSlug, 'fixture-cedar-b']]);
    expect(JSON.stringify(archHits)).not.toContain(SECRET_TOKEN);
  }), 120_000);

  test('a failed column probe stops the facts and open-loop copies instead of reading as a missing table', async () => {
    // The source side reads through the typed members (readMigrationRows, getLinks, readMigrationRederiveState), so a mock
    // source answers them with the real statements over its own executeRaw: a failed probe still throws, a missing table still reads as none.
    const typed = (executeRaw: (sql: string) => Promise<unknown[]>) => ({
      executeRaw,
      readMigrationRows: (table: Parameters<typeof readMigrationRows>[1]) => readMigrationRows({ executeRaw } as never, table),
      readMigrationRederiveState: () => readMigrationRederiveState({ executeRaw } as never),
    }) as unknown as BrainEngine;
    const timeout = () => Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const failing = typed(async () => { throw timeout(); });
    const noTable = typed(async () => []);
    const withTable = typed(async (sql: string) => (sql.includes('information_schema') ? [{ column_name: 'id' }] : []));
    await expect(copyMigrationFacts(failing, noTable)).rejects.toThrow('statement timeout');
    await expect(copyMigrationFacts(withTable, failing)).rejects.toThrow('statement timeout');
    await expect(copyMigrationSimpleTable(failing, noTable, 'open_loops')).rejects.toThrow('statement timeout');
    await expect(copyMigrationSimpleTable(withTable, failing, 'open_loops')).rejects.toThrow('statement timeout');
    expect(await copyMigrationFacts(noTable, noTable)).toMatchObject({ copied: 0, table_missing: true });
    expect(await copyMigrationSimpleTable(noTable, noTable, 'open_loops')).toMatchObject({ copied: 0, table_missing: true });
    const failingLinks = { executeRaw: failing.executeRaw, getLinks: async () => { throw timeout(); } } as unknown as BrainEngine;
    await expect(copyPageLinksToTarget(failingLinks, noTable, { slug: 'notes/a', source_id: 'default' })).rejects.toThrow('statement timeout');
    const missingFacts = typed(async () => { throw Object.assign(new Error('relation "facts" does not exist'), { code: '42P01' }); });
    const missingRederive = typed(async (sql: string) => {
      if (!sql.includes('needs_rederive')) return [];
      throw Object.assign(new Error('relation "needs_rederive" does not exist'), { code: '42P01' });
    });
    await expect(copyMigrationNeedsRederive(missingFacts, noTable)).rejects.toThrow('facts');
    expect(await copyMigrationNeedsRederive(missingRederive, noTable)).toBe(0);
  });

  test('engine migration keeps link origins and event pages, drops soft-deleted ones, and repairs a stale mark owner', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    const src = originSrc;
    const dst = originDst;
    const DEPTH = 'wiki/mig-depth-example';
    const PEER = 'wiki/mig-peer-example';
    const MARKED = 'events/mig-marked-event-example';
    const GONE = 'events/mig-gone-event-example';
    const LIVE = 'events/mig-live-event-example';
    for (const [slug, body] of [[DEPTH, 'Depth note.'], [PEER, 'Peer note.'], [MARKED, `Marked event ${SECRET_TOKEN}.`], [GONE, 'Gone event.'], [LIVE, 'Live event.']] as const) {
      await importFromContent(src, slug, `---\ntitle: ${slug}\ntype: note\n---\n\n${body}\n`, { noEmbed: true, sourceId: 'default' });
    }
    const same = { fromSourceId: 'default', toSourceId: 'default', originSourceId: 'default' };
    await src.addLink(DEPTH, PEER, `from marked origin ${SECRET_TOKEN}`, 'references', 'frontmatter', MARKED, 'attendees', same);
    await src.addLink(DEPTH, PEER, 'from gone origin', 'cites', 'frontmatter', GONE, 'attendees', same);
    await src.addLink(DEPTH, PEER, 'plain edge', 'related', 'manual', undefined, undefined, same);
    await src.upsertEventProjection({ depthSlug: DEPTH, eventSlug: MARKED, date: '2026-05-01', summary: `Marked event row ${SECRET_TOKEN}` });
    await src.upsertEventProjection({ depthSlug: DEPTH, eventSlug: GONE, date: '2026-05-02', summary: 'Gone event row' });
    await src.upsertEventProjection({ depthSlug: DEPTH, eventSlug: LIVE, date: '2026-05-03', summary: 'Directly marked event row', detail: 'event detail' });
    await src.addTimelineEntry(DEPTH, { date: '2026-05-04', source: 'audit', summary: 'Plain visible row', detail: '' }, { sourceId: 'default' });
    await src.executeRaw("UPDATE pages SET deleted_at = now() WHERE slug = $1", [GONE]);

    // The page mark is filed under another source, as releases before #10924 filed a cross-source mark.
    await src.executeRaw("INSERT INTO sources (id, name) VALUES ('fixture-stale', 'fixture-stale')");
    const [markedPage] = await src.executeRaw<{ id: number }>("SELECT id FROM pages WHERE slug = $1", [MARKED]);
    const [liveRow] = await src.executeRaw<{ id: number }>("SELECT id FROM timeline_entries WHERE summary = 'Directly marked event row'");
    await src.executeRaw(
      `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES
         ('pages', $1, 'fixture-stale', 'input_purged'), ('timeline_entries', $2, 'default', 'input_purged'),
         ('pages', 'not-a-row-id', 'default', 'input_purged'), ('facts', '99999999999999999999999999', NULL, 'input_purged')`,
      [String(markedPage!.id), String(liveRow!.id)],
    );

    await copyMigrationSources(src, dst);
    const pages = await src.executeRaw<Record<string, unknown>>('SELECT * FROM pages WHERE deleted_at IS NULL ORDER BY id');
    expect(pages.length).toBe(4);
    for (const p of pages) await copyPageToTarget(src, dst, p as unknown as Parameters<typeof copyPageToTarget>[2]);
    for (const p of pages) await copyPageLinksToTarget(src, dst, { slug: String(p.slug), source_id: String(p.source_id) });
    expect(await copyMigrationEventTimeline(src, dst)).toBe(2);
    expect(await copyMigrationNeedsRederive(src, dst)).toBe(3);

    const links = await dst.executeRaw<{ link_type: string; link_source: string; origin_field: string | null; origin_slug: string | null }>(
      `SELECT l.link_type, l.link_source, l.origin_field, o.slug AS origin_slug
         FROM links l LEFT JOIN pages o ON o.id = l.origin_page_id ORDER BY l.link_type`);
    expect(links).toEqual([
      { link_type: 'references', link_source: 'frontmatter', origin_field: 'attendees', origin_slug: MARKED },
      { link_type: 'related', link_source: 'manual', origin_field: null, origin_slug: null },
    ]);
    const visibleLinks = await dst.getLinks(DEPTH, { sourceId: 'default' });
    expect(visibleLinks.map(l => l.link_type)).toEqual(['related']);
    expect(JSON.stringify(visibleLinks)).not.toContain(SECRET_TOKEN);

    const rows = await dst.executeRaw<{ summary: string; source: string; detail: string; event_slug: string | null }>(
      `SELECT te.summary, te.source, te.detail, ep.slug AS event_slug
         FROM timeline_entries te JOIN pages p ON p.id = te.page_id LEFT JOIN pages ep ON ep.id = te.event_page_id
        WHERE p.slug = $1 ORDER BY te.date`, [DEPTH]);
    expect(rows).toEqual([
      { summary: `Marked event row ${SECRET_TOKEN}`, source: `life-chronicle:event:${MARKED}`, detail: '', event_slug: MARKED },
      { summary: 'Directly marked event row', source: `life-chronicle:event:${LIVE}`, detail: 'event detail', event_slug: LIVE },
      { summary: 'Plain visible row', source: 'audit', detail: '', event_slug: null },
    ]);
    const visibleTimeline = await dst.getTimeline(DEPTH, { sourceId: 'default' });
    expect(visibleTimeline.map(t => t.summary)).toEqual(['Plain visible row']);
    const count = async (engine: BrainEngine) => Number((await engine.executeRaw<{ count: string }>(COPIED_TIMELINE_COUNT_SQL))[0]!.count);
    expect(await count(dst)).toBe(await count(src));

    const marks = await dst.executeRaw<{ derived_table: string; source_id: string | null; slug: string | null }>(
      `SELECT n.derived_table, n.source_id, p.slug FROM needs_rederive n
         LEFT JOIN pages p ON n.derived_table = 'pages' AND p.id::text = n.derived_id ORDER BY n.derived_table`);
    expect(marks).toEqual([
      { derived_table: 'facts', source_id: null, slug: null },
      { derived_table: 'pages', source_id: 'default', slug: MARKED },
      { derived_table: 'timeline_entries', source_id: 'default', slug: null },
    ]);
    await expect(callOp(dst, 'get_page', { slug: MARKED })).rejects.toThrow();

    // A second run converges on the same rows.
    for (const p of pages) await copyPageToTarget(src, dst, p as unknown as Parameters<typeof copyPageToTarget>[2]);
    expect(await copyMigrationEventTimeline(src, dst)).toBe(2);
    expect(await count(dst)).toBe(await count(src));
    // A page that did not land takes its event rows with it.
    expect(await copyMigrationEventTimeline(src, dst, new Set([LIVE]))).toBe(1);

    // Resuming an old v2 manifest that left an originless link and a plain event row reconciles both cleanly
    // and preserves a distinct SQL NULL link_source row alongside 'markdown'.
    await src.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source)
       SELECT f.id, t.id, 'legacy-null', 'null source ctx', NULL FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`,
      [DEPTH, PEER],
    );
    await src.addLink(DEPTH, PEER, 'markdown ctx', 'legacy-null', 'markdown', undefined, undefined, same);
    await dst.executeRaw(
      `INSERT INTO links (from_page_id, to_page_id, link_type, context, link_source, origin_page_id)
       SELECT f.id, t.id, 'stale-originless', 'leftover', 'markdown', NULL FROM pages f, pages t WHERE f.slug = $1 AND t.slug = $2`,
      [DEPTH, PEER],
    );
    await copyPageLinksToTarget(src, dst, { slug: DEPTH, source_id: 'default' });
    const nullRows = await dst.executeRaw<{ link_type: string; link_source: string | null; context: string }>(
      `SELECT link_type, link_source, context FROM links WHERE link_type IN ('legacy-null', 'stale-originless') ORDER BY link_type, link_source NULLS FIRST`,
    );
    expect(nullRows).toEqual([
      { link_type: 'legacy-null', link_source: null, context: 'null source ctx' },
      { link_type: 'legacy-null', link_source: 'markdown', context: 'markdown ctx' },
    ]);
    await dst.executeRaw('DELETE FROM timeline_entries WHERE event_page_id IS NOT NULL');
    await dst.addTimelineEntry(DEPTH, { date: '2026-05-01', source: `life-chronicle:event:${MARKED}`, summary: `Marked event row ${SECRET_TOKEN}`, detail: '' }, { sourceId: 'default' });
    // Old v2 copier also wrote plain rows for soft-deleted or hard-purged event pages: cleanup removes target-only remnants
    // even when 0 event rows land, while keeping a legitimate plain timeline entry whose caller-supplied source uses that prefix.
    await src.addTimelineEntry(DEPTH, { date: '2026-05-10', source: 'life-chronicle:event:manual-plain', summary: 'Valid plain prefixed row', detail: 'updated detail' }, { sourceId: 'default' });
    await dst.addTimelineEntry(DEPTH, { date: '2026-05-10', source: 'life-chronicle:event:manual-plain', summary: 'Valid plain prefixed row', detail: 'stale detail' }, { sourceId: 'default' });
    await src.addTimelineEntry(DEPTH, { date: '2026-05-11', source: 'life-chronicle:event:manual-plain-renamed', summary: 'Updated plain summary', detail: 'fresh' }, { sourceId: 'default' });
    await dst.addTimelineEntry(DEPTH, { date: '2026-05-11', source: 'life-chronicle:event:manual-plain-renamed', summary: 'Stale plain summary', detail: 'old' }, { sourceId: 'default' });
    await dst.addTimelineEntry(DEPTH, { date: '2026-05-02', source: `life-chronicle:event:${GONE}`, summary: 'Gone event row', detail: '' }, { sourceId: 'default' });
    await dst.addTimelineEntry(DEPTH, { date: '2026-05-09', source: 'life-chronicle:event:events/hard-purged-event', summary: 'Hard purged event summary', detail: '' }, { sourceId: 'default' });
    expect(await copyMigrationEventTimeline(src, dst, new Set([MARKED, LIVE]))).toBe(0);
    expect(await dst.executeRaw("SELECT id FROM timeline_entries WHERE date IN ('2026-05-02', '2026-05-09')")).toEqual([]);
    expect(await dst.executeRaw<{ summary: string; detail: string }>("SELECT summary, detail FROM timeline_entries WHERE date = '2026-05-10'")).toEqual([
      { summary: 'Valid plain prefixed row', detail: 'updated detail' },
    ]);
    expect(await dst.executeRaw<{ summary: string; detail: string }>("SELECT summary, detail FROM timeline_entries WHERE date = '2026-05-11'")).toEqual([
      { summary: 'Updated plain summary', detail: 'fresh' },
    ]);
    expect(await copyMigrationEventTimeline(src, dst)).toBe(2);
    const reconciled = await dst.executeRaw<{ event_slug: string | null }>(
      `SELECT ep.slug AS event_slug FROM timeline_entries te LEFT JOIN pages ep ON ep.id = te.event_page_id WHERE te.date = '2026-05-01'`,
    );
    expect(reconciled).toEqual([{ event_slug: MARKED }]);
    // Resume after an already-linked event row was hard-purged on source (even when 0 source events remain) clears the linked target row.
    await src.executeRaw('DELETE FROM timeline_entries WHERE event_page_id IS NOT NULL');
    expect(await copyMigrationEventTimeline(src, dst)).toBe(0);
    expect(await dst.executeRaw('SELECT id FROM timeline_entries WHERE event_page_id IS NOT NULL')).toEqual([]);

    // Direct takes mark on an unmarked page with a canonical takes fence survives engine migration and a subsequent extract-takes run.
    const TAKE_SLUG = 'wiki/mig-direct-take-example';
    await importFromContent(src, TAKE_SLUG, `---\ntitle: Direct Take Page\ntype: note\n---\n\nDirect take migration note.\n`, { noEmbed: true, sourceId: 'default' });
    await callOp(src, 'takes_add', { slug: TAKE_SLUG, claim: `Marked migrated claim ${SECRET_TOKEN}`, kind: 'take', holder: 'world', weight: 0.8, source: 'fixture' });
    await callOp(src, 'takes_add', { slug: TAKE_SLUG, claim: 'Clean migrated claim', kind: 'take', holder: 'world', weight: 0.6, source: 'fixture' });
    const { extractTakes } = await import('../src/core/cycle/extract-takes.ts');
    const srcTakes = await src.listTakes({ page_slug: TAKE_SLUG, active: true });
    const markedTake = srcTakes.find(t => t.claim.includes(SECRET_TOKEN))!;
    await src.markNeedsRederive('takes', [String(markedTake.id)], 'fixture-stale', null, 'input_purged', []);
    const [takePageRow] = await src.executeRaw<Record<string, unknown>>('SELECT * FROM pages WHERE slug = $1', [TAKE_SLUG]);
    await copyPageToTarget(src, dst, takePageRow as unknown as Parameters<typeof copyPageToTarget>[2]);
    await copyMigrationNeedsRederive(src, dst);
    expect((await dst.listTakes({ page_slug: TAKE_SLUG, active: true })).map(t => t.claim)).toEqual([]);
    await extractTakes(dst, { slugs: [TAKE_SLUG], sourceId: 'default' });
    const dstVisibleTakes = await dst.listTakes({ page_slug: TAKE_SLUG, active: true });
    expect(dstVisibleTakes.map(t => t.claim)).toEqual(['Clean migrated claim']);
    expect(JSON.stringify(dstVisibleTakes)).not.toContain(SECRET_TOKEN);
    const [migratedTakeMark] = await dst.executeRaw<{ source_id: string }>("SELECT source_id FROM needs_rederive WHERE derived_table = 'takes'");
    expect(migratedTakeMark?.source_id).toBe('default');
  }), 120_000);

  test('a mark an older release filed under another source is re-homed by v348 and by deleteSourceRow', async () => withEnv({ GBRAIN_HOME: home }, async () => {
    for (const engine of engines) {
      const slug = 'synthesis/cedar-stale-mark-example';
      await callOp(engine, 'sources_add', { id: 'fixture-stale-a', federated: true });
      await importFromContent(engine, slug, `---\ntitle: Cedar Stale Mark\ntype: concept\n---\n\nStale mark body ${SECRET_TOKEN}.\n`, { noEmbed: true, sourceId: 'default' });
      await callOp(engine, 'takes_add', { slug, claim: 'Cedar stale mark claim', kind: 'take', holder: 'world', weight: 0.5, source: 'fixture' });
      await engine.addTimelineEntry(slug, { date: '2026-03-01', source: 'audit', summary: 'Cedar stale mark row', detail: '' }, { sourceId: 'default' });
      const [page] = await engine.executeRaw<{ id: number }>("SELECT id FROM pages WHERE source_id = 'default' AND slug = $1", [slug]);
      const [take] = await engine.executeRaw<{ id: number }>('SELECT id FROM takes WHERE page_id = $1', [page!.id]);
      const [entry] = await engine.executeRaw<{ id: number }>('SELECT id FROM timeline_entries WHERE page_id = $1', [page!.id]);
      const [fact] = await engine.executeRaw<{ id: number }>(
        "INSERT INTO facts(source_id, fact, entity_slug, visibility, source) VALUES ('default', 'Cedar stale mark fact', $1, 'world', 'extract') RETURNING id", [slug]);
      // Valid 19-digit signed 64-bit BIGSERIAL fact id must also re-home; int64 overflow 9223372036854775808 must not fail the cast.
      const bigFactId = '1000000000000000000';
      await engine.executeRaw(
        "INSERT INTO facts(id, source_id, fact, entity_slug, visibility, source) VALUES ($1::bigint, 'default', 'Cedar 19-digit fact', $2, 'world', 'extract') ON CONFLICT (id) DO NOTHING",
        [bigFactId, slug]);
      const stale = async () => engine.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES
           ('pages', $1, 'fixture-stale-a', 'input_purged'), ('takes', $2, 'fixture-stale-a', 'input_purged'),
           ('timeline_entries', $3, 'fixture-stale-a', 'input_purged'), ('facts', $4, 'fixture-stale-a', 'input_purged'),
           ('facts', $5, 'fixture-stale-a', 'input_purged'),
           ('pages', 'not-a-row-id', 'fixture-stale-a', 'input_purged'), ('facts', '9223372036854775808', 'fixture-stale-a', 'input_purged')
         ON CONFLICT (derived_table, derived_id) DO UPDATE SET source_id = EXCLUDED.source_id`,
        [String(page!.id), String(take!.id), String(entry!.id), String(fact!.id), bigFactId]);
      const owners = async () => (await engine.executeRaw<{ derived_table: string; derived_id: string; source_id: string | null }>(
        `SELECT derived_table, derived_id, source_id FROM needs_rederive
          WHERE (derived_table, derived_id) IN (SELECT * FROM unnest($1::text[], $2::text[]))`,
        [['pages', 'takes', 'timeline_entries', 'facts', 'facts', 'pages', 'facts'],
          [String(page!.id), String(take!.id), String(entry!.id), String(fact!.id), bigFactId, 'not-a-row-id', '9223372036854775808']]))
        .map(r => `${r.derived_table}:${r.derived_id === bigFactId ? 'big19' : /^\d{1,18}$/.test(r.derived_id) ? 'row' : r.derived_id}=${r.source_id}`);
      const rehomed = [
        'facts:9223372036854775808=fixture-stale-a', 'facts:big19=default', 'facts:row=default', 'pages:not-a-row-id=fixture-stale-a', 'pages:row=default',
        'takes:row=default', 'timeline_entries:row=default',
      ];

      await stale();
      await engine.executeRaw(v348.sql);
      expect((await owners()).sort()).toEqual(rehomed);
      await engine.executeRaw(v348.sql);
      expect((await owners()).sort()).toEqual(rehomed);

      await stale();
      await engine.transaction(async tx => {
        await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
        expect(await deleteSourceRow(tx, 'fixture-stale-a')).toBe(true);
      });
      expect((await owners()).sort()).toEqual(['facts:big19=default', 'facts:row=default', 'pages:row=default', 'takes:row=default', 'timeline_entries:row=default']);
      await expect(callOp(engine, 'get_page', { slug })).rejects.toThrow();
    }
  }), 120_000);
});