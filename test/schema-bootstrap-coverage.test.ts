/**
 * CI guard: NEITHER embedded schema blob may forward-reference state that
 * its engine's `applyForwardReferenceBootstrap` doesn't know how to create.
 * Both engines run the single implementation in src/core/engine-sql/
 * bootstrap.ts (refactor wave 1, E1). Two halves: the PGLite checks below
 * guard PGLITE_SCHEMA_SQL against that file minus its `dialect-only:postgres`
 * regions; the #4657 Postgres-blob gate (end of file) guards SCHEMA_SQL
 * against the whole file. A reference covered on one blob is NOT
 * automatically covered on the other (dream_verdicts exists only in the
 * Postgres blob).
 *
 * Background: gbrain ships an "embedded latest schema" blob
 * (`pglite-schema.ts`) for fast bootstraps, alongside a numbered migration
 * chain (`migrate.ts`) for incremental upgrades. Across 2 years and 6 schema
 * versions, every release that added a column-with-index in the schema blob
 * without a corresponding bootstrap addition has triggered the same wedge
 * incident class (#239, #243, #266, #266, #357, #366, #374, #375, #378,
 * #395, #396).
 *
 * The bootstrap is the structural fix. This test enforces the contract:
 * for every "forward reference" the schema blob makes (FK or indexed column
 * defined later than its reference site, or any column that older brains
 * lack), the bootstrap MUST add enough state so that running the schema
 * blob is replay-safe on a brain that lacks every member of
 * `REQUIRED_BOOTSTRAP_COVERAGE`.
 *
 * **When you add a new schema-blob forward reference:**
 *   1. Extend src/core/engine-sql/bootstrap.ts: the probe in
 *      FORWARD_REFERENCE_PROBES, the gap in `forwardReferenceGaps`, and the
 *      DDL block. If only one blob carries the reference, gate it on a
 *      dialect hook and wrap the DDL in `dialect-only:<engine>` markers.
 *   2. Add an entry to `REQUIRED_BOOTSTRAP_COVERAGE` below (PGLite side);
 *      the Postgres-blob gate is parser-driven and needs no registry entry
 *      (an intentional non-probe goes in POSTGRES_INDEX_REF_EXEMPTIONS).
 *   3. This test will pass.
 *
 * If you add a forward reference but skip step 1, this test fails. If you
 * skip step 2, this test passes but the bootstrap silently drifts behind
 * the schema. The eng-review polish notes recommended layered coverage
 * (per-engine integration tests in `test/bootstrap.test.ts` +
 * `test/e2e/postgres-bootstrap.test.ts`) to catch step 2 oversights.
 */

import { test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { surfaceFileSource } from './helpers/source-surface.ts';

// Tier 3 opt-out: this file tests the bootstrap coverage contract explicitly,
// running applyForwardReferenceBootstrap against fresh PGlite instances. A
// snapshot-loaded engine would skip the bootstrap entirely. Unset for this
// file's tests and restore afterwards: a CI shard runs hundreds of files in
// ONE bun process (scripts/test-shard.sh), so a module-scope delete would
// cold-boot every later engine in the shard (check:test-env-opt-ins pins
// this shape).
let savedSnapshot: string | undefined;
beforeAll(() => {
  savedSnapshot = process.env.GBRAIN_PGLITE_SNAPSHOT;
  delete process.env.GBRAIN_PGLITE_SNAPSHOT;
});
afterAll(() => {
  if (savedSnapshot === undefined) delete process.env.GBRAIN_PGLITE_SNAPSHOT;
  else process.env.GBRAIN_PGLITE_SNAPSHOT = savedSnapshot;
});

// Single home for the bootstrap's source path (moved twice: #4477, then E1
// merged both engines' copies — keep every source-pinning test below on one
// literal). Read through the A10 single-file positional loader.
const BOOTSTRAP_PATH = 'src/core/engine-sql/bootstrap.ts';
const POSTGRES_ONLY_REGION = /\/\/ dialect-only:postgres begin[\s\S]*?\/\/ dialect-only:postgres end/g;

/** The Postgres half's input: the whole bootstrap file. */
function postgresBootstrapSource(): string {
  return surfaceFileSource('postgres-engine', BOOTSTRAP_PATH);
}

/** The PGLite half's input: the bootstrap minus DDL only the Postgres blob needs. */
function pgliteBootstrapSource(): string {
  return surfaceFileSource('pglite-engine', BOOTSTRAP_PATH).replace(POSTGRES_ONLY_REGION, '');
}

// Forward-reference targets that PGLITE_SCHEMA_SQL requires.
// When you add a new one, extend this list AND the bootstrap.
type ForwardReference =
  | { kind: 'table'; name: string }
  | { kind: 'column'; table: string; column: string };

const REQUIRED_BOOTSTRAP_COVERAGE: ForwardReference[] = [
  // Forward-referenced by `pages.source_id REFERENCES sources(id)` and the
  // `INSERT INTO sources (id, name, config) VALUES ('default', ...)` seed.
  { kind: 'table',  name: 'sources' },
  // Forward-referenced by `CREATE INDEX idx_pages_source_id ON pages(source_id)`.
  { kind: 'column', table: 'pages', column: 'source_id' },
  // Forward-referenced by `CREATE INDEX idx_links_source ON links(link_source)`.
  { kind: 'column', table: 'links', column: 'link_source' },
  // Forward-referenced by `CREATE INDEX idx_links_origin ON links(origin_page_id)`.
  { kind: 'column', table: 'links', column: 'origin_page_id' },
  // v0.19+ — forward-referenced by `CREATE INDEX idx_chunks_symbol_name
  // ON content_chunks(symbol_name) WHERE symbol_name IS NOT NULL`.
  { kind: 'column', table: 'content_chunks', column: 'symbol_name' },
  // v0.19+ — forward-referenced by `CREATE INDEX idx_chunks_language
  // ON content_chunks(language) WHERE language IS NOT NULL`.
  { kind: 'column', table: 'content_chunks', column: 'language' },
  // v0.20+ Cathedral II — forward-referenced by `CREATE INDEX
  // idx_chunks_search_vector ON content_chunks USING GIN(search_vector)`.
  { kind: 'column', table: 'content_chunks', column: 'search_vector' },
  // v0.20+ Cathedral II — forward-referenced by `CREATE INDEX
  // idx_chunks_symbol_qualified ON content_chunks(symbol_name_qualified)`.
  { kind: 'column', table: 'content_chunks', column: 'symbol_name_qualified' },
  // v0.20+ Cathedral II — populated by update_chunk_search_vector trigger;
  // present in PGLITE_SCHEMA_SQL CREATE TABLE definition.
  { kind: 'column', table: 'content_chunks', column: 'parent_symbol_path' },
  { kind: 'column', table: 'content_chunks', column: 'doc_comment' },
  // v0.26.5 — forward-referenced by `CREATE INDEX pages_deleted_at_purge_idx
  // ON pages (deleted_at) WHERE deleted_at IS NOT NULL`.
  { kind: 'column', table: 'pages', column: 'deleted_at' },
  // v0.27.1 — forward-referenced by `CREATE INDEX idx_chunks_embedding_image
  // ON content_chunks USING hnsw (embedding_image vector_cosine_ops)
  // WHERE embedding_image IS NOT NULL`.
  { kind: 'column', table: 'content_chunks', column: 'embedding_image' },
  // v0.27.1 — added in the same migration as embedding_image. Sibling column;
  // not directly forward-referenced by an index but the bootstrap adds it
  // alongside embedding_image for the v39 contract.
  { kind: 'column', table: 'content_chunks', column: 'modality' },
  // v0.26.3 (v33) — forward-referenced by `CREATE INDEX idx_mcp_log_agent_time
  // ON mcp_request_log(agent_name, created_at DESC)`.
  { kind: 'column', table: 'mcp_request_log', column: 'agent_name' },
  // v0.27 (v36) — forward-referenced by `CREATE INDEX
  // idx_subagent_messages_provider ON subagent_messages (job_id, provider_id)`.
  // Composite-index second column; the array-based test pattern misses these
  // by default, which is why this fix wave's Step 3 replaces this with a
  // SQL parser that extracts every column referenced by any DDL.
  { kind: 'column', table: 'subagent_messages', column: 'provider_id' },
  // v0.29 (v40) — pages.emotional_weight populated by recompute_emotional_weight;
  // bootstrapped alongside the v41 columns since they share the v0.29.1 wave.
  { kind: 'column', table: 'pages', column: 'emotional_weight' },
  // v0.29.1 (v41) — forward-referenced by `CREATE INDEX pages_coalesce_date_idx
  // ON pages ((COALESCE(effective_date, updated_at)))`. The expression-index
  // claim from earlier plan iterations was wrong; PG's planner won't use a
  // partial index for the negative side of a COALESCE — expression index is.
  { kind: 'column', table: 'pages', column: 'effective_date' },
  // v0.29.1 (v41) — sibling columns added in the same migration as
  // effective_date; bootstrap adds them all together.
  { kind: 'column', table: 'pages', column: 'effective_date_source' },
  { kind: 'column', table: 'pages', column: 'import_filename' },
  { kind: 'column', table: 'pages', column: 'salience_touched_at' },
  // v0.31.2 (v50) — forward-referenced by `CREATE INDEX
  // idx_ingest_log_source_type_created ON ingest_log (source_id, source_type,
  // created_at DESC)`. Old brains have ingest_log without source_id; bootstrap
  // adds the column before SCHEMA_SQL replay creates the index.
  { kind: 'column', table: 'ingest_log', column: 'source_id' },
  // v0.18 (v18) — forward-referenced by `CREATE INDEX idx_files_source_id ON
  // files(source_id)` and `CREATE INDEX idx_files_page_id ON files(page_id)`.
  // Pre-v18 brains have files without these columns; bootstrap adds them
  // before SCHEMA_SQL replay creates the indexes.
  { kind: 'column', table: 'files', column: 'source_id' },
  { kind: 'column', table: 'files', column: 'page_id' },
  // v0.34.1 (v60+v61+v65) — forward-referenced by the FK
  // `oauth_clients.source_id REFERENCES sources(id)` and the GIN index
  // `idx_oauth_clients_federated_read ON oauth_clients USING GIN (federated_read)`.
  // Pre-v60 brains have oauth_clients without these columns; bootstrap adds
  // them before SCHEMA_SQL replay creates the FK + index.
  { kind: 'column', table: 'oauth_clients', column: 'source_id' },
  { kind: 'column', table: 'oauth_clients', column: 'federated_read' },
  // WP4 (v127) — per-client MCP tool surface + operator-lock marker. Not
  // indexed, but migration-added AND present in the blob's CREATE TABLE (the
  // v121 mask class), so the bootstrap adds them on pre-v127 brains.
  { kind: 'column', table: 'oauth_clients', column: 'surface' },
  { kind: 'column', table: 'oauth_clients', column: 'surface_set_by' },
  // v147 capability columns are repaired before schema replay, including
  // partial installations. Numbered migration 147 owns grant policy repair.
  { kind: 'column', table: 'oauth_clients', column: 'allowed_operations' },
  { kind: 'column', table: 'oauth_clients', column: 'delegated_slug_prefixes' },
  { kind: 'column', table: 'oauth_clients', column: 'delegated_namespace' },
  { kind: 'column', table: 'oauth_clients', column: 'grant_profile' },
  { kind: 'column', table: 'oauth_clients', column: 'grant_revision' },
  { kind: 'column', table: 'oauth_clients', column: 'grant_repair_reasons' },
  // v0.26.5 (v34) — promotes archive lifecycle from JSONB config to real
  // columns on sources. CREATE TABLE IF NOT EXISTS is a no-op on existing
  // sources tables, so the visibility filters in search/list_pages that
  // reference these columns trip on pre-v34 brains. Bootstrap adds them
  // before any visibility-filter SQL runs.
  { kind: 'column', table: 'sources', column: 'archived' },
  { kind: 'column', table: 'sources', column: 'archived_at' },
  { kind: 'column', table: 'sources', column: 'archive_expires_at' },
  // v0.37.0 (v79) — forward-referenced by `CREATE INDEX
  // pages_last_retrieved_at_idx ON pages (last_retrieved_at)`. Pre-v79 brains
  // have pages without this column; bootstrap adds it before SCHEMA_SQL
  // replay creates the index.
  { kind: 'column', table: 'pages', column: 'last_retrieved_at' },
  // v0.38.0 (v81) — pages_provenance_columns adds four nullable columns
  // (ingested_via, ingested_at, source_uri, source_kind) to track WHERE
  // every page came from (capture-cli, webhook, put_page, dream, etc.).
  // No SCHEMA_SQL index/FK references them today, but bootstrap probes
  // are added defense-in-depth so future schema work that does reference
  // them doesn't wedge pre-v81 brains. Renumbered v80→v81 during master
  // merge with v0.37.2.0 takes_unresolvable_quality hotfix.
  { kind: 'column', table: 'pages', column: 'ingested_via' },
  { kind: 'column', table: 'pages', column: 'ingested_at' },
  { kind: 'column', table: 'pages', column: 'source_uri' },
  { kind: 'column', table: 'pages', column: 'source_kind' },
  // v0.40.3.0 (v90, renumbered from v0.40.3.0 v81 on master merge) —
  // contextual_retrieval_columns adds five additive columns wiring the
  // three-tier wrapper ladder. Bootstrap probes added defense-in-depth
  // for future schema work.
  { kind: 'column', table: 'pages', column: 'contextual_retrieval_mode' },
  { kind: 'column', table: 'pages', column: 'corpus_generation' },
  { kind: 'column', table: 'sources', column: 'contextual_retrieval_mode' },
  { kind: 'column', table: 'sources', column: 'trust_frontmatter_overrides' },
  // v0.40.3.0 (v91) — pages.generation BIGINT bumped by the
  // bump_page_generation_fn trigger. Forward-referenced by
  // pages_generation_idx (CREATE INDEX ON pages (generation)) so bootstrap
  // probes guard pre-v91 brains.
  { kind: 'column', table: 'pages', column: 'generation' },
  // v0.41.31 (v108) — pages.embedding_signature TEXT for real stale
  // semantics. No SCHEMA_SQL index references it; bootstrap probe is
  // defense-in-depth (and satisfies the MIGRATIONS ADD COLUMN coverage gate).
  { kind: 'column', table: 'pages', column: 'embedding_signature' },
  // v0.42.7 (v112) — forward-referenced by `CREATE INDEX
  // pages_links_extracted_at_idx ON pages (source_id, links_extracted_at)`.
  // Pre-v112 brains have pages without this column; bootstrap adds it before
  // SCHEMA_SQL replay creates the index. Powers `gbrain extract --stale` + the
  // `links_extraction_lag` doctor check.
  { kind: 'column', table: 'pages', column: 'links_extracted_at' },
  // v121 — referenced by the timeline event lookup and dedup indexes before
  // the numbered migration can add the column on an existing brain.
  { kind: 'column', table: 'timeline_entries', column: 'event_page_id' },
  // v7-era — surfaced by the #2626-class scanner sweep: both columns are
  // migration-added (v7) AND referenced by blob indexes
  // (`idx_minion_jobs_timeout` partial on timeout_at, the partial UNIQUE
  // `uniq_minion_jobs_idempotency` on idempotency_key). A pre-v7 minion_jobs
  // wedges the blob replay exactly like the v121 incident.
  { kind: 'column', table: 'minion_jobs', column: 'timeout_at' },
  { kind: 'column', table: 'minion_jobs', column: 'idempotency_key' },
  // v0.46.26 private-queue lifecycle: blob indexes
  // idx_minion_jobs_private_queue_recovery / _owner reference the owner and
  // lease columns; a pre-upgrade minion_jobs wedges blob replay without the
  // bootstrap ALTERs (same class as v121).
  { kind: 'column', table: 'minion_jobs', column: 'private_queue_owner_job_id' },
  { kind: 'column', table: 'minion_jobs', column: 'private_queue_lease_until' },
  // Token rides the same bootstrap ALTER; registering it guards any FUTURE
  // blob index on it against the same wedge.
  { kind: 'column', table: 'minion_jobs', column: 'private_queue_owner_token' },
  // v149 queue protocol reads both fields before numbered migrations run.
  // Authority remains nullable: bootstrap must never authorize historical work.
  { kind: 'column', table: 'minion_jobs', column: 'submission_authority' },
  { kind: 'column', table: 'minion_jobs', column: 'claim_generation' },
  // v302 (GST-2228): the blob's unique link_transitions_identity_idx includes
  // link_source, which only v302 adds to a brain at v204-v301.
  { kind: 'column', table: 'link_transitions', column: 'link_source' },
  // v333: the blob's write_gate_holds_bound_dedupe_idx / _unbound_dedupe_idx / _page_idx name the hold's page binding
  // columns, which only v333 adds to a brain at v227-v333.
  { kind: 'column', table: 'write_gate_holds', column: 'page_id' },
  { kind: 'column', table: 'write_gate_holds', column: 'page_candidates' },
  // v361: the ledger guards and the older forget and purge statements that a migration below v361 re-runs name marks
  { kind: 'column', table: 'fact_withdrawals', column: 'marks' },
  { kind: 'column', table: 'fact_purges', column: 'marks' },
  { kind: 'column', table: 'take_purges', column: 'marks' },
];

test('applyForwardReferenceBootstrap covers every forward reference declared in REQUIRED_BOOTSTRAP_COVERAGE', async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    const db = (engine as any).db;

    // Strip every required forward-reference target so the brain looks like
    // it pre-dates the migrations that introduced these objects. Drop columns
    // before the table-level constraints that depend on them.
    await db.exec(`
      ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_source_slug_key;
      ALTER TABLE pages ADD CONSTRAINT pages_slug_key UNIQUE (slug);
      DROP INDEX IF EXISTS idx_pages_source_id;
      -- The v230 trust generation trigger's WHEN reads pages.source_id, slug and
      -- deleted_at; a pre-v0.18 brain predates it (v230 recreates it).
      DROP TRIGGER IF EXISTS trust_generation_update ON pages;
      -- The v283 folder-rule stamp trigger fires on UPDATE OF slug, source_id;
      -- a pre-v0.18 brain predates it (v283 recreates it).
      DROP TRIGGER IF EXISTS pages_access_stamp_folder_rules ON pages;
      ALTER TABLE pages DROP COLUMN IF EXISTS source_id;
      DROP TABLE IF EXISTS sources CASCADE;

      DROP INDEX IF EXISTS idx_links_source;
      DROP INDEX IF EXISTS idx_links_origin;
      ALTER TABLE links DROP CONSTRAINT IF EXISTS links_from_to_type_source_origin_unique;
      ALTER TABLE links DROP COLUMN IF EXISTS link_source;
      ALTER TABLE links DROP COLUMN IF EXISTS origin_page_id;

      DROP INDEX IF EXISTS idx_chunks_symbol_name;
      DROP INDEX IF EXISTS idx_chunks_language;
      DROP INDEX IF EXISTS idx_chunks_search_vector;
      DROP INDEX IF EXISTS idx_chunks_symbol_qualified;
      DROP TRIGGER IF EXISTS chunk_search_vector_trigger ON content_chunks;
      DROP FUNCTION IF EXISTS update_chunk_search_vector;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS symbol_name;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS language;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS parent_symbol_path;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS doc_comment;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS symbol_name_qualified;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS search_vector;

      -- The derivation-purge scope trigger fires on UPDATE OF deleted_at; a
      -- pre-v0.26.5 brain predates it (the schema replay recreates it).
      DROP TRIGGER IF EXISTS pages_derivation_scope_delete ON pages;
      DROP INDEX IF EXISTS pages_deleted_at_purge_idx;
      ALTER TABLE pages DROP COLUMN IF EXISTS deleted_at;

      DROP INDEX IF EXISTS idx_chunks_embedding_image;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS embedding_image;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS modality;

      DROP INDEX IF EXISTS idx_mcp_log_agent_time;
      DROP INDEX IF EXISTS idx_mcp_log_time_agent;
      ALTER TABLE mcp_request_log DROP COLUMN IF EXISTS agent_name;
      ALTER TABLE mcp_request_log DROP COLUMN IF EXISTS params;
      ALTER TABLE mcp_request_log DROP COLUMN IF EXISTS error_message;

      DROP INDEX IF EXISTS idx_subagent_messages_provider;
      ALTER TABLE subagent_messages DROP COLUMN IF EXISTS provider_id;

      DROP INDEX IF EXISTS pages_coalesce_date_idx;
      ALTER TABLE pages DROP COLUMN IF EXISTS effective_date;
      ALTER TABLE pages DROP COLUMN IF EXISTS effective_date_source;
      ALTER TABLE pages DROP COLUMN IF EXISTS import_filename;
      ALTER TABLE pages DROP COLUMN IF EXISTS salience_touched_at;
      ALTER TABLE pages DROP COLUMN IF EXISTS emotional_weight;

      DROP INDEX IF EXISTS idx_ingest_log_source_type_created;
      ALTER TABLE ingest_log DROP COLUMN IF EXISTS source_id;

      DROP INDEX IF EXISTS idx_files_source_id;
      DROP INDEX IF EXISTS idx_files_page_id;
      ALTER TABLE files DROP COLUMN IF EXISTS source_id;
      ALTER TABLE files DROP COLUMN IF EXISTS page_id;

      DROP INDEX IF EXISTS idx_oauth_clients_federated_read;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS source_id;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS federated_read;
      -- WP4 (v127) strip: surface columns are migration-added; bootstrap
      -- must re-add them.
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS surface;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS surface_set_by;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS allowed_operations;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS delegated_slug_prefixes;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS delegated_namespace;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS grant_profile;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS grant_revision;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS grant_repair_reasons;

      -- v0.40.3.0 v90 + v91 column strips so applyForwardReferenceBootstrap
      -- has work to do. Only strip pages columns + the trigger; sources
      -- columns were already nuked by the earlier DROP TABLE IF EXISTS
      -- sources CASCADE, and the bootstrap needsPagesBootstrap branch
      -- recreates sources from schema-embedded.ts (which now includes the
      -- CR columns inline). Same convention as the sources.archived note.
      DROP TRIGGER IF EXISTS bump_page_generation_trg ON pages;
      DROP FUNCTION IF EXISTS bump_page_generation_fn;
      DROP INDEX IF EXISTS pages_generation_idx;
      ALTER TABLE pages DROP COLUMN IF EXISTS generation;
      ALTER TABLE pages DROP COLUMN IF EXISTS contextual_retrieval_mode;
      ALTER TABLE pages DROP COLUMN IF EXISTS corpus_generation;

      DROP INDEX IF EXISTS idx_timeline_event_dedup;
      DROP INDEX IF EXISTS idx_timeline_event_page;
      ALTER TABLE timeline_entries DROP CONSTRAINT IF EXISTS timeline_entries_event_page_id_fkey;
      ALTER TABLE timeline_entries DROP COLUMN IF EXISTS event_page_id;

      -- v7 minion_jobs strip (#2626 class sweep): timeout_at + idempotency_key
      -- are migration-added and blob-indexed; strip so bootstrap must re-add.
      DROP INDEX IF EXISTS idx_minion_jobs_timeout;
      DROP INDEX IF EXISTS uniq_minion_jobs_idempotency;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS timeout_at;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS idempotency_key;

      -- v136 private-queue strip: owner/token/lease are migration-added and
      -- blob-indexed; without these drops the three REQUIRED_BOOTSTRAP_COVERAGE
      -- entries assert on columns initSchema already created (vacuous) and the
      -- needsMinionJobsPrivateQueue bootstrap branch never executes.
      DROP INDEX IF EXISTS idx_minion_jobs_private_queue_recovery;
      DROP INDEX IF EXISTS idx_minion_jobs_private_queue_owner;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_owner_job_id;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_owner_token;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_lease_until;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS submission_authority;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS claim_generation;

      -- v302 strip: a v204-v301 link_transitions has no link_source and the
      -- narrower identity index under the same name.
      ALTER TABLE link_transitions DROP COLUMN IF EXISTS link_source;
      CREATE UNIQUE INDEX IF NOT EXISTS link_transitions_identity_idx
        ON link_transitions (origin_page_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) NULLS NOT DISTINCT;

      -- v333 strip: a v227-v333 write_gate_holds has neither binding column; the blob's
      -- partial dedupe indexes name them, so bootstrap must re-add both before the replay.
      ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_id;
      ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_candidates;
      -- v361 strip: an older brain's withdrawal and purge ledgers have no marks column.
      ALTER TABLE fact_withdrawals DROP COLUMN IF EXISTS marks CASCADE;
      ALTER TABLE fact_purges DROP COLUMN IF EXISTS marks CASCADE;
      ALTER TABLE take_purges DROP COLUMN IF EXISTS marks CASCADE;
    `);

    // Note: we don't strip sources.archived* here because they're inline in the
    // sources CREATE TABLE definition (no separate ALTER TABLE), and the
    // earlier `DROP TABLE IF EXISTS sources CASCADE` already nuked them.
    // The bootstrap's needsPagesBootstrap branch recreates sources without the
    // archive columns; the new needsSourcesArchive probe adds them.

    const { rows: preBootstrapTimelineEventPageId } = await db.query(`
      SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name = 'timeline_entries'
        AND column_name = 'event_page_id'
    `);
    expect(preBootstrapTimelineEventPageId).toHaveLength(0);

    // Run bootstrap in isolation (NOT initSchema). This is what we're testing.
    await (engine as any).applyForwardReferenceBootstrap();

    // Assert every required forward-reference target now satisfies the
    // schema-blob's expectations.
    for (const ref of REQUIRED_BOOTSTRAP_COVERAGE) {
      if (ref.kind === 'table') {
        const { rows } = await db.query(
          `SELECT 1 FROM information_schema.tables
           WHERE table_schema = 'public' AND table_name = $1`,
          [ref.name],
        );
        expect(rows.length).toBeGreaterThan(0);
      } else {
        const { rows } = await db.query(
          `SELECT 1 FROM information_schema.columns
           WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
          [ref.table, ref.column],
        );
        expect(rows.length).toBeGreaterThan(0);
      }
    }
  } finally {
    await engine.disconnect();
  }
}, 30000);

test('after bootstrap, PGLITE_SCHEMA_SQL replays without crashing on missing forward references', async () => {
  // End-to-end contract: bootstrap → SCHEMA_SQL must succeed even on a brain
  // that lacks every forward-referenced target. This catches the case where
  // REQUIRED_BOOTSTRAP_COVERAGE drifts behind PGLITE_SCHEMA_SQL — if the
  // schema blob added a new index on a column the bootstrap doesn't create,
  // the SCHEMA_SQL exec below would crash even though the per-target asserts
  // above pass.
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    const db = (engine as any).db;

    await db.exec(`
      ALTER TABLE pages DROP CONSTRAINT IF EXISTS pages_source_slug_key;
      ALTER TABLE pages ADD CONSTRAINT pages_slug_key UNIQUE (slug);
      DROP INDEX IF EXISTS idx_pages_source_id;
      -- The v230 trust generation trigger's WHEN reads pages.source_id, slug and
      -- deleted_at; a pre-v0.18 brain predates it (v230 recreates it).
      DROP TRIGGER IF EXISTS trust_generation_update ON pages;
      -- The v283 folder-rule stamp trigger fires on UPDATE OF slug, source_id;
      -- a pre-v0.18 brain predates it (v283 recreates it).
      DROP TRIGGER IF EXISTS pages_access_stamp_folder_rules ON pages;
      ALTER TABLE pages DROP COLUMN IF EXISTS source_id;
      DROP TABLE IF EXISTS sources CASCADE;
      DROP INDEX IF EXISTS idx_links_source;
      DROP INDEX IF EXISTS idx_links_origin;
      ALTER TABLE links DROP CONSTRAINT IF EXISTS links_from_to_type_source_origin_unique;
      ALTER TABLE links DROP COLUMN IF EXISTS link_source;
      ALTER TABLE links DROP COLUMN IF EXISTS origin_page_id;
      -- The derivation-purge scope trigger fires on UPDATE OF deleted_at; a
      -- pre-v0.26.5 brain predates it (the schema replay recreates it).
      DROP TRIGGER IF EXISTS pages_derivation_scope_delete ON pages;
      DROP INDEX IF EXISTS pages_deleted_at_purge_idx;
      ALTER TABLE pages DROP COLUMN IF EXISTS deleted_at;

      DROP INDEX IF EXISTS idx_chunks_embedding_image;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS embedding_image;
      ALTER TABLE content_chunks DROP COLUMN IF EXISTS modality;

      DROP INDEX IF EXISTS pages_coalesce_date_idx;
      ALTER TABLE pages DROP COLUMN IF EXISTS effective_date;
      ALTER TABLE pages DROP COLUMN IF EXISTS effective_date_source;
      ALTER TABLE pages DROP COLUMN IF EXISTS import_filename;
      ALTER TABLE pages DROP COLUMN IF EXISTS salience_touched_at;
      ALTER TABLE pages DROP COLUMN IF EXISTS emotional_weight;

      DROP INDEX IF EXISTS idx_timeline_event_dedup;
      DROP INDEX IF EXISTS idx_timeline_event_page;
      ALTER TABLE timeline_entries DROP CONSTRAINT IF EXISTS timeline_entries_event_page_id_fkey;
      ALTER TABLE timeline_entries DROP COLUMN IF EXISTS event_page_id;

      -- v7 minion_jobs strip (#2626 class sweep): the SCHEMA_SQL replay would
      -- crash on idx_minion_jobs_timeout / uniq_minion_jobs_idempotency
      -- without the bootstrap re-adding these migration-added columns.
      DROP INDEX IF EXISTS idx_minion_jobs_timeout;
      DROP INDEX IF EXISTS uniq_minion_jobs_idempotency;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS timeout_at;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS idempotency_key;

      -- v136 private-queue strip: the SCHEMA_SQL replay would crash on
      -- idx_minion_jobs_private_queue_recovery / _owner without the bootstrap
      -- re-adding these migration-added columns (the v121 wedge class).
      DROP INDEX IF EXISTS idx_minion_jobs_private_queue_recovery;
      DROP INDEX IF EXISTS idx_minion_jobs_private_queue_owner;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_owner_job_id;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_owner_token;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS private_queue_lease_until;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS submission_authority;
      ALTER TABLE minion_jobs DROP COLUMN IF EXISTS claim_generation;

      -- v302 strip: a v204-v301 link_transitions has no link_source and the
      -- narrower identity index under the same name.
      ALTER TABLE link_transitions DROP COLUMN IF EXISTS link_source;
      CREATE UNIQUE INDEX IF NOT EXISTS link_transitions_identity_idx
        ON link_transitions (origin_page_id, from_page_id, to_page_id, link_type, kind, occurred_on, producer) NULLS NOT DISTINCT;

      -- v333 strip: a v227-v333 write_gate_holds has neither binding column; the blob's
      -- partial dedupe indexes name them, so bootstrap must re-add both before the replay.
      ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_id;
      ALTER TABLE write_gate_holds DROP COLUMN IF EXISTS page_candidates;
      -- v361 strip: an older brain's withdrawal and purge ledgers have no marks column.
      ALTER TABLE fact_withdrawals DROP COLUMN IF EXISTS marks CASCADE;
      ALTER TABLE fact_purges DROP COLUMN IF EXISTS marks CASCADE;
      ALTER TABLE take_purges DROP COLUMN IF EXISTS marks CASCADE;

      -- WP4 (v127) strip: surface columns + the wedge-signal index; replay
      -- must succeed from the pre-v127 shape.
      DROP INDEX IF EXISTS idx_minion_jobs_queue_status_updated;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS surface;
      ALTER TABLE oauth_clients DROP COLUMN IF EXISTS surface_set_by;
    `);

    // Bootstrap, then schema replay. Either step crashing fails the test.
    const { PGLITE_SCHEMA_SQL } = await import('../src/core/pglite-schema.ts');
    await (engine as any).applyForwardReferenceBootstrap();
    await db.exec(PGLITE_SCHEMA_SQL);

    // An upgrading brain gets the deleted_at scope trigger once the column exists.
    const { rows: scopeTrigger } = await db.query(
      `SELECT 1 FROM pg_trigger WHERE tgrelid = 'pages'::regclass AND tgname = 'pages_derivation_scope_delete'`,
    );
    expect(scopeTrigger).toHaveLength(1);
  } finally {
    await engine.disconnect();
  }
}, 30000);

// ─────────────────────────────────────────────────────────────────
// v0.28.5 — A2 structural prevention: auto-derive coverage from SQL.
// ─────────────────────────────────────────────────────────────────
// The hand-maintained REQUIRED_BOOTSTRAP_COVERAGE array is the contract
// that's failed 11 times across 6 schema versions: every release that
// added a column-with-index in the schema blob without a corresponding
// bootstrap addition has triggered a wedge incident.
//
// Codex outside-voice review of v0.28.5's plan caught a critical hole in
// the array-based approach: composite indexes like
// `idx_subagent_messages_provider ON subagent_messages (job_id, provider_id)`
// have a SECOND-column forward reference (`provider_id`) that a first-col-
// only extractor would miss entirely. v0.27 wedged exactly this way.
//
// This parser extracts every column referenced by a CREATE INDEX in
// PGLITE_SCHEMA_SQL — including composite-index second/third columns —
// and asserts each one is either in the baseline CREATE TABLE OR added
// by `applyForwardReferenceBootstrap`. Self-updating: any future
// CREATE INDEX in the schema blob is structurally covered the moment
// it's added, with no human required to remember to update an array.
// ─────────────────────────────────────────────────────────────────

/**
 * Parse `CREATE TABLE [IF NOT EXISTS] <name> (<body>)` blocks.
 * Returns a map from table name → set of column names declared in the body.
 *
 * Body parser is naive but sufficient for `pglite-schema.ts`: splits on
 * commas at depth 0 (respecting nested parens for things like `vector(N)`,
 * `numeric(p, s)`, `CHECK (col IN ('a', 'b'))`), skips constraint lines
 * (CONSTRAINT/PRIMARY/UNIQUE/CHECK/FOREIGN), and grabs the first identifier
 * of each remaining row as the column name.
 */
function parseBaseTableColumns(sql: string): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const re = /CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(\w+)\s*\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const tableName = m[1].toLowerCase();
    const bodyStart = m.index + m[0].length;
    let depth = 1;
    let i = bodyStart;
    while (i < sql.length && depth > 0) {
      const ch = sql[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    const body = sql.slice(bodyStart, i - 1);

    const columns = new Set<string>();
    // Split body on commas at depth 0.
    let parenDepth = 0;
    let start = 0;
    const parts: string[] = [];
    for (let j = 0; j < body.length; j++) {
      const ch = body[j];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      else if (ch === ',' && parenDepth === 0) {
        parts.push(body.slice(start, j));
        start = j + 1;
      }
    }
    parts.push(body.slice(start));

    for (const partRaw of parts) {
      // Strip SQL line comments (`-- ...` to end of line) and block
      // comments (`/* ... */`) before identifying the column name.
      // Without this, a column definition preceded by a comment inside
      // the CREATE TABLE body is silently dropped (the comment is the
      // "first identifier" and the parser bails out).
      const stripped = partRaw
        .replace(/--[^\n]*/g, '')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      const part = stripped.trim();
      if (!part) continue;
      // Skip constraint lines.
      if (/^(CONSTRAINT|PRIMARY|UNIQUE|CHECK|FOREIGN|EXCLUDE)\b/i.test(part)) continue;
      // First whitespace-separated token is the column name.
      const colMatch = part.match(/^["`]?(\w+)["`]?/);
      if (colMatch) columns.add(colMatch[1].toLowerCase());
    }
    result.set(tableName, columns);
  }

  // Also walk ALTER TABLE ... ADD COLUMN statements in the schema blob
  // itself. Several columns (e.g. `pages.search_vector`) are added by an
  // inline ALTER inside PGLITE_SCHEMA_SQL after the original CREATE TABLE.
  // The schema-blob replay adds them in order, so they are NOT
  // forward-references that bootstrap must provide — the schema blob
  // itself self-heals on already-existing tables.
  const alterRe = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\w+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/gi;
  let am: RegExpExecArray | null;
  while ((am = alterRe.exec(sql)) !== null) {
    const tableName = am[1].toLowerCase();
    const colName = am[2].toLowerCase();
    if (!result.has(tableName)) result.set(tableName, new Set());
    result.get(tableName)!.add(colName);
  }
  return result;
}

/**
 * Parse `CREATE [UNIQUE] INDEX [IF NOT EXISTS] <name> ON <table> [USING method] (<cols>)`.
 * Returns every (table, column) pair referenced — including composite-index
 * second/third columns. Function-call wrappers like `lower(col)` are unwrapped
 * to their inner identifier; literal-only expressions like `(slug, NULLS LAST)`
 * keep the bare column.
 *
 * Partial-index WHERE predicates and INCLUDE lists count too: replaying
 * `CREATE INDEX ... WHERE pending` on a brain whose table predates the
 * `pending` column fails exactly like an indexed column does (#7645, the
 * v266 `derived_generation_items_pending` wedge). Predicate identifiers are
 * every bare word that is not a SQL keyword, a function name, a string
 * literal or a cast's type.
 * Trigger function bodies are out of scope (they reference NEW.col / OLD.col
 * which the existing test file's strip-list handles separately).
 */
function parseIndexColumnReferences(sql: string): Array<{ table: string; column: string }> {
  const result: Array<{ table: string; column: string }> = [];
  // Match CREATE INDEX up through the column-list paren group.
  const re = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+(?:IF\s+NOT\s+EXISTS\s+)?\w+\s+ON\s+(\w+)\s*(?:USING\s+\w+\s*)?\(/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    const table = m[1].toLowerCase();
    const argsStart = m.index + m[0].length;
    let depth = 1;
    let i = argsStart;
    while (i < sql.length && depth > 0) {
      const ch = sql[i];
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      i++;
    }
    const args = sql.slice(argsStart, i - 1);

    // Split args on commas at depth 0.
    let parenDepth = 0;
    let start = 0;
    const parts: string[] = [];
    for (let j = 0; j < args.length; j++) {
      const ch = args[j];
      if (ch === '(') parenDepth++;
      else if (ch === ')') parenDepth--;
      else if (ch === ',' && parenDepth === 0) {
        parts.push(args.slice(start, j));
        start = j + 1;
      }
    }
    parts.push(args.slice(start));

    for (const partRaw of parts) {
      // Strip ASC/DESC, NULLS FIRST/LAST modifiers.
      const partClean = partRaw
        .replace(/\s+(?:ASC|DESC)\s*$/i, '')
        .replace(/\s+NULLS\s+(?:FIRST|LAST)\s*$/i, '')
        .trim();
      if (!partClean) continue;
      // Two shapes to extract from:
      //   `col`                        — plain identifier
      //   `col vector_cosine_ops`      — column followed by operator class (HNSW)
      //   `col COLLATE "C"`            — column with collation
      //   `lower(col)`                 — function-wrapped
      // For shapes 1-3, the column is the LEADING identifier. For shape 4,
      // the column is the LAST identifier before a close paren.
      let col: string | null = null;
      if (partClean.includes('(')) {
        // Function-wrapped: `lower(col)` → grab the last identifier inside.
        const fnMatch = partClean.match(/(\w+)\s*\)\s*$/);
        if (fnMatch) col = fnMatch[1];
      } else {
        // Plain or operator-class-suffixed: leading identifier wins.
        const leadMatch = partClean.match(/^["`]?(\w+)["`]?/);
        if (leadMatch) col = leadMatch[1];
      }
      if (col && !/^(true|false|null|asc|desc)$/i.test(col)) {
        result.push({ table, column: col.toLowerCase() });
      }
    }

    const statementEnd = sql.indexOf(';', i);
    const tail = sql.slice(i, statementEnd < 0 ? undefined : statementEnd);
    const predicate = tail.match(/\bWHERE\b([\s\S]*)$/i)?.[1];
    const include = tail.match(/\bINCLUDE\s*\(([^)]*)\)/i)?.[1];
    for (const expr of [predicate, include]) {
      if (!expr) continue;
      const bare = expr.replace(/'(?:[^']|'')*'/g, ' ').replace(/::\s*\w+(?:\s*\[\])?/g, ' ');
      for (const word of bare.matchAll(/\b([a-z_]\w*)\b(?!\s*\()/gi)) {
        if (/^(and|or|not|is|null|true|false|in|like|ilike|between|any|all|distinct|from|case|when|then|else|end|interval|array|current_date|current_timestamp|localtimestamp)$/i.test(word[1])) continue;
        result.push({ table, column: word[1].toLowerCase() });
      }
    }
  }
  return result;
}

test('parseBaseTableColumns + parseIndexColumnReferences extract structural references', () => {
  // Sanity checks for the parser helpers themselves. Runs in-process (no DB).
  const fixture = `
    CREATE TABLE IF NOT EXISTS pages (
      id INTEGER PRIMARY KEY,
      slug TEXT NOT NULL,
      embedding vector(1536),
      CONSTRAINT pages_slug_key UNIQUE (slug)
    );
    CREATE INDEX IF NOT EXISTS idx_pages_slug ON pages (slug);
    CREATE INDEX idx_pages_lower ON pages (lower(slug));
    CREATE INDEX idx_pages_composite ON pages (slug, id DESC);
    CREATE INDEX idx_pages_hnsw ON pages USING hnsw (embedding vector_cosine_ops);
  `;
  const baseCols = parseBaseTableColumns(fixture);
  expect(baseCols.get('pages')).toBeDefined();
  expect(baseCols.get('pages')!.has('id')).toBe(true);
  expect(baseCols.get('pages')!.has('slug')).toBe(true);
  expect(baseCols.get('pages')!.has('embedding')).toBe(true);
  // Constraint lines must NOT leak as columns.
  expect(baseCols.get('pages')!.has('constraint')).toBe(false);

  const refs = parseIndexColumnReferences(fixture);
  // Single-col index.
  expect(refs).toContainEqual({ table: 'pages', column: 'slug' });
  // Function-wrapped column.
  expect(refs.some(r => r.table === 'pages' && r.column === 'slug')).toBe(true);
  // Composite — BOTH columns must be captured (codex's case).
  expect(refs).toContainEqual({ table: 'pages', column: 'id' });
  // USING hnsw with operator class.
  expect(refs).toContainEqual({ table: 'pages', column: 'embedding' });
});

test('parseIndexColumnReferences extracts partial-index WHERE and INCLUDE identifiers (#7645)', () => {
  const refs = parseIndexColumnReferences(`
    CREATE INDEX IF NOT EXISTS derived_generation_items_pending ON derived_generation_items (generation_id) WHERE pending;
    CREATE INDEX i ON t (a) INCLUDE (b) WHERE kind = 'x'::text AND lower(c) IS NOT NULL AND CASE WHEN d THEN true ELSE false END;
  `);
  expect(refs).toContainEqual({ table: 'derived_generation_items', column: 'pending' });
  for (const column of ['a', 'b', 'kind', 'c', 'd']) expect(refs).toContainEqual({ table: 't', column });
  expect(refs.filter(r => ['x', 'text', 'lower', 'case', 'when', 'then', 'else', 'end'].includes(r.column))).toEqual([]);
});

test('parseIndexColumnReferences catches v0.27 composite second-column case', () => {
  // The exact codex regression: `idx_subagent_messages_provider ON
  // subagent_messages (job_id, provider_id)` has provider_id as the SECOND
  // column. A first-col-only extractor would miss this — v0.27 wedged exactly
  // because earlier patterns missed it.
  const fixture = `
    CREATE INDEX IF NOT EXISTS idx_subagent_messages_provider
      ON subagent_messages (job_id, provider_id);
  `;
  const refs = parseIndexColumnReferences(fixture);
  expect(refs).toContainEqual({ table: 'subagent_messages', column: 'job_id' });
  expect(refs).toContainEqual({ table: 'subagent_messages', column: 'provider_id' });
});

/**
 * Parse `ALTER TABLE [IF EXISTS] [ONLY] <table> ADD COLUMN [IF NOT EXISTS] <col>`
 * statements out of an arbitrary SQL string. Used to extract the (table, column)
 * pairs that `applyForwardReferenceBootstrap` adds, so we can verify static
 * coverage without running a DB.
 */
function parseAlterAddColumns(sql: string): Array<{ table: string; column: string }> {
  const result: Array<{ table: string; column: string }> = [];
  const re = /ALTER\s+TABLE\s+(?:IF\s+EXISTS\s+)?(?:ONLY\s+)?(\w+)\s+ADD\s+COLUMN\s+(?:IF\s+NOT\s+EXISTS\s+)?["`]?(\w+)["`]?/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(sql)) !== null) {
    result.push({ table: m[1].toLowerCase(), column: m[2].toLowerCase() });
  }
  return result;
}

/**
 * The coverage predicate for blob index-column references, extracted so the
 * v121-regression unit test below can exercise it with synthetic inputs.
 *
 * v0.42.58 (#2626 class): CREATE TABLE presence must NOT count as coverage
 * for a column that ANY migration also adds via ALTER TABLE ADD COLUMN. The
 * migration's existence proves pre-existing tables can lack the column, and
 * on those brains `CREATE TABLE IF NOT EXISTS` no-ops — so the blob's
 * CREATE INDEX crashes initSchema before runMigrations can help. For such
 * columns, only an applyForwardReferenceBootstrap ALTER counts. This is
 * exactly how `timeline_entries.event_page_id` (v121, Life Chronicle) shipped
 * a P0 upgrade wedge past the old predicate: it was in the current CREATE
 * TABLE body, so the check passed while every pre-v121 brain wedged.
 */
function buildIndexRefCoveragePredicate(
  tableColumns: Map<string, Set<string>>,
  bootstrapAdds: Array<{ table: string; column: string }>,
  migrationAddedKeys: Set<string>,
): (table: string, column: string) => boolean {
  return (table: string, column: string): boolean => {
    const inBootstrap = bootstrapAdds.some(a => a.table === table && a.column === column);
    if (inBootstrap) return true;
    // Migration-added columns are forward references by definition —
    // CREATE TABLE presence is exactly the mask that hid the v121 wedge.
    if (migrationAddedKeys.has(`${table}.${column}`)) return false;
    const cols = tableColumns.get(table);
    return Boolean(cols && cols.has(column));
  };
}

test('buildIndexRefCoveragePredicate: CREATE TABLE presence does not mask migration-added columns (v121 regression shape)', () => {
  const tableColumns = new Map([['timeline_entries', new Set(['id', 'event_page_id'])]]);
  const migrationAdded = new Set(['timeline_entries.event_page_id']);

  // The exact pre-fix v121 shape: column in CREATE TABLE, added by migration,
  // NO bootstrap probe → must be UNCOVERED (old predicate said covered).
  const withoutProbe = buildIndexRefCoveragePredicate(tableColumns, [], migrationAdded);
  expect(withoutProbe('timeline_entries', 'event_page_id')).toBe(false);
  // Plain blob-native column (not migration-added) stays covered by CREATE TABLE.
  expect(withoutProbe('timeline_entries', 'id')).toBe(true);

  // With the bootstrap probe present, the same column is covered.
  const withProbe = buildIndexRefCoveragePredicate(
    tableColumns,
    [{ table: 'timeline_entries', column: 'event_page_id' }],
    migrationAdded,
  );
  expect(withProbe('timeline_entries', 'event_page_id')).toBe(true);
});

test('every CREATE INDEX column in PGLITE_SCHEMA_SQL is covered by CREATE TABLE or bootstrap (A2 static check)', async () => {
  // The structural test that closes the 11-incident wedge class. Static
  // contract: every column referenced by a CREATE INDEX in PGLITE_SCHEMA_SQL
  // must be either (a) declared in the current CREATE TABLE body AND not
  // added by any migration (see buildIndexRefCoveragePredicate — migration-
  // added columns are forward references even when the CREATE TABLE body has
  // them), or (b) added by the PGLite view of engine-sql/bootstrap.ts.
  //
  // Codex outside-voice review caught the 11th wedge: composite-index second
  // columns (`provider_id` in `(job_id, provider_id)`) are forward references
  // that earlier extractors missed. This parser walks the full column list
  // of every index — composite or not — and asserts each one is covered.
  // The 12th wedge (v121 `timeline_entries.event_page_id`, #2626 #2594 #2579
  // #2537 #2536) slipped through because CREATE TABLE presence masked the
  // forward reference; the predicate now cross-references MIGRATIONS.
  //
  // Self-updating: when a future migration adds a CREATE INDEX in
  // PGLITE_SCHEMA_SQL on a column that bootstrap doesn't yet provide, this
  // test fails loud at PR time. No human required to update an array.
  const { PGLITE_SCHEMA_SQL } = await import('../src/core/pglite-schema.ts');
  const { extractAddedColumnsFromMigrations } = await import('./helpers/extract-added-columns.ts');

  const engineSrc = pgliteBootstrapSource();

  const tableColumns = parseBaseTableColumns(PGLITE_SCHEMA_SQL);
  const indexRefs = parseIndexColumnReferences(PGLITE_SCHEMA_SQL);
  const bootstrapAdds = parseAlterAddColumns(engineSrc);
  const migrationAddedKeys = new Set(
    extractAddedColumnsFromMigrations().map(a => `${a.table}.${a.column}`),
  );

  const covered = buildIndexRefCoveragePredicate(tableColumns, bootstrapAdds, migrationAddedKeys);

  // Sanity checks: parser caught the codex case AND bootstrap provides it.
  expect(indexRefs).toContainEqual({ table: 'subagent_messages', column: 'provider_id' });
  expect(bootstrapAdds).toContainEqual({ table: 'subagent_messages', column: 'provider_id' });
  expect(covered('subagent_messages', 'provider_id')).toBe(true);

  // Direct pin of the v121 incident: the column is migration-added, blob-
  // indexed, and MUST be bootstrap-covered.
  expect(migrationAddedKeys.has('timeline_entries.event_page_id')).toBe(true);
  expect(indexRefs.some(r => r.table === 'timeline_entries' && r.column === 'event_page_id')).toBe(true);
  expect(bootstrapAdds).toContainEqual({ table: 'timeline_entries', column: 'event_page_id' });

  // The actual contract: every index column reference must be covered.
  const uncovered: Array<{ table: string; column: string }> = [];
  for (const ref of indexRefs) {
    if (!covered(ref.table, ref.column)) {
      uncovered.push(ref);
    }
  }

  if (uncovered.length > 0) {
    const list = uncovered.map(u => `  ${u.table}.${u.column}`).join('\n');
    throw new Error(
      `PGLITE_SCHEMA_SQL has ${uncovered.length} CREATE INDEX column reference(s) ` +
      `that are not safely covered (in the CREATE TABLE body AND not migration-added, ` +
      `or added by applyForwardReferenceBootstrap):\n${list}\n\n` +
      `Fix: extend src/core/engine-sql/bootstrap.ts (probe, gap and DDL; both ` +
      `engines run it) with the missing ALTER TABLE ADD COLUMN. ` +
      `A column that is BOTH in the blob's CREATE TABLE AND added by a migration ` +
      `is a forward reference for pre-existing tables — CREATE TABLE presence ` +
      `does not cover it (that mask shipped the v121 upgrade wedge).`,
    );
  }
}, 30000);

// ─────────────────────────────────────────────────────────────────
// v0.36+ — MIGRATIONS introspection: catch the column-only forward-ref class.
// ─────────────────────────────────────────────────────────────────
// The CREATE INDEX parser above kills the column-with-index forward-ref class.
// v0.26.5 (v34) introduced a column-ONLY class: `sources.archived` +
// `sources.archived_at` + `sources.archive_expires_at` aren't indexed but
// `CREATE TABLE IF NOT EXISTS sources` is a no-op on pre-v34 brains. The
// schema-blob replay never adds the archive columns, so downstream visibility
// filters trip immediately.
//
// This test walks every `ALTER TABLE ... ADD COLUMN` in the MIGRATIONS array
// (our own structured code, not arbitrary Postgres DDL) and asserts every
// (table, column) pair is also added by `applyForwardReferenceBootstrap`.
// Future contributors who add a migration with ALTER TABLE ADD COLUMN AND
// forget to extend the bootstrap will see this test fail at PR time with a
// paste-ready `Add probe for <table>.<column>` message.
//
// Why regex-on-our-own-SQL is safe vs regex-on-prod-Postgres-DDL: every
// migration's SQL string is authored by us with consistent shape. The
// ALTER TABLE ADD COLUMN pattern is stable across all 60+ existing
// migrations. We control the input, not Postgres.
//
// Exemption mechanism: some migrations add columns that are intentionally
// not in the schema blob (one-off transition columns later dropped, etc.).
// Those go in the COLUMN_EXEMPTIONS set below with a brief rationale.
// ─────────────────────────────────────────────────────────────────

const COLUMN_EXEMPTIONS = new Set<string>([
  // page_aliases origin / case_sensitive / alias_text (entity mention index,
  // migration v206): page_aliases is a PGLite bootstrap table and a
  // Postgres migration-only table; no schema blob references these columns
  // (no index or view reads them), so there is nothing to forward-reference.
  'page_aliases.origin',
  'page_aliases.case_sensitive',
  'page_aliases.alias_text',
  // takes.embedding: the takes table is migration-only (no CREATE TABLE in
  // PGLITE_SCHEMA_SQL / src/schema.sql), so there is no schema-blob forward
  // reference for the bootstrap to trip on. The column is created inline in
  // the takes CREATE TABLE and re-created by migration v126's handler with
  // the CONFIGURED embedding dimension (dynamic width — cannot be a static
  // blob column), and idx_takes_embedding_hnsw is created in the same
  // migration block. Fresh installs and upgrades both get the column + index
  // from the migration chain, never from the bootstrap.
  'takes.embedding',
  // takes vector provenance (#5885, take_embedding_identity): same migration-only
  // table, no schema-blob reference; fresh installs and upgrades get both
  // columns from the migration chain.
  'takes.embedding_model',
  'takes.embedded_text_hash',
  // Spend meter budget owner (v205): mcp_spend_reservations and mcp_spend_log
  // are migration-only tables (no CREATE TABLE in the schema blob), so there is
  // no blob forward reference; the migration chain adds the column and index.
  'mcp_spend_reservations.budget_key',
  'mcp_spend_log.budget_key',
  // Spend fence columns (v205): migration-only, appended after every earlier
  // migration-added column so fresh and upgraded catalogs agree. No blob index
  // references them; the blob's queue-protocol trigger reads them only on a
  // claim, after the migration chain has run.
  'minion_jobs.spend_authorization',
  'minion_jobs.spend_claim_token',
  // E-B (wave 0) content_chunks.embedding_pending_since (migration
  // chunk_embedding_pending_since): deliberately migration-only so fresh and
  // upgraded catalogs keep the same column order (test/pglite-upgrade-replay);
  // the schema blob carries a comment, no CREATE TABLE column and no index
  // reads it, so there is no forward reference for the bootstrap to trip on.
  'content_chunks.embedding_pending_since',
  // Large pages (Wave A) content_chunks.projected_byte_start/end (migration
  // chunk_projected_spans): same posture as embedding_pending_since,
  // migration-only so fresh and upgraded catalogs share column ordinals; no
  // CREATE TABLE column or index in the blob reads them.
  'content_chunks.projected_byte_start',
  'content_chunks.projected_byte_end',
  // #5504 (wave 14 P4.1) open_loops.counterparty_source_id (migration
  // open_loops_counterparty_source): same posture as embedding_pending_since,
  // migration-only so fresh and upgraded brains share column ordinals; the
  // partial index is built by the migration handler, never by the blob.
  'open_loops.counterparty_source_id',
  // #6202 oauth_clients.registered_via (migration oauth_client_registered_via):
  // migration-only like min_trust, so fresh and upgraded catalogs keep the same
  // column order; no blob statement or index reads it, and the DCR insert falls
  // back to the unmarked insert while the column is missing.
  'oauth_clients.registered_via',
  // GBRA-217 page change reasons (v289 page_change_reasons): migration-only so
  // fresh and upgraded brains share column ordinals; no blob statement or index
  // reads them, and only post-migration writers and readers name them.
  'page_versions.change_reason',
  'page_versions.successor_pruned',
  'pages.version_history_gap_at',
  // GBRA-156 access_tokens/oauth_clients.private_pages (migration
  // principal_private_pages): migration-only like min_trust, so fresh and
  // upgraded catalogs keep the same column order; no blob statement or index
  // reads them, and grant reads treat a missing column as 'none'.
  'access_tokens.private_pages',
  'oauth_clients.private_pages',
  // GBRA-575 access_tokens/oauth_clients.private_facts (migration
  // principal_private_facts): the same shape and rationale as private_pages.
  'access_tokens.private_facts',
  'oauth_clients.private_facts',
  // T7 — search_telemetry rank-1 drift columns (migration v111). search_telemetry
  // is created entirely by migration v57 (not in the schema blob), so the v57+v111
  // chain handles fresh + upgrade; no CREATE INDEX references these columns, so
  // there's no forward reference for the bootstrap to cover.
  'search_telemetry.sum_rank1_score',
  'search_telemetry.count_rank1',
  'search_telemetry.rank1_lt_solid',
  'search_telemetry.rank1_solid',
  'search_telemetry.rank1_high',
  // Schema-blob-not-yet-refreshed: each of these columns is added by a
  // migration but NOT (yet) referenced by `PGLITE_SCHEMA_SQL` (neither in a
  // CREATE TABLE body nor in any CREATE INDEX). Bootstrap doesn't need to
  // add them because there's no forward reference for the schema blob's
  // replay to trip on. The migration handles every upgrade path correctly:
  //   - fresh install: schema blob replays, then migration adds the column.
  //   - pre-existing brain missing the column: migration adds it via ALTER.
  //   - pre-existing brain already on this column: ALTER ... IF NOT EXISTS no-ops.
  // If a future migration adds a CREATE INDEX that references one of these
  // columns, the existing v0.28.5 CREATE-INDEX parser will catch it and
  // force a bootstrap probe (and the exemption should be removed).
  //
  // Refreshing PGLITE_SCHEMA_SQL is a separate concern handled by
  // `bun run build:schema` from src/schema.sql; not gated by this test.
  'minion_jobs.quiet_hours',
  'minion_jobs.stagger_key',
  'sources.chunker_version',
  // #5255/#5176: the upstream observation columns follow the same chain (PGLite
  // gets them from migration sources_upstream_observation; no index uses them).
  'sources.upstream_checked_at',
  'sources.upstream_commit',
  'sources.upstream_behind',
  'access_tokens.permissions',
  'takes.resolved_quality',
  'pages.emotional_weight_recomputed_at',
  'facts.notability',
  'facts.row_num',
  'facts.source_markdown_slug',
  'pages.chunker_version',
  'pages.source_path',
  'content_chunks.edges_backfilled_at',
  'query_cache.knobs_hash',
  // v0.40.3.0 (migration v90, renumbered from v0.40.3.0 v81 on master merge)
  // — query_cache is migration-only (added in v55), not in PGLITE_SCHEMA_SQL.
  // The v90 ALTER TABLE query_cache ADD COLUMN page_generations runs after
  // v55 in the migration sequence, so fresh installs get it correctly. No
  // forward-reference exists for PGLITE_SCHEMA_SQL to trip on because
  // query_cache isn't in the schema blob to begin with. Same exemption
  // rationale as knobs_hash.
  'query_cache.page_generations',
  // v0.40.3.0 (migration v91) — same exemption rationale: query_cache is
  // migration-only; max_generation_at_store is added by v91 ALTER and never
  // forward-referenced by PGLITE_SCHEMA_SQL.
  'query_cache.max_generation_at_store',
  // v0.35.6 (migration v67) — typed-claim columns + facts_typed_claim_idx
  // partial index are co-defined in the same migration, so the schema-blob
  // forward-reference path isn't tripped. Bootstrap is only required when an
  // index in PGLITE_SCHEMA_SQL references a column added by a later migration.
  'facts.claim_metric',
  'facts.claim_value',
  'facts.claim_unit',
  'facts.claim_period',
  // v0.40.2.0 (migration v89) — event_type column. Same precedent as
  // facts.claim_metric et al: no forward-reference index in
  // PGLITE_SCHEMA_SQL, no downstream filter breaks on old brains
  // (existing callers — founder-scorecard, eval-trajectory,
  // gbrain think trajectory injection — all defensively skip
  // NULL-metric rows in per-metric math, so event_type=NULL on old
  // brains is invisible to them). Migration is column-only, no FK,
  // no index — bootstrap probe would be pure overhead.
  'facts.event_type',
  // migration v215 — speaker attribution. The facts table is migration-created
  // (absent from PGLITE_SCHEMA_SQL), so no schema-blob forward reference can
  // exist; nullable column only, no index or FK.
  'facts.attributed_to',
  // migration v265 (Wave B PR 4) — conversation window anchor. Same precedent: the facts table is migration-created,
  // so no schema-blob forward reference can exist; nullable column plus a CHECK, no index or FK.
  'facts.source_window',
  // v0.42.56.0 (migration v122, #2390) — Life Chronicle ontology columns.
  // Same precedent as facts.claim_metric et al: the `facts` table itself is
  // migration-created (absent from PGLITE_SCHEMA_SQL), so no schema-blob
  // forward reference can exist; the partial indexes (idx_facts_dimension,
  // idx_facts_ontology_dedup) live INSIDE the same v122 migration. Every
  // reader filters `dimension IS NOT NULL`, so NULL on old brains is
  // invisible. Column-only, no bootstrap probe needed.
  'facts.dimension',
  'facts.value',
  'facts.value_hash',
  'facts.dim_status',
  // v0.39.1.0 (migration v88) — schema-pack provenance per-source captured as
  // inline canonical closure snapshot on every eval_candidates row. NULL by
  // default; no index in PGLITE_SCHEMA_SQL references it. Migration handles
  // both fresh installs and pre-existing brains via ADD COLUMN IF NOT EXISTS.
  // Schema-pack codegen (scripts/generate-gbrain-base.ts) consumes the value
  // only via the eval-replay CLI, not via SQL filters that would force a
  // bootstrap probe.
  'eval_candidates.schema_pack_per_source',
  // v0.41 (migration v94) — minions cathedral budget columns. Same precedent
  // as facts.claim_metric and friends: column-only additions on `minion_jobs`,
  // no forward-reference index in PGLITE_SCHEMA_SQL (the partial indexes
  // `minion_jobs_budget_owner_idx` + `minion_jobs_budget_root_owner_idx`
  // live INSIDE the same v93 migration, not in the schema blob), and
  // downstream callers explicitly handle NULL via the Eng D10 NULL-bypass
  // branch in budget-tracker (jobs without `budget_owner_job_id` skip
  // reservation entirely). Old brains pre-v93 silently get NULL on these
  // columns; the budget enforcement path treats NULL as "no budget."
  'minion_jobs.budget_remaining_cents',
  'minion_jobs.budget_owner_job_id',
  'minion_jobs.budget_root_owner_id',
  // #4152 (migration v129) — triage-v1 columns on dream_verdicts. Same
  // precedent as facts.dimension et al: dream_verdicts is migration-created
  // on PGLite (v30, absent from PGLITE_SCHEMA_SQL), so no schema-blob
  // forward reference can exist; no index references these columns; and
  // every reader (runTriagePass cache-validity check) treats NULL as a
  // legacy-era cache miss, so pre-v129 rows are invisible-by-design until
  // re-judged. Column-only, no bootstrap probe needed.
  'dream_verdicts.score',
  'dream_verdicts.content_type',
  'dream_verdicts.segments',
  'dream_verdicts.entities',
  'dream_verdicts.model',
  'dream_verdicts.triage_version',
  // #4482 (migration v141) — expected-limit stop counter. Same precedent as
  // query_cache.knobs_hash et al: extract_rollup_7d is migration-created
  // (v106, absent from PGLITE_SCHEMA_SQL), so no schema-blob forward
  // reference can exist; no index references the column; and both consumers
  // handle absence explicitly (the rollup writer retries the pre-v141
  // statement shape, doctor's extract_health falls back to a 0-column
  // query). Column-only, no bootstrap probe needed.
  'extract_rollup_7d.expected_limit_count',
  // #5495 (migration v239) — per-reason halt counter (jsonb). Same precedent
  // as expected_limit_count: extract_rollup_7d is migration-created (v106,
  // absent from both schema blobs), no index references the column, and both
  // consumers handle absence explicitly (the rollup writer retries the
  // pre-v239 UPSERT shape, the doctor read returns no reasons so every halt
  // is `unknown`). Column-only, no bootstrap probe needed.
  'extract_rollup_7d.halt_reasons',
  // #4069 (migration v143) — verdict TTL column. The PGLite half of this
  // exemption is correct: dream_verdicts is migration-created on PGLite
  // (v30, absent from PGLITE_SCHEMA_SQL), so no PGLite-blob forward
  // reference exists. But the POSTGRES blob (src/schema.sql) DOES carry
  // dream_verdicts + dream_verdicts_expires_idx, which forward-references
  // this migration-added column — that gap wedged every pre-v143 Postgres
  // upgrade (#4657, 4th recurrence of the class). The Postgres bootstrap
  // now ALTERs it (probe dream_verdicts_expires_at_exists), pinned by the
  // Postgres-blob gate test below and the e2e pre-v143 convergence case.
  // This exemption only silences the PGLite column-only check.
  'dream_verdicts.expires_at',
  // A14 (migration v175) — tag provenance. Column-only and nullable; no index
  // in either schema blob references it, so the blob replay has no forward
  // reference to trip on, and every reader treats NULL as an unclaimed legacy
  // row (never import-deleted).
  'tags.tag_source',
  // Migration 178 — writer-version stamps. persistence_requests and
  // persistence_brain are migration-created on PGLite (absent from
  // PGLITE_SCHEMA_SQL), so no PGLite-blob forward reference can exist; no
  // index in either blob references these columns; every reader treats NULL
  // as an unstamped (older) writer or an unrecorded cutoff.
  'persistence_requests.admitter_version',
  'persistence_requests.admitter_host_id',
  'persistence_requests.consumer_version',
  'persistence_requests.consumer_host_id',
  'persistence_requests.published_at',
  'persistence_brain.writer_version_cutoff',
  // #5974 (migration v198) — structured publication failure detail. Same
  // posture as v178: persistence_requests is migration-created on PGLite, no
  // index references the column, and every reader treats NULL as no detail.
  'persistence_requests.error_detail',
  // #6176 (migration v217) — claim phase of a running request. Same posture
  // as v178/v198: persistence_requests is migration-created on PGLite, no
  // index references the column, and every reader treats NULL as no recorded phase.
  'persistence_requests.claim_phase',
  // #6278 (migration v220) — preparation attempt counter. Same posture as
  // v178/v198/v217: migration-created on PGLite, no index references the
  // column, and every reader treats a missing value as 0 attempts.
  'persistence_requests.preparation_attempts',
  // Large-pages hardening (migration v261) — transient retry budget. Same posture as
  // v178/v198/v217/v220: migration-created on PGLite, no index references the columns,
  // and every reader treats a missing value as 0 interruptions and no backoff.
  'persistence_requests.transient_interruptions',
  'persistence_requests.next_attempt_at',
  // GBRA-133 (migration v268) — owner stamp of an effect claim. Same posture: persistence_effects is
  // migration-created on PGLite, no index references the column, and every reader treats NULL as an
  // unstamped claim (never provably dead, so it keeps its lease).
  'persistence_effects.claim_owner',
  // Cat 40 Hard F6 (migration v238) — the client's original request_id. Same
  // posture as v178/v198: persistence_requests is migration-created on PGLite,
  // no index references the column, and every reader treats NULL as "sent a UUID or nothing".
  'persistence_requests.client_request_id',
  // Wave B fix lane B (migration v254) — segment-reader marks next to the v178
  // stamps. Same posture as v178: persistence_requests is migration-created on
  // PGLite, no index references the columns, and every reader treats NULL as a
  // writer that does not read segmented pages.
  'persistence_requests.admitter_segment_reader',
  'persistence_requests.consumer_segment_reader',
  // #5455 (migration v183) — managed mode epoch. persistence_brain is
  // migration-created on PGLite; no index in either blob references it, and
  // pre-migration readers go through to_jsonb(persistence_brain)->'mode_epoch'.
  'persistence_brain.mode_epoch',
  // #5254 (migration v177) — unbound-source page classification. Column-only
  // and nullable; no index in either schema blob references it, and every
  // reader treats NULL as an ordinary page.
  'pages.database_only_reason',
  // #5761 (migration v180) — attendance marker. Deliberately absent from both
  // schema blobs so fresh and upgraded brains share its ordinals; column-only
  // and nullable, no index or function in either blob references it, and the
  // doctor reader probes for the column on older brains.
  'pages.links_attendance_blocked_revision',
  'pages.links_attendance_blocked_at',
  // GBRA-130 A-1 (migration v258) — the link-extraction failure record. Same
  // posture as the v180 attendance marker: absent from both schema blobs, so
  // fresh and upgraded brains share its ordinal; column-only and nullable, no
  // index or function in either blob references it, and the doctor reader
  // probes for the column on older brains.
  'pages.links_extract_failure',
  // GBRA-95 G7a follow-up (migration v274) - the file path a strict page's private transition withheld. Same posture as
  // v258: absent from both schema blobs, so fresh and upgraded brains share its ordinal; column-only and nullable, no
  // index or function in either blob references it, and only strict-source publications (v272+) write it.
  'pages.withheld_source_path',
  // GBRA-218 A1 (migration v282) - per-member read access. Same posture as v274: absent from both schema blobs, so fresh
  // and upgraded brains share their ordinals; the migration creates the page_readers index, trigger and functions itself,
  // and no index or function in either blob references these columns.
  'pages.page_readers',
  'access_tokens.member_id',
  'access_tokens.may_act_for',
  'oauth_clients.member_id',
  'oauth_clients.may_act_for',
  // GST-359 C1 (migration v286) - the attest right and the issuing grant. Same posture as v282: absent from both schema
  // blobs, so fresh and upgraded brains share their ordinals; no index or function in either blob references them.
  // Readers treat a missing column as no right (attestRightOf catches, verifiers read to_jsonb(row)), and token
  // issuance writes grant_type only when the locked client row shows v286 ran, so such tokens never attest.
  'access_tokens.attest_actor',
  'access_tokens.attest_ops',
  'oauth_clients.attest_actor',
  'oauth_clients.attest_ops',
  'oauth_tokens.grant_type',
  // #9364 (v338): migration-only like grant_type; the partial family index is created by the same migration, and
  // oauth-grants.ts reads the column only once the v338 table exists.
  'oauth_tokens.family_id',
  // Swap eligibility (migration v340) - the write-comparison protocol that wrote an observed writer row. Migration-only like v332's engine_writer_observations,
  // which has no schema.sql mirror and which no index or function in either blob references; criterion 11 reads the column and fails closed when it is missing.
  'engine_writer_observations.write_protocol',
  // GST-1113 (migration v293) - attest_sources, the scope sources an attested memory_write may name. Same posture as
  // v286: absent from both schema blobs; readers go through to_jsonb(row), so a schema without it reads as none.
  'access_tokens.attest_sources',
  'oauth_clients.attest_sources',
  // GST-1158 F3 (migration v298) - how an attested call that names sources reads them. Same posture as v286: absent
  // from both schema blobs; readers read it through to_jsonb(row), so a schema before it reads as NULL (the scope).
  'access_tokens.attest_read',
  'oauth_clients.attest_read',
  // GST-1158 (migration v301) - a member's operator-declared email. Same posture as v286: access_members exists only
  // through migrations, so no index or function in either blob references it, and only the operator's access commands
  // and owner-session routes read or write it.
  'access_members.email',
  // Migration v305 - raw-only folder rules and audience members. Same posture as v301: access_rules and access_members
  // exist only through migrations, so no index or function in either blob references covers_derived or kind.
  'access_rules.covers_derived',
  'access_members.kind',
  // The labelled-only migration (GBRA-108 design 1). Same posture: access_members exists only through migrations, so no
  // index or function in either blob references labelled_only.
  'access_members.labelled_only',
  // GST-363 (migration v309) - a credential the operator marked to read unscoped on a brain that serves several people.
  // Absent from both schema blobs, so no index or function there references it; only the requester-scope gate, access
  // check and bindCredential read it, all after migrations have run.
  'access_tokens.reads_unscoped',
  'oauth_clients.reads_unscoped',
  // GST-2898 (migration token_read_shared) - the read-shared switch stamp. Same posture as reads_unscoped: absent from
  // both schema blobs, so no index or function references it; the verifiers read it through to_jsonb after migrations.
  'access_tokens.read_shared_revision',
  'oauth_clients.read_shared_revision',
  // Wakeshift PR 2 (migration v313) - the persistence_requests row a write.settled watch points at. Same posture as
  // v301: wake_subscriptions exists only through migrations (v290), so no index or function in either blob references it.
  'wake_subscriptions.target_ref',
  // GBRA-218 A2 (migration v283) - folder rules. Same posture as v282: absent from both schema blobs; the migration
  // creates the folder_rule_ids trigger and functions itself, and no index or function in either blob references it.
  'pages.folder_rule_ids',
  // Wave B segmented page storage (migration v248). Deliberately absent from
  // both schema blobs so fresh and upgraded brains share their ordinals; no
  // index in either blob references them (content_chunks_occurrence_idx is
  // migration-built), and the blob functions that read them
  // (bump_page_generation_fn, gbrain_advance_page_revision,
  // update_page_search_vector) reach them only when compiled_truth/timeline is
  // NULL, which no brain before v248 can hold; the writer guard reads
  // body_generation by key.
  'pages.body_storage',
  'pages.body_bytes',
  'pages.truth_bytes',
  'pages.body_lines',
  'pages.body_generation',
  'pages.segment_count',
  'pages.segmenter_version',
  'pages.body_flags',
  'pages.truth_lead',
  'pages.timeline_lead',
  'content_chunks.occurrence_id',
  'content_chunks.local_ordinal',
  'content_chunks.raw_byte_start',
  'content_chunks.raw_byte_end',
  'content_chunks.body_generation',
  'content_chunks.retired_generation',
  'page_versions.body_storage',
  'page_versions.body_generation',
  'page_versions.body_bytes',
  'page_versions.content_hash',
  // PR B refresh write barrier (v292): migration-only columns. The schema blob creates these tables without them
  // and no blob index, view or trigger reads them, so there is no forward reference; fresh installs and upgrades
  // both get them (and the deferred index and triggers) from the migration chain, keeping one column order.
  'persistence_worktree_refreshes.barrier_sequence',
  'persistence_worktree_refreshes.released_at',
  'persistence_requests.deferred_refresh_id',
  'persistence_consumers.capabilities',
  // GST-1582 (v291): migration-only like the PR B columns above, for the same reason.
  'persistence_requests.deferred_import_from',
  // GST-3127 (v330): entity_identity_reviews is a migration-only table (v325; no CREATE TABLE in the schema blob)
  // and no blob index, view or trigger reads evidence, so there is no forward reference; the chain adds it.
  'entity_identity_reviews.evidence',
  // #9906 (v347): same table and reason; no blob index, view or trigger reads git_export.
  'entity_identity_reviews.git_export',
]);

test('every ALTER TABLE ADD COLUMN in MIGRATIONS is covered by applyForwardReferenceBootstrap (column-only class)', async () => {
  const { extractAddedColumnsFromMigrations } = await import('./helpers/extract-added-columns.ts');
  const { PGLITE_SCHEMA_SQL } = await import('../src/core/pglite-schema.ts');

  const engineSrc = pgliteBootstrapSource();
  const bootstrapAdds = parseAlterAddColumns(engineSrc);

  // Bootstrap's own CREATE TABLE statements (e.g. needsPagesBootstrap inlines
  // `archived BOOLEAN ...` inside the CREATE TABLE sources block). Those
  // count as covered without a separate ALTER TABLE ADD COLUMN.
  const bootstrapCreateTableCols = parseBaseTableColumns(engineSrc);

  // PGLITE_SCHEMA_SQL's CREATE TABLE definitions. The schema blob defines
  // every modern table inline; columns added by migrations are typically
  // ALSO updated in the schema blob so fresh installs get them natively.
  // The bootstrap is only needed when: (a) the table existed before the
  // migration ran (so CREATE TABLE IF NOT EXISTS is a no-op on old brains)
  // AND (b) the column has a forward-reference index OR a downstream filter
  // that breaks on old brains. Schema-blob coverage handles the fresh case.
  const schemaCreateTableCols = parseBaseTableColumns(PGLITE_SCHEMA_SQL);

  const migrationAdds = extractAddedColumnsFromMigrations();

  const covered = (table: string, column: string): boolean => {
    if (COLUMN_EXEMPTIONS.has(`${table}.${column}`)) return true;
    if (bootstrapAdds.some(a => a.table === table && a.column === column)) return true;
    const bootstrapCols = bootstrapCreateTableCols.get(table);
    if (bootstrapCols && bootstrapCols.has(column)) return true;
    const schemaCols = schemaCreateTableCols.get(table);
    if (schemaCols && schemaCols.has(column)) return true;
    return false;
  };

  const uncovered: typeof migrationAdds = [];
  for (const ref of migrationAdds) {
    if (!covered(ref.table, ref.column)) {
      uncovered.push(ref);
    }
  }

  if (uncovered.length > 0) {
    const list = uncovered
      .map(u => `  ${u.table}.${u.column}`)
      .join('\n');
    throw new Error(
      `MIGRATIONS file (src/core/migrate.ts) adds ${uncovered.length} (table, column) pair(s) that ` +
      `applyForwardReferenceBootstrap does NOT cover:\n${list}\n\n` +
      `Fix one of:\n` +
      `  1. Add a probe + ALTER TABLE ADD COLUMN in applyForwardReferenceBootstrap ` +
      `(src/core/engine-sql/bootstrap.ts, shared by both engines), OR\n` +
      `  2. If the column is intentionally not in the schema blob ` +
      `(transitional / handler-only / later-dropped), add the (table, column) ` +
      `to COLUMN_EXEMPTIONS in test/schema-bootstrap-coverage.test.ts with a ` +
      `brief rationale comment.`,
    );
  }
});

test('extractAddedColumnsFromMigrations sanity-checks against known migration column additions', async () => {
  // Lightweight sanity test that the helper extracts the columns we expect
  // for a few well-known v34 / v60 / v61 migrations. Catches regex
  // regressions in the helper itself.
  const { extractAddedColumnsFromMigrations } = await import('./helpers/extract-added-columns.ts');
  const refs = extractAddedColumnsFromMigrations();
  const has = (table: string, column: string) =>
    refs.some(r => r.table === table && r.column === column);
  // v34 sources.archived* (the codex C1 case)
  expect(has('sources', 'archived')).toBe(true);
  expect(has('sources', 'archived_at')).toBe(true);
  expect(has('sources', 'archive_expires_at')).toBe(true);
  // v60+v61 oauth_clients.*
  expect(has('oauth_clients', 'source_id')).toBe(true);
  expect(has('oauth_clients', 'federated_read')).toBe(true);
  // v18 files.*
  expect(has('files', 'source_id')).toBe(true);
  expect(has('files', 'page_id')).toBe(true);
});

test('extractAlterAddColumnsFromSql handles representative migration SQL shapes', async () => {
  const { __internal } = await import('./helpers/extract-added-columns.ts');
  const fn = __internal.extractAlterAddColumnsFromSql;

  // Standard shape (with IF NOT EXISTS)
  expect(fn('ALTER TABLE sources ADD COLUMN IF NOT EXISTS archived BOOLEAN')).toEqual([
    { table: 'sources', column: 'archived' },
  ]);
  // No IF NOT EXISTS (older migrations)
  expect(fn('ALTER TABLE pages ADD COLUMN deleted_at TIMESTAMPTZ;')).toEqual([
    { table: 'pages', column: 'deleted_at' },
  ]);
  // Multi-statement, mixed
  expect(fn(`
    CREATE INDEX foo ON bar(x);
    ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS source_id TEXT REFERENCES sources(id);
    ALTER TABLE oauth_clients ADD COLUMN IF NOT EXISTS federated_read TEXT[] NOT NULL DEFAULT '{}';
    UPDATE oauth_clients SET source_id = 'default';
  `)).toEqual([
    { table: 'oauth_clients', column: 'source_id' },
    { table: 'oauth_clients', column: 'federated_read' },
  ]);
  // Quoted identifiers
  expect(fn('ALTER TABLE "pages" ADD COLUMN "effective_date" TIMESTAMPTZ')).toEqual([
    { table: 'pages', column: 'effective_date' },
  ]);
  // ALTER TABLE IF EXISTS / ONLY variants
  expect(fn('ALTER TABLE IF EXISTS ONLY content_chunks ADD COLUMN language TEXT')).toEqual([
    { table: 'content_chunks', column: 'language' },
  ]);
});

// ─────────────────────────────────────────────────────────────────
// v0.46.26 private-queue guard symmetry — Postgres half (#4332).
// The PGLite bootstrap is exercised live above (strip → bootstrap →
// assert), but PostgresEngine.applyForwardReferenceBootstrap only runs
// against real Postgres (test/e2e/postgres-bootstrap.test.ts, DATABASE_URL-
// gated). Before this pin, deleting the entire Postgres private-queue
// bootstrap block broke zero locally-runnable tests. This source-text
// assertion is the local half of the guard; the e2e file is the live half.
// ─────────────────────────────────────────────────────────────────

test('postgres bootstrap carries the private-queue and authority ALTERs and probes (PGLite symmetry)', async () => {
  // #4477 peeled the Postgres forward-reference bootstrap out of the
  // postgres-engine.ts façade; E1 merged it with the PGLite copy into
  // engine-sql/bootstrap.ts. The guard follows the block to its current home.
  const engineSrc = postgresBootstrapSource();
  const normalized = engineSrc.replace(/\s+/g, ' ');

  // The exact three ALTERs the PGLite bootstrap applies — same statements,
  // same types, same FK semantics — must exist verbatim in the Postgres
  // bootstrap (modulo whitespace).
  for (const stmt of [
    'ALTER TABLE minion_jobs ADD COLUMN IF NOT EXISTS private_queue_owner_job_id INTEGER REFERENCES minion_jobs(id) ON DELETE SET NULL;',
    'ALTER TABLE minion_jobs ADD COLUMN IF NOT EXISTS private_queue_owner_token TEXT;',
    'ALTER TABLE minion_jobs ADD COLUMN IF NOT EXISTS private_queue_lease_until TIMESTAMPTZ;',
    'ALTER TABLE minion_jobs ADD COLUMN IF NOT EXISTS submission_authority JSONB;',
    'ALTER TABLE minion_jobs ADD COLUMN IF NOT EXISTS claim_generation BIGINT NOT NULL DEFAULT 0;',
  ]) {
    expect(normalized).toContain(stmt);
  }

  // The token probe (749a7dcb) is load-bearing: neither blob index references
  // private_queue_owner_token, so a token-only-missing brain (partial
  // upgrade) is repairable ONLY through this probe triggering the ALTER
  // block. The owner/lease probes ride the same information_schema query.
  expect(normalized).toContain('minion_jobs_pq_token_exists');
  expect(normalized).toContain('minion_jobs_pq_owner_exists');
  expect(normalized).toContain('minion_jobs_pq_lease_exists');
  expect(normalized).toContain('minion_jobs_submission_authority_exists');
  expect(normalized).toContain('minion_jobs_claim_generation_exists');

  // The structural extractor sees the same three ALTERs (keeps this guard
  // aligned with the parser-based coverage machinery above).
  const pgBootstrapAdds = parseAlterAddColumns(engineSrc);
  for (const column of ['private_queue_owner_job_id', 'private_queue_owner_token', 'private_queue_lease_until', 'submission_authority', 'claim_generation']) {
    expect(pgBootstrapAdds).toContainEqual({ table: 'minion_jobs', column });
  }
});

// ─────────────────────────────────────────────────────────────────
// #4657 class closure — the POSTGRES-blob half of the A2 static check.
// The A2 test above parses PGLITE_SCHEMA_SQL only, and the Postgres e2e pin
// (test/e2e/postgres-bootstrap.test.ts) is DATABASE_URL-gated — so a
// Postgres-blob-only CREATE INDEX forward reference
// (dream_verdicts.expires_at, #4657 — 4th recurrence of the
// #2537/#2703/#4477 class) broke zero locally-runnable tests. This gate is
// the locally-runnable Postgres half: every column referenced by a
// CREATE INDEX in the embedded Postgres blob (SCHEMA_SQL, generated from
// src/schema.sql) must be covered by CREATE-TABLE-presence-and-not-
// migration-added, or by an ALTER/CREATE TABLE in the Postgres bootstrap
// (src/core/engine-sql/bootstrap.ts, the whole file).
//
// Honest scope: CREATE INDEX column references only, on both schema blobs
// (the PGLite half is the A2 test above). Forward references through
// constraints, views, or trigger bodies are NOT parsed here — see the
// "Schema-bootstrap coverage follow-ups" entry in TODOS.md.
// ─────────────────────────────────────────────────────────────────

const POSTGRES_INDEX_REF_EXEMPTIONS = new Set<string>([
  // (empty — every current Postgres-blob CREATE INDEX forward reference has
  // a bootstrap probe. Add `table.column` entries here ONLY with a rationale
  // proving the reference cannot wedge a pre-existing brain.)
]);

test('every CREATE INDEX column in the Postgres SCHEMA_SQL blob is covered by CREATE TABLE or the Postgres bootstrap (#4657 class closure)', async () => {
  const { SCHEMA_SQL } = await import('../src/core/schema-embedded.generated.ts');
  const { extractAddedColumnsFromMigrations } = await import('./helpers/extract-added-columns.ts');

  const bootstrapSrc = postgresBootstrapSource();

  const tableColumns = parseBaseTableColumns(SCHEMA_SQL);
  const indexRefs = parseIndexColumnReferences(SCHEMA_SQL);
  const bootstrapAdds = parseAlterAddColumns(bootstrapSrc);
  // The bootstrap's inline `CREATE TABLE IF NOT EXISTS sources (...)` counts
  // as coverage too (same treatment as the PGLite column-only check).
  const bootstrapCreateTableCols = parseBaseTableColumns(bootstrapSrc);
  const migrationAddedKeys = new Set(
    extractAddedColumnsFromMigrations().map(a => `${a.table}.${a.column}`),
  );

  const basePredicate = buildIndexRefCoveragePredicate(tableColumns, bootstrapAdds, migrationAddedKeys);
  const covered = (table: string, column: string): boolean => {
    if (POSTGRES_INDEX_REF_EXEMPTIONS.has(`${table}.${column}`)) return true;
    if (basePredicate(table, column)) return true;
    // Bootstrap's inline CREATE TABLE counts ONLY for columns no migration
    // also adds — a migration-added column proves pre-existing tables can
    // lack it, and CREATE TABLE IF NOT EXISTS no-ops on those brains (the
    // exact v121 mask, which would otherwise re-enter through this channel).
    if (migrationAddedKeys.has(`${table}.${column}`)) return false;
    const bootCols = bootstrapCreateTableCols.get(table);
    return Boolean(bootCols && bootCols.has(column));
  };

  // Direct pin of the #4657 incident: migration-added, Postgres-blob-indexed,
  // and now bootstrap-covered.
  expect(migrationAddedKeys.has('dream_verdicts.expires_at')).toBe(true);
  expect(indexRefs.some(r => r.table === 'dream_verdicts' && r.column === 'expires_at')).toBe(true);
  expect(bootstrapAdds).toContainEqual({ table: 'dream_verdicts', column: 'expires_at' });
  expect(covered('dream_verdicts', 'expires_at')).toBe(true);

  // The contract: every Postgres-blob index column reference must be covered.
  const uncovered: Array<{ table: string; column: string }> = [];
  for (const ref of indexRefs) {
    if (!covered(ref.table, ref.column)) uncovered.push(ref);
  }

  if (uncovered.length > 0) {
    const list = [...new Set(uncovered.map(u => `  ${u.table}.${u.column}`))].join('\n');
    throw new Error(
      `The Postgres schema blob (src/schema.sql) has CREATE INDEX column reference(s) ` +
      `that are not safely covered (in the CREATE TABLE body AND not migration-added, ` +
      `or added by the Postgres forward-reference bootstrap):\n${list}\n\n` +
      `A column that is BOTH in the blob's CREATE TABLE AND added by a migration is a ` +
      `forward reference for pre-existing brains — CREATE TABLE IF NOT EXISTS no-ops on ` +
      `them, so the blob's CREATE INDEX wedges initSchema before runMigrations can help ` +
      `(the #4657 / v121 wedge class).\n` +
      `Fix: add a probe + column-only ALTER in ` +
      `src/core/engine-sql/bootstrap.ts (the migration stays the ` +
      `source of truth for backfill/constraints/indexes), or add an exemption with a ` +
      `rationale to POSTGRES_INDEX_REF_EXEMPTIONS.`,
    );
  }
}, 30000);

test('postgres bootstrap carries the dream_verdicts.expires_at probe + ALTER (#4657 guard symmetry)', async () => {
  // Local half of the #4657 pin (the e2e pre-v143 convergence case is the
  // DATABASE_URL-gated live half). Deleting the bootstrap block must break
  // a locally-runnable test.
  const normalized = postgresBootstrapSource().replace(/\s+/g, ' ');
  expect(normalized).toContain('dream_verdicts_expires_at_exists');
  expect(normalized).toContain('ALTER TABLE dream_verdicts ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ;');
  // The DEFAULT must be a SEPARATE statement (a one-statement ADD COLUMN
  // DEFAULT would fast-default EXISTING rows and destroy v143's
  // judged_at-derived backfill).
  expect(normalized).toContain("ALTER TABLE dream_verdicts ALTER COLUMN expires_at SET DEFAULT (now() + interval '30 days');");
  // Pin the WIRING, not just the strings: the flag must gate the early
  // return AND the ALTER block. A regression that keeps both strings but
  // drops the conjunction (or gates the ALTER on the wrong flag) would
  // otherwise stay green locally and only fail on the DATABASE_URL lane.
  expect(normalized).toContain('&& !needsDreamVerdictsExpiresAt');
  expect(normalized).toContain('if (needsDreamVerdictsExpiresAt)');
});

test('the PGLite half does not count DDL only the Postgres blob needs (dialect-only regions)', () => {
  // E1 put both engines' bootstrap in one file. PGLite never probes or ALTERs
  // dream_verdicts (dialect hook), so its coverage checks must not see that
  // ALTER either; the Postgres half must.
  const pgAdds = parseAlterAddColumns(postgresBootstrapSource());
  const pgliteAdds = parseAlterAddColumns(pgliteBootstrapSource());
  expect(pgAdds).toContainEqual({ table: 'dream_verdicts', column: 'expires_at' });
  expect(pgliteAdds).not.toContainEqual({ table: 'dream_verdicts', column: 'expires_at' });
  expect(pgAdds.length - pgliteAdds.length).toBe(1);
});

test('planted-bug: simulated unprovided column produces a clear failure message', async () => {
  // Negative case — regression guard. If the contract test silently passes
  // on uncovered columns, the gate is fake. This test plants a fake column
  // in a fake SQL string and verifies the helper extracts it (proving the
  // gate would catch it in the real contract test).
  const { __internal } = await import('./helpers/extract-added-columns.ts');
  const fn = __internal.extractAlterAddColumnsFromSql;
  const planted = fn('ALTER TABLE pages ADD COLUMN IF NOT EXISTS planted_test_col TEXT');
  expect(planted).toEqual([{ table: 'pages', column: 'planted_test_col' }]);
});
