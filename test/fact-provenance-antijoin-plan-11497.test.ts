/**
 * #11497 (GST-6282): prevent PostgreSQL pulled-up anti-join misplans in
 * `quarantinedProvenanceFilterFragment` (`pages qp`) and
 * `deletedPageProjectionHiddenSql('facts', ...)` (`pages elig_dp`) under
 * remote non-owner fact lookups, without blanket planner hints (`OFFSET 0`).
 *
 * Reported by @AhsanFazal: when remote non-owner visibility predicates push
 * the outer query's estimated cost into the hundreds of thousands, Postgres's
 * 1% STD_FUZZ_FACTOR startup-cost tiebreak lets pulled-up anti-joins on
 * `pages qp` and `pages elig_dp` pick lower-startup scans
 * (`idx_pages_source_id`, `pages_links_extracted_at_idx`,
 * `pages_deleted_at_purge_idx`, or `Seq Scan`) over `pages_source_slug_key`.
 * Conversely, `OFFSET 0` or an unhashable `= ANY(ARRAY[...])` prevents a
 * hashed SubPlan and causes a ~100x regression on 0-deleted-page brains.
 *
 * Runs on both PGLite and real Postgres (through the e2e twin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { quarantinedProvenanceFilterFragment, buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { deletedPageProjectionHiddenSql, rederiveHiddenSql } from '../src/core/eligibility/sql.ts';
import { poolWhere } from '../src/core/engine-sql/facts-trust.ts';
import { renderFragment } from '../src/core/engine-sql/fragment.ts';
import { engineScopeStore } from '../src/core/engine-scope-store.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { noteSchemaVersion } from '../src/core/migrate-pending.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { testBackends } from './helpers/test-backends.ts';

const SRC_MAIN = 'plan11497-src-01';
const SRC_OTHER = 'plan11497-src-other';
const SRC_OWNER = 'plan11497-src-owner';
const EXTRA_SOURCES = Array.from({ length: 19 }, (_, i) => `plan11497-src-${String(i + 2).padStart(2, '0')}`);
const ALL_NON_OWNER_SOURCES = [SRC_MAIN, ...EXTRA_SOURCES, SRC_OTHER];

// Pre-#11497 SQL shapes for exact semantic-equivalence comparison.
const PRE_11497_QP = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM pages qp WHERE qp.source_id = ${alias}.source_id AND qp.slug = ${alias}.source_markdown_slug AND NOT NOT (COALESCE(qp.frontmatter, '{}'::jsonb) ? 'quarantine'))`;
const PRE_11497_DP = (alias: string) =>
  `NOT EXISTS (SELECT 1 FROM pages elig_dp WHERE elig_dp.source_id = ${alias}.source_id AND elig_dp.slug = ANY(ARRAY[${alias}.source_markdown_slug, ${alias}.entity_slug]) AND elig_dp.deleted_at IS NOT NULL)`;
const PRE_11497_NR = (alias: string) =>
  `(NOT EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'facts' AND elig_nr.derived_id = ${alias}.id::text) AND NOT EXISTS (SELECT 1 FROM pages elig_nrp WHERE elig_nrp.source_id = ${alias}.source_id AND elig_nrp.slug = ANY(ARRAY[${alias}.source_markdown_slug, ${alias}.entity_slug]) AND EXISTS (SELECT 1 FROM needs_rederive elig_nr WHERE elig_nr.derived_table = 'pages' AND elig_nr.derived_id = elig_nrp.id::text)))`;

const NON_OWNER_ACCESS = {
  identity: ['member:alice-example'],
  hidePrivate: true,
  restricted: true,
  owner: false,
  ownerReadsRestricted: false,
  lineage: false,
  satisfiedRuleIds: [],
  folderCoverage: [],
  privateReadableSources: [],
  privateFactSources: [],
  audience: null,
  audienceIdentities: [],
  audienceKindMembers: [],
  actor: null,
  labelledOnly: false,
};

const OWNER_ACCESS = {
  ...NON_OWNER_ACCESS,
  identity: ['member:owner-example'],
  owner: true,
  lineage: true,
  hidePrivate: false,
};

interface PlanNode {
  'Node Type': string;
  'Join Type'?: string;
  'Relation Name'?: string;
  'Alias'?: string;
  'Index Name'?: string;
  'Subplan Name'?: string;
  'Actual Loops'?: number;
  'Actual Rows'?: number;
  'Rows Removed by Filter'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  Plans?: PlanNode[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

function parseExplainRoot(rows: Array<{ 'QUERY PLAN': unknown }>): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (Array.isArray(parsed) ? parsed[0] : parsed).Plan as PlanNode;
}

function assertCleanProvenanceAndDeletedPlans(root: PlanNode, context: string): void {
  const nodes = collectNodes(root);
  const qpNodes = nodes.filter(n => n['Relation Name'] === 'pages' && (n['Alias'] ?? '').startsWith('qp'));
  const dpNodes = nodes.filter(n => n['Relation Name'] === 'pages' && (n['Alias'] ?? '').startsWith('elig_dp'));
  const nrpNodes = nodes.filter(n => n['Relation Name'] === 'pages' && (n['Alias'] ?? '').startsWith('elig_nrp'));

  expect(qpNodes.length, `${context}: expected pages qp node in EXPLAIN`).toBeGreaterThan(0);
  expect(dpNodes.length, `${context}: expected pages elig_dp node in EXPLAIN`).toBeGreaterThan(0);
  expect(nrpNodes.length, `${context}: expected pages elig_nrp node in EXPLAIN`).toBeGreaterThan(0);

  const badIndexes = new Set([
    'idx_pages_source_id',
    'pages_links_extracted_at_idx',
    'idx_pages_source_type',
  ]);

  for (const n of qpNodes) {
    const idx = n['Index Name'] ?? '';
    expect(n['Node Type'], `${context}: qp must not Seq Scan`).not.toBe('Seq Scan');
    expect(badIndexes.has(idx), `${context}: qp chose low-startup source scan ${idx}`).toBe(false);
    if (n['Node Type'] === 'Index Scan' && idx === 'pages_deleted_at_purge_idx') {
      throw new Error(`${context}: qp must not scan pages_deleted_at_purge_idx`);
    }
    if (n['Subplan Name'] && n['Node Type'] === 'Bitmap Heap Scan') {
      expect(n['Actual Loops'] ?? 0, `${context}: hashed qp SubPlan should execute at most once`).toBeLessThanOrEqual(1);
    }
  }

  for (const n of dpNodes) {
    const idx = n['Index Name'] ?? '';
    expect(n['Node Type'], `${context}: elig_dp must not Seq Scan`).not.toBe('Seq Scan');
    expect(badIndexes.has(idx), `${context}: elig_dp chose low-startup source scan ${idx}`).toBe(false);
    if (idx === 'pages_deleted_at_purge_idx') {
      // Scanning pages_deleted_at_purge_idx is only safe as a single-pass hashed SubPlan (loops <= 1),
      // never looped per outer fact (which happens under pulled-up anti-joins or OFFSET 0 / ANY).
      expect(n['Actual Loops'] ?? 0, `${context}: elig_dp looped over pages_deleted_at_purge_idx`).toBeLessThanOrEqual(1);
    }
  }

  for (const n of nrpNodes) {
    const idx = n['Index Name'] ?? '';
    expect(badIndexes.has(idx), `${context}: elig_nrp chose low-startup source scan ${idx}`).toBe(false);
    expect(idx, `${context}: elig_nrp must not scan pages_deleted_at_purge_idx`).not.toBe('pages_deleted_at_purge_idx');
    if (n['Node Type'] === 'Seq Scan' && (n['Actual Loops'] ?? 0) > 1) {
      throw new Error(`${context}: elig_nrp repeated Seq Scan (loops=${n['Actual Loops']})`);
    }
  }
}

for (const backend of testBackends()) describe(`fact provenance and deleted-page anti-join plans #11497 (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 1024;
  let embType = 'halfvec';
  const semFactIds: Record<string, number> = {};

  beforeAll(async () => {
    if (backend === 'postgres') {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      engine = getEngine();
    } else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
    }
    noteSchemaVersion(engine, LATEST_VERSION);

    const embInfo = await readFactsEmbeddingDim(engine);
    dims = embInfo.dims ?? 1024;
    const [colInfo] = await engine.executeRaw<{ typname: string }>(
      `SELECT t.typname FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
       WHERE a.attrelid = to_regclass('facts') AND a.attname = 'embedding' AND NOT a.attisdropped`,
    );
    embType = colInfo?.typname ?? 'halfvec';

    // Seed sources (21 normal sources + 1 owner_only source to trigger full non-owner policy guards)
    for (const id of ALL_NON_OWNER_SOURCES) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    }
    await engine.executeRaw(
      `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only":"true"}'::jsonb)
       ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`,
      [SRC_OWNER],
    );

    // Seed semantic-matrix pages in SRC_MAIN and SRC_OTHER
    const qMarker = JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') });
    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, deleted_at) VALUES
        ('people/alice-live',        $1, 'person', 'Alice Live',        'body', '{"visibility":"world"}'::jsonb, NULL),
        ('people/bob-deleted',       $1, 'person', 'Bob Deleted',       'body', '{"visibility":"world"}'::jsonb, now() - interval '1 hour'),
        ('people/carol-private',     $1, 'person', 'Carol Private',     'body', '{"visibility":"private"}'::jsonb, NULL),
        ('notes/prov-live',          $1, 'note',   'Prov Live',         'body', '{}'::jsonb, NULL),
        ('notes/prov-empty-fm',      $1, 'note',   'Prov Empty FM',     'body', '{}'::jsonb, NULL),
        ('notes/prov-deleted',       $1, 'note',   'Prov Deleted',      'body', '{}'::jsonb, now() - interval '2 hours'),
        ('notes/prov-quarantined',   $1, 'note',   'Prov Quarantined',  'body', $3::text::jsonb, NULL),
        ('notes/prov-quar-deleted',  $1, 'note',   'Prov Quar Deleted', 'body', $3::text::jsonb, now() - interval '3 hours'),
        ('notes/prov-private',       $1, 'note',   'Prov Private',      'body', '{"visibility":"private"}'::jsonb, NULL),
        ('people/alice-live',        $2, 'person', 'Alice Other Del',   'body', '{}'::jsonb, now() - interval '1 hour'),
        ('notes/prov-live',          $2, 'note',   'Prov Other Quar',   'body', $3::text::jsonb, NULL)
    `, [SRC_MAIN, SRC_OTHER, qMarker]);

    // Seed semantic-matrix facts covering all 5 (source_markdown_slug, entity_slug) NULL/equality combinations,
    // quarantine, soft-delete, soft-deleted quarantine, cross-source isolation, and owner vs non-owner visibility.
    const matrix: Array<[string, string, string | null, string | null, string, string]> = [
      ['null_null',            SRC_MAIN,  null,                      null,                   'world',   'Matrix fact null/null'],
      ['null_live_ent',        SRC_MAIN,  null,                      'people/alice-live',    'world',   'Matrix fact null/live entity'],
      ['null_del_ent',         SRC_MAIN,  null,                      'people/bob-deleted',   'world',   'Matrix fact null/deleted entity'],
      ['live_null',            SRC_MAIN,  'notes/prov-live',         null,                   'world',   'Matrix fact live prov/null'],
      ['del_null',             SRC_MAIN,  'notes/prov-deleted',      null,                   'world',   'Matrix fact deleted prov/null'],
      ['same_live',            SRC_MAIN,  'people/alice-live',       'people/alice-live',    'world',   'Matrix fact same live slug'],
      ['same_del',             SRC_MAIN,  'people/bob-deleted',      'people/bob-deleted',   'world',   'Matrix fact same deleted slug'],
      ['live_live_distinct',   SRC_MAIN,  'notes/prov-live',         'people/alice-live',    'world',   'Matrix fact live/live distinct'],
      ['empty_fm_live',        SRC_MAIN,  'notes/prov-empty-fm',     'people/alice-live',    'world',   'Matrix fact empty frontmatter'],
      ['live_del_ent',         SRC_MAIN,  'notes/prov-live',         'people/bob-deleted',   'world',   'Matrix fact live prov/deleted entity'],
      ['del_live_ent',         SRC_MAIN,  'notes/prov-deleted',      'people/alice-live',    'world',   'Matrix fact deleted prov/live entity'],
      ['quar_live_ent',        SRC_MAIN,  'notes/prov-quarantined',  'people/alice-live',    'world',   'Matrix fact quarantined live prov'],
      ['quar_del_ent',         SRC_MAIN,  'notes/prov-quar-deleted', 'people/alice-live',    'world',   'Matrix fact quarantined deleted prov'],
      ['priv_fact_world_page', SRC_MAIN,  'notes/prov-live',         'people/alice-live',    'private', 'Matrix private fact on world page'],
      ['world_fact_priv_prov', SRC_MAIN,  'notes/prov-private',      'people/alice-live',    'world',   'Matrix world fact on private prov'],
      ['world_fact_priv_ent',  SRC_MAIN,  'notes/prov-live',         'people/carol-private', 'world',   'Matrix world fact on private entity'],
      ['other_src_del_ent',    SRC_OTHER, 'notes/prov-live',         'people/alice-live',    'world',   'Matrix other source quarantined+deleted'],
    ];

    for (const [key, src, sms, ent, vis, text] of matrix) {
      const [row] = await engine.executeRaw<{ id: number | string }>(
        `INSERT INTO facts (source_id, source_markdown_slug, entity_slug, visibility, fact, kind, source, dimension, value, confidence)
         VALUES ($1, $2, $3, $4, $5, 'fact', 'notes', 'role', $6, 0.9) RETURNING id`,
        [src, sms, ent, vis, text, key],
      );
      semFactIds[key] = Number(row.id);
    }

    // Seed synthetic scale fixture in SRC_MAIN (plus small pages in extra sources)
    // so pages_source_slug_key has higher B-tree startup cost than idx_pages_source_id
    // and pages_deleted_at_purge_idx — reproducing the exact PG16/17 anti-join trap.
    const bulkPages = backend === 'postgres' ? 12_000 : 2_000;
    const bulkFacts = backend === 'postgres' ? 6_000 : 1_000;

    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter, deleted_at, links_extracted_at)
      SELECT
        CASE
          WHEN g <= 200 THEN 'people/synthetic-entity-profile-record-slug-padding-' || lpad(g::text, 5, '0')
          ELSE 'notes/synthetic-archive-document-entry-slug-padding-' || lpad(g::text, 5, '0')
        END,
        $1,
        CASE WHEN g <= 200 THEN 'person' ELSE 'note' END,
        'Synthetic Page ' || g,
        repeat('synthetic body text segment ', 25),
        CASE
          WHEN g BETWEEN 201 AND 206 THEN $2::text::jsonb
          WHEN g BETWEEN 207 AND 400 THEN '{"visibility":"private"}'::jsonb
          ELSE '{"visibility":"world"}'::jsonb
        END,
        CASE WHEN g > $3 THEN now() - interval '6 hours' ELSE NULL END,
        now()
      FROM generate_series(1, $4) g
    `, [SRC_MAIN, qMarker, Math.floor(bulkPages * 0.78), bulkPages]);

    await engine.executeRaw(`
      INSERT INTO pages (slug, source_id, type, title, compiled_truth, frontmatter)
      SELECT
        'notes/side-page-' || lpad(g::text, 4, '0'),
        s.src,
        'note',
        'Side ' || g,
        'side body',
        '{"visibility":"world"}'::jsonb
      FROM unnest($1::text[]) AS s(src)
      CROSS JOIN generate_series(1, 25) g
    `, [EXTRA_SOURCES]);

    const v1 = '[' + Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)).join(',') + ']';
    const v2 = '[' + Array.from({ length: dims }, (_, i) => (i === 1 ? 1 : 0)).join(',') + ']';
    const cast = embType === 'halfvec' ? '::halfvec' : '::vector';

    await engine.executeRaw(`
      INSERT INTO facts (source_id, source_markdown_slug, entity_slug, visibility, fact, kind, source, embedding, embedding_model, embedded_text_hash, embedded_at)
      SELECT
        $1,
        CASE
          WHEN g % 25 = 0 THEN NULL
          ELSE 'notes/synthetic-archive-document-entry-slug-padding-' || lpad((201 + (g % ($2 - 201)))::text, 5, '0')
        END,
        CASE
          WHEN g % 17 = 0 THEN 'acme-unbacked-key-' || (g % 20)
          ELSE 'people/synthetic-entity-profile-record-slug-padding-' || lpad((1 + (g % 200))::text, 5, '0')
        END,
        'world',
        'Synthetic quarterly roadmap milestone ' || g,
        'fact',
        'notes',
        CASE WHEN g % 3 = 0 THEN ($3::text)${cast} ELSE ($4::text)${cast} END,
        'synthetic-embed',
        md5('f-' || g),
        now()
      FROM generate_series(1, $5) g
    `, [SRC_MAIN, bulkPages, v1, v2, bulkFacts]);

    await engine.executeRaw('ANALYZE sources');
    await engine.executeRaw('ANALYZE pages');
    await engine.executeRaw('ANALYZE facts');
  }, 120_000);

  afterAll(async () => {
    if (backend === 'postgres') {
      const { teardownDB } = await import('./e2e/helpers.ts');
      const seededSources = [...ALL_NON_OWNER_SOURCES, SRC_OWNER];
      try {
        if (engine) {
          await engine.executeRaw('DELETE FROM facts WHERE source_id = ANY($1::text[])', [seededSources]);
          await engine.executeRaw('DELETE FROM pages WHERE source_id = ANY($1::text[])', [seededSources]);
          await engine.executeRaw('DELETE FROM sources WHERE id = ANY($1::text[])', [seededSources]);
          await engine.executeRaw(`DO $cleanup_owner_only$ BEGIN
            IF pg_catalog.to_regclass('public.owner_only_marks') IS NOT NULL THEN
              TRUNCATE public.owner_only_marks;
              COMMENT ON TABLE public.owner_only_marks IS NULL;
            END IF;
          END $cleanup_owner_only$`);
        }
      } finally {
        await teardownDB();
      }
    } else {
      await engine?.disconnect();
    }
  });

  test('quarantinedProvenanceFilterFragment preserves exact semantics, negation (freshness.ts), soft-deleted quarantine, and cross-source isolation', async () => {
    const ids = Object.values(semFactIds);
    const rows = await engine.executeRaw<{
      id: number | string;
      new_keep: boolean;
      old_keep: boolean;
      new_neg: boolean;
      old_neg: boolean;
    }>(`
      SELECT f.id,
        ${quarantinedProvenanceFilterFragment('f')} AS new_keep,
        ${PRE_11497_QP('f')} AS old_keep,
        (f.id IS NOT NULL AND NOT ${quarantinedProvenanceFilterFragment('f')}) AS new_neg,
        (f.id IS NOT NULL AND NOT ${PRE_11497_QP('f')}) AS old_neg
      FROM facts f
      WHERE f.id = ANY($1::bigint[])
      ORDER BY f.id
    `, [ids]);

    expect(rows.length).toBe(ids.length);
    const byId = new Map(rows.map(r => [Number(r.id), r]));
    for (const r of rows) {
      expect(typeof r.new_keep).toBe('boolean');
      expect(typeof r.new_neg).toBe('boolean');
      expect(r.new_keep).toBe(r.old_keep);
      expect(r.new_neg).toBe(r.old_neg);
    }

    // Quarantined live AND quarantined soft-deleted provenance pages are hidden (negated = true)
    expect(byId.get(semFactIds.quar_live_ent)!.new_keep).toBe(false);
    expect(byId.get(semFactIds.quar_live_ent)!.new_neg).toBe(true);
    expect(byId.get(semFactIds.quar_del_ent)!.new_keep).toBe(false);
    expect(byId.get(semFactIds.quar_del_ent)!.new_neg).toBe(true);
    // Other source's quarantined notes/prov-live hides SRC_OTHER's fact, NOT SRC_MAIN's fact
    expect(byId.get(semFactIds.other_src_del_ent)!.new_keep).toBe(false);
    expect(byId.get(semFactIds.live_live_distinct)!.new_keep).toBe(true);
    expect(byId.get(semFactIds.empty_fm_live)!.new_keep).toBe(true);
    expect(byId.get(semFactIds.null_null)!.new_keep).toBe(true);

    // Unmatched LEFT JOIN facts f (as in src/core/questions/freshness.ts:225) stays strictly false, never NULL
    const [leftJoinRow] = await engine.executeRaw<{ new_neg: boolean; old_neg: boolean }>(`
      SELECT
        (f.id IS NOT NULL AND NOT ${quarantinedProvenanceFilterFragment('f')}) AS new_neg,
        (f.id IS NOT NULL AND NOT ${PRE_11497_QP('f')}) AS old_neg
      FROM (SELECT 1 AS k) dummy
      LEFT JOIN facts f ON false
    `);
    expect(leftJoinRow.new_neg).toBe(false);
    expect(leftJoinRow.new_neg).toBe(leftJoinRow.old_neg);
  });

  test('deletedPageProjectionHiddenSql(facts) preserves exact 2-valued boolean semantics across all NULL/equality shapes and AS live (value/card.ts)', async () => {
    const ids = Object.values(semFactIds);
    const rows = await engine.executeRaw<{
      id: number | string;
      new_live: boolean;
      old_live: boolean;
    }>(`
      SELECT f.id,
        ${deletedPageProjectionHiddenSql('facts', 'f')} AS new_live,
        ${PRE_11497_DP('f')} AS old_live
      FROM facts f
      WHERE f.id = ANY($1::bigint[])
      ORDER BY f.id
    `, [ids]);

    expect(rows.length).toBe(ids.length);
    const byId = new Map(rows.map(r => [Number(r.id), r]));
    for (const r of rows) {
      expect(typeof r.new_live).toBe('boolean');
      expect(r.new_live).toBe(r.old_live);
    }

    // Explicitly verify every NULL / equality / deletion / cross-source combination
    expect(byId.get(semFactIds.null_null)!.new_live).toBe(true);
    expect(byId.get(semFactIds.null_live_ent)!.new_live).toBe(true);
    expect(byId.get(semFactIds.null_del_ent)!.new_live).toBe(false);
    expect(byId.get(semFactIds.live_null)!.new_live).toBe(true);
    expect(byId.get(semFactIds.del_null)!.new_live).toBe(false);
    expect(byId.get(semFactIds.same_live)!.new_live).toBe(true);
    expect(byId.get(semFactIds.same_del)!.new_live).toBe(false);
    expect(byId.get(semFactIds.live_live_distinct)!.new_live).toBe(true);
    expect(byId.get(semFactIds.live_del_ent)!.new_live).toBe(false);
    expect(byId.get(semFactIds.del_live_ent)!.new_live).toBe(false);
    expect(byId.get(semFactIds.quar_live_ent)!.new_live).toBe(true);
    expect(byId.get(semFactIds.quar_del_ent)!.new_live).toBe(false);
    // Cross-source: people/alice-live is deleted in SRC_OTHER, live in SRC_MAIN
    expect(byId.get(semFactIds.other_src_del_ent)!.new_live).toBe(false);
    expect(byId.get(semFactIds.same_live)!.new_live).toBe(true);
  });

  test('owner, non-owner, and local fact lookups return identical rows and ordering as pre-fix SQL', async () => {
    const ids = Object.values(semFactIds);
    const newQp = quarantinedProvenanceFilterFragment('f');
    const newDp = deletedPageProjectionHiddenSql('facts', 'f');
    const oldQp = PRE_11497_QP('f');
    const oldDp = PRE_11497_DP('f');

    const checkCaller = async (
      label: string,
      access: typeof NON_OWNER_ACCESS | typeof OWNER_ACCESS | null,
      scope: { sourceIds: string[]; worldOnly: boolean; excludePrivate: boolean },
      mustInclude: number[],
      mustExclude: number[],
    ) => {
      const run = async () => {
        const pw = renderFragment(poolWhere(scope, undefined));
        const newSql = `SELECT f.id FROM facts f WHERE ${pw.text} AND f.id = ANY($${pw.params.length + 1}::bigint[]) ORDER BY f.id ASC`;
        const oldSql = newSql.replaceAll(newQp, oldQp).replaceAll(newDp, oldDp);
        const newRows = (await engine.executeRaw<{ id: number | string }>(newSql, [...pw.params, ids])).map(r => Number(r.id));
        const oldRows = (await engine.executeRaw<{ id: number | string }>(oldSql, [...pw.params, ids])).map(r => Number(r.id));
        expect(newRows, `${label}: result/order parity with pre-fix SQL`).toEqual(oldRows);
        for (const id of mustInclude) expect(newRows, `${label}: must include ${id}`).toContain(id);
        for (const id of mustExclude) expect(newRows, `${label}: must exclude ${id}`).not.toContain(id);
      };
      await engineScopeStore.run(engine, async () => {
        if (access) await withCallerAccess(access as never, run);
        else await run();
      });
    };

    // 1. Remote non-owner restricted caller: world-only, hides private, deleted, quarantined
    await checkCaller(
      'remote-nonowner',
      NON_OWNER_ACCESS,
      { sourceIds: [SRC_MAIN, SRC_OTHER], worldOnly: true, excludePrivate: true },
      [semFactIds.null_null, semFactIds.null_live_ent, semFactIds.live_null, semFactIds.same_live, semFactIds.live_live_distinct, semFactIds.empty_fm_live],
      [
        semFactIds.null_del_ent, semFactIds.del_null, semFactIds.same_del, semFactIds.live_del_ent, semFactIds.del_live_ent,
        semFactIds.quar_live_ent, semFactIds.quar_del_ent,
        semFactIds.priv_fact_world_page, semFactIds.world_fact_priv_prov, semFactIds.world_fact_priv_ent,
        semFactIds.other_src_del_ent,
      ],
    );

    // 2. Remote owner caller: sees private facts/pages, still hides deleted and quarantined
    await checkCaller(
      'remote-owner',
      OWNER_ACCESS,
      { sourceIds: [SRC_MAIN, SRC_OTHER], worldOnly: false, excludePrivate: true },
      [semFactIds.same_live, semFactIds.priv_fact_world_page, semFactIds.world_fact_priv_prov, semFactIds.world_fact_priv_ent],
      [semFactIds.null_del_ent, semFactIds.del_null, semFactIds.same_del, semFactIds.quar_live_ent, semFactIds.quar_del_ent, semFactIds.other_src_del_ent],
    );

    // 3. Local CLI caller: sees private facts/pages, still hides deleted and quarantined
    await checkCaller(
      'local-cli',
      null,
      { sourceIds: [SRC_MAIN, SRC_OTHER], worldOnly: false, excludePrivate: false },
      [semFactIds.same_live, semFactIds.priv_fact_world_page, semFactIds.world_fact_priv_prov, semFactIds.world_fact_priv_ent],
      [semFactIds.null_del_ent, semFactIds.del_null, semFactIds.same_del, semFactIds.quar_live_ent, semFactIds.quar_del_ent, semFactIds.other_src_del_ent],
    );

    // 4. Engine methods using deletedPageProjectionHiddenSql directly (listFactsByEntity + getOntology)
    const listed = await engine.listFactsByEntity(SRC_MAIN, 'people/alice-live');
    const listedIds = listed.map(r => Number(r.id));
    expect(listedIds).toContain(semFactIds.same_live);
    expect(listedIds).not.toContain(semFactIds.del_live_ent);

    const onto = await engine.getOntology('people/bob-deleted', { sourceId: SRC_MAIN });
    expect(onto).toEqual([]);
  });

  test('remote non-owner and negative-control query plans avoid pulled-up source/seq/looped-deleted scans', async () => {
    const qVec = '[' + Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)).join(',') + ']';
    const cast = embType === 'halfvec' ? '::halfvec' : '::vector';

    const explainPlan = async (sql: string, params: unknown[], extraGucs: string[] = []): Promise<PlanNode> => {
      return engine.transaction(async (tx) => {
        if (backend === 'postgres') await tx.executeRaw('SET LOCAL jit = off');
        for (const guc of extraGucs) await tx.executeRaw(guc);
        const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
        return parseExplainRoot(rows);
      });
    };

    await engineScopeStore.run(engine, async () => {
      await withCallerAccess(NON_OWNER_ACCESS as never, async () => {
        // 1. Remote non-owner cosine nearest arm (multi-source)
        const pw20 = renderFragment(poolWhere({ sourceIds: [SRC_MAIN, ...EXTRA_SOURCES], worldOnly: true, excludePrivate: true }, undefined));
        const n20 = pw20.params.length;
        const cosSql = `SELECT f.id FROM facts f WHERE ${pw20.text} AND f.embedding IS NOT NULL AND f.embedding_model = $${n20 + 2} ORDER BY f.embedding <=> $${n20 + 1}${cast} LIMIT 50`;
        const cosPlan = await explainPlan(cosSql, [...pw20.params, qVec, 'synthetic-embed']);
        assertCleanProvenanceAndDeletedPlans(cosPlan, `${backend}:nonowner-cosine-20src`);

        // 2. Remote non-owner unbacked-keys probe (the exact shape where qp picked idx_pages_source_id)
        const pw21 = renderFragment(poolWhere({ sourceIds: ALL_NON_OWNER_SOURCES, worldOnly: true, excludePrivate: true }, undefined));
        const n21 = pw21.params.length;
        const bareKeys = Array.from({ length: 15 }, (_, i) => `acme-unbacked-key-${i}`);
        const unbackedSql = `SELECT DISTINCT f.source_id, f.entity_slug FROM facts f WHERE ${pw21.text} AND f.entity_slug = ANY($${n21 + 1}::text[]) AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.entity_slug AND p.deleted_at IS NULL) ORDER BY f.source_id, f.entity_slug LIMIT 8`;
        const unbackedPlan = await explainPlan(unbackedSql, [...pw21.params, bareKeys]);
        assertCleanProvenanceAndDeletedPlans(unbackedPlan, `${backend}:nonowner-unbacked`);

        // 3. Low work_mem negative control (forces fallback from hashed SubPlan to pages_source_slug_key, never bad index)
        const lowMemPlan = await explainPlan(cosSql, [...pw20.params, qVec, 'synthetic-embed'], ["SET LOCAL work_mem = '64kB'"]);
        assertCleanProvenanceAndDeletedPlans(lowMemPlan, `${backend}:nonowner-cosine-workmem64k`);

        // 4. Generic prepared plan negative control (matches prepared-statement reuse after 5 executions)
        const genericPlan = await explainPlan(cosSql, [...pw20.params, qVec, 'synthetic-embed'], ['SET LOCAL plan_cache_mode = force_generic_plan']);
        assertCleanProvenanceAndDeletedPlans(genericPlan, `${backend}:nonowner-cosine-generic`);
      });

      // 5. Negative control: 0 deleted pages across all sources + bulk local count
      //    (catches OFFSET 0 / unhashable ANY loops on qp, elig_dp, and elig_nrp regardless of index!)
      const pwLoc = renderFragment(poolWhere({ sourceIds: [SRC_MAIN], worldOnly: false, excludePrivate: false }, undefined));
      const bulkSql = `SELECT count(*)::int AS cnt FROM facts f WHERE ${pwLoc.text}`;
      await engine.transaction(async (tx) => {
        if (backend === 'postgres') await tx.executeRaw('SET LOCAL jit = off');
        await tx.executeRaw('UPDATE pages SET deleted_at = NULL WHERE deleted_at IS NOT NULL');
        await tx.executeRaw('ANALYZE pages');
        const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${bulkSql}`, pwLoc.params);
        const zeroDelPlan = parseExplainRoot(rows);
        assertCleanProvenanceAndDeletedPlans(zeroDelPlan, `${backend}:zero-deleted-bulk-negative-control`);
        for (const n of collectNodes(zeroDelPlan).filter(
          node => node['Relation Name'] === 'pages' && /^(qp|elig_dp|elig_nrp)/.test(node['Alias'] ?? ''),
        )) {
          expect(
            n['Actual Loops'] ?? 0,
            `${backend}:zero-deleted-bulk-negative-control: ${n['Alias']} (${n['Node Type']} ${n['Index Name'] ?? ''}) must execute at most once`,
          ).toBeLessThanOrEqual(1);
        }
        throw new Error('__ROLLBACK_ZERO_DEL__');
      }).catch((err: unknown) => {
        if (!(err instanceof Error) || err.message !== '__ROLLBACK_ZERO_DEL__') throw err;
      });

      // 6. findOntologyConflicts-shaped query (deletedPageProjectionHiddenSql + rederiveHiddenSql without qp):
      //    must never fall into repeated Seq Scans on elig_nrp when needs_rederive is empty.
      const ontoSql = `SELECT f.id FROM facts f WHERE f.source_id = $1 AND ${deletedPageProjectionHiddenSql('facts', 'f')} AND ${rederiveHiddenSql('facts', 'f')}`;
      const ontoPlan = await explainPlan(ontoSql, [SRC_MAIN]);
      const ontoNrpNodes = collectNodes(ontoPlan).filter(
        node => node['Relation Name'] === 'pages' && (node['Alias'] ?? '').startsWith('elig_nrp'),
      );
      expect(ontoNrpNodes.length, `${backend}:ontology-empty-rederive: expected pages elig_nrp node in EXPLAIN`).toBeGreaterThan(0);
      for (const n of ontoNrpNodes) {
        if (n['Node Type'] === 'Seq Scan' && (n['Actual Loops'] ?? 0) > 1) {
          throw new Error(`${backend}:ontology-empty-rederive: elig_nrp repeated Seq Scan (loops=${n['Actual Loops']})`);
        }
        expect(n['Actual Loops'] ?? 0, `${backend}:ontology-empty-rederive: elig_nrp should short-circuit when needs_rederive is empty`).toBe(0);
      }
    });
  }, 60_000);

  test('rederiveHiddenSql(facts) preserves exact semantics and avoids repeated Seq Scans with non-empty needs_rederive (including non-numeric and >int4 derived_ids)', async () => {
    const ids = Object.values(semFactIds);
    await engine.transaction(async (tx) => {
      if (backend === 'postgres') await tx.executeRaw('SET LOCAL jit = off');
      const pageRows = await tx.executeRaw<{ id: number | string; slug: string }>(
        `SELECT id, slug FROM pages WHERE source_id = $1 AND slug = ANY($2::text[])`,
        [SRC_MAIN, ['people/alice-live', 'notes/prov-live', 'people/bob-deleted']],
      );
      const pageBySlug = new Map(pageRows.map(r => [r.slug, String(r.id)]));
      const aliceId = pageBySlug.get('people/alice-live')!;
      const provId = pageBySlug.get('notes/prov-live')!;
      const bobId = pageBySlug.get('people/bob-deleted')!;

      const nrEntries: Array<[string, string, string]> = [
        ['pages', aliceId, SRC_MAIN],
        ['pages', provId, SRC_MAIN],
        // Leading-zero form of an UNMARKED page (people/bob-deleted) must not spuriously match id::text
        ['pages', `0${bobId}`, SRC_MAIN],
        ['pages', 'not-a-numeric-page-id', SRC_MAIN],
        ['pages', '2147483648', SRC_MAIN],
        ['pages', '9223372036854775807', SRC_MAIN],
        ['pages', '9223372036854775808', SRC_MAIN],
        ['pages', '99999999999999999999', SRC_MAIN],
        ['pages', '-42', SRC_MAIN],
        ['facts', String(semFactIds.null_null), SRC_MAIN],
      ];
      for (const [tbl, did, sid] of nrEntries) {
        await tx.executeRaw(
          `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ($1, $2, $3, 'test-11497') ON CONFLICT (derived_table, derived_id) DO NOTHING`,
          [tbl, did, sid],
        );
      }
      await tx.executeRaw('ANALYZE needs_rederive');

      const semRows = await tx.executeRaw<{ id: number | string; new_ok: boolean; old_ok: boolean }>(`
        SELECT f.id,
          ${rederiveHiddenSql('facts', 'f')} AS new_ok,
          ${PRE_11497_NR('f')} AS old_ok
        FROM facts f
        WHERE f.id = ANY($1::bigint[])
        ORDER BY f.id
      `, [ids]);

      expect(semRows.length).toBe(ids.length);
      const byId = new Map(semRows.map(r => [Number(r.id), r]));
      for (const r of semRows) {
        expect(typeof r.new_ok).toBe('boolean');
        expect(r.new_ok).toBe(r.old_ok);
      }
      // Marked provenance page (notes/prov-live) hides facts with that source_markdown_slug
      expect(byId.get(semFactIds.live_live_distinct)!.new_ok).toBe(false);
      // Marked entity page (people/alice-live) hides facts with that entity_slug even when source_markdown_slug is NULL
      expect(byId.get(semFactIds.null_live_ent)!.new_ok).toBe(false);
      expect(byId.get(semFactIds.same_live)!.new_ok).toBe(false);
      // Direct fact mark hides null_null
      expect(byId.get(semFactIds.null_null)!.new_ok).toBe(false);
      // Unmarked pages in SRC_MAIN (including leading-zero-only bob-deleted) and SRC_OTHER stay visible
      expect(byId.get(semFactIds.null_del_ent)!.new_ok).toBe(true);
      expect(byId.get(semFactIds.other_src_del_ent)!.new_ok).toBe(true);

      // Non-empty needs_rederive plan check under non-owner poolWhere bulk + cosine arm
      const qVec = '[' + Array.from({ length: dims }, (_, i) => (i === 0 ? 1 : 0)).join(',') + ']';
      const cast = embType === 'halfvec' ? '::halfvec' : '::vector';
      await engineScopeStore.run(engine, async () => {
        await withCallerAccess(NON_OWNER_ACCESS as never, async () => {
          const pwBulk = renderFragment(poolWhere({ sourceIds: [SRC_MAIN, ...EXTRA_SOURCES], worldOnly: true, excludePrivate: true }, undefined));
          const bulkPlan = parseExplainRoot(
            await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) SELECT count(*)::int FROM facts f WHERE ${pwBulk.text}`, pwBulk.params),
          );
          assertCleanProvenanceAndDeletedPlans(bulkPlan, `${backend}:nonempty-rederive-bulk`);

          const nBulk = pwBulk.params.length;
          const cosSql = `SELECT f.id FROM facts f WHERE ${pwBulk.text} AND f.embedding IS NOT NULL AND f.embedding_model = $${nBulk + 2} ORDER BY f.embedding <=> $${nBulk + 1}${cast} LIMIT 50`;
          const cosPlan = parseExplainRoot(
            await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${cosSql}`, [...pwBulk.params, qVec, 'synthetic-embed']),
          );
          assertCleanProvenanceAndDeletedPlans(cosPlan, `${backend}:nonempty-rederive-cosine`);
        });
      });

      throw new Error('__ROLLBACK_NR__');
    }).catch((err: unknown) => {
      if (!(err instanceof Error) || err.message !== '__ROLLBACK_NR__') throw err;
    });
  }, 60_000);

});

if (testBackends().includes('postgres')) {
  describe('setupDB owner_only_marks isolation (#11497)', () => {
    afterAll(async () => {
      const { teardownDB } = await import('./e2e/helpers.ts');
      await teardownDB();
    });

    test('setupDB clears owner_only_marks and held table comment after an owner_only source', async () => {
      const { setupDB, getEngine } = await import('./e2e/helpers.ts');
      await setupDB();
      const pg = getEngine();
      await pg.executeRaw(
        `INSERT INTO sources (id, name, config) VALUES ($1, $1, '{"owner_only":"true"}'::jsonb)
         ON CONFLICT (id) DO UPDATE SET config = EXCLUDED.config`,
        ['plan11497-setupdb-poison'],
      );
      await pg.executeRaw(
        `INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', 'poison-1') ON CONFLICT DO NOTHING`,
      );
      await pg.executeRaw(
        `INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', '99999', 'default', 'poison-11497') ON CONFLICT DO NOTHING`,
      );
      const [before] = await pg.executeRaw<{ held: boolean; marks: number; rederive_marks: number }>(
        `SELECT gbrain_owner_only_held() AS held,
                (SELECT count(*)::int FROM owner_only_marks) AS marks,
                (SELECT count(*)::int FROM needs_rederive) AS rederive_marks`,
      );
      expect(before?.held).toBe(true);
      expect(before?.marks).toBeGreaterThanOrEqual(1);
      expect(before?.rederive_marks).toBeGreaterThanOrEqual(1);

      await setupDB();
      const clean = getEngine();
      const [after] = await clean.executeRaw<{ held: boolean; comment: string | null; marks: number; rederive_marks: number; extra_sources: number }>(
        `SELECT gbrain_owner_only_held() AS held,
                pg_catalog.obj_description(pg_catalog.to_regclass('public.owner_only_marks'), 'pg_class') AS comment,
                (SELECT count(*)::int FROM owner_only_marks) AS marks,
                (SELECT count(*)::int FROM needs_rederive) AS rederive_marks,
                (SELECT count(*)::int FROM sources WHERE id <> 'default') AS extra_sources`,
      );
      expect(after).toEqual({ held: false, comment: null, marks: 0, rederive_marks: 0, extra_sources: 0 });
    }, 60_000);
  });
}
