/**
 * #11350: prevent quadratic Merge Anti Join / Nested Loop Join Filter plans when
 * joining `facts` against a small, never-analyzed (or stale-stats) `fact_withdrawals`
 * table in `gbrain embed --stale --facts`, `gbrain doctor --only fact_take_vectors`,
 * and sibling multi-row withdrawal checks.
 *
 * Reported by @PropFunderBrett: on Postgres with ~96k facts and ~39 unanalyzed
 * `fact_withdrawals` rows, the planner merged on `visibility` alone and pushed
 * `w.fact_hash = gbrain_fact_fingerprint*(f.fact)` into Join Filter, recomputing
 * fingerprints once per (fact, withdrawal) pair (>2 min statement_timeout).
 *
 * Runs on both PGLite and real Postgres (through the e2e twin).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { AUDIT_ROW_SOURCES } from '../src/core/facts/audit-sources.ts';
import {
  countStaleFactEmbeddings,
  eligibleFactEmbedding,
  eligibleFactEmbeddingBase,
  notWithdrawnEmbeddingFactSql,
  partiallyEmbeddedFact,
  readOversizedStaleFacts,
  retainedFactEmbeddingBase,
  staleFactEmbedding,
} from '../src/core/facts/embedding-identity.ts';
import { openFactClassSql, openFactsReasonSql } from '../src/core/repair/open-facts.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql, notWithdrawnFactSql } from '../src/core/facts/withdrawal-join-sql.ts';
import { withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { embedStaleFacts } from '../src/core/embed-facts.ts';
import { __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { readFactsEmbeddingDim } from '../src/core/embedding-dim-check.ts';
import { factTakeVectorsEntry } from '../src/commands/doctor/checks/vector-coverage.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { CANDIDATE_FACT_SELECT, CANDIDATE_FACT_WHERE } from '../src/core/people/candidates.ts';
import { endedFactSql } from '../src/core/search/fact-relevance.ts';
import { testBackends } from './helpers/test-backends.ts';

const SOURCE_A = 'withdrawal-11350-a';
const SOURCE_B = 'withdrawal-11350-b';
const MODEL = 'openai:text-embedding-3-small';
const WITHDRAWAL_SUBJECTS = "CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END";

// Pre-#11350 SQL shape: equality on source_id and visibility alongside fact_hash.
const PRE_11350_ELIGIBLE = `f.expired_at IS NULL AND f.superseded_by IS NULL
  AND (f.valid_until IS NULL OR f.valid_until>now())
  AND NOT (f.source = ANY($2::text[]))
  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id
    AND w.visibility=f.visibility AND w.subject = ANY(${WITHDRAWAL_SUBJECTS})
    AND w.fact_hash = gbrain_fact_fingerprint(f.fact))
  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id
    AND w.visibility=f.visibility AND w.subject = ANY(${WITHDRAWAL_SUBJECTS})
    AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))
  AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)
  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id
    AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL)`;

interface PlanNode {
  'Node Type': string;
  'Join Type'?: string;
  'Relation Name'?: string;
  'Merge Cond'?: string;
  'Hash Cond'?: string;
  'Index Cond'?: string;
  'Join Filter'?: string;
  'Filter'?: string;
  'Actual Loops'?: number;
  Plans?: PlanNode[];
}

function collectNodes(node: PlanNode, out: PlanNode[] = []): PlanNode[] {
  out.push(node);
  for (const child of node.Plans ?? []) collectNodes(child, out);
  return out;
}

function parseExplainJson(rows: Array<{ 'QUERY PLAN': unknown }>): PlanNode {
  const raw = rows[0]?.['QUERY PLAN'];
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  return (Array.isArray(parsed) ? parsed[0] : parsed).Plan as PlanNode;
}

function hasVisibilityOrSourceOnlyMergeAntiJoin(root: PlanNode): boolean {
  return collectNodes(root).some(n => {
    if (n['Node Type'] !== 'Merge Join' || n['Join Type'] !== 'Anti') return false;
    const mc = n['Merge Cond'] ?? '';
    const jf = n['Join Filter'] ?? '';
    return !mc.includes('fact_hash') && jf.includes('fact_hash');
  });
}

function hasUnbarricadedFingerprintInFilter(root: PlanNode): boolean {
  // When a LATERAL (OFFSET 0) Result node computes the fingerprints once per fact,
  // Postgres prints the Result Var reference in parenthesized form inside upper nodes
  // (e.g. `w.fact_hash = (gbrain_fact_fingerprint(f.fact))`) while the actual function
  // evaluation runs inside the Result node with Actual Loops <= |facts|. Without the
  // Result barrier, `gbrain_fact_fingerprint` in Join Filter/Filter executes per pair.
  const nodes = collectNodes(root);
  const hasLateralResultBarrier = nodes.some(n => n['Node Type'] === 'Result');
  return nodes.some(n => {
    const jf = n['Join Filter'] ?? '';
    const flt = n['Filter'] ?? '';
    const text = jf + '\n' + flt;
    if (!text.includes('gbrain_fact_fingerprint')) return false;
    if (hasLateralResultBarrier) {
      // Every reference inside Join Filter / Filter must be a parenthesized Result Var
      // reference `(gbrain_fact_fingerprint(_v1)?(f.fact))`, never a bare call.
      const stripped = text.replace(/\(gbrain_fact_fingerprint(?:_v1)?\([^()]*\)\)/g, '');
      return stripped.includes('gbrain_fact_fingerprint');
    }
    return true;
  });
}

for (const backend of testBackends()) describe(`fact_withdrawals anti-join plan safety #11350 (${backend})`, () => {
  let engine: BrainEngine;
  let dims = 0;

  // Deterministic expected counts on SOURCE_A:
  // 2,500 world facts + 40 private facts + 10 member-page facts = 2,550 active facts.
  // Withdrawals installed:
  //   - Claim 2 (v2 hash, subject '*', world) -> excluded
  //   - Claim 4 (v1 hash, subject '*', world) -> excluded
  //   - Claim 6 (v2 hash, matching entity_slug, world) -> excluded
  //   - Claim 8 (v2 hash, OTHER entity_slug, world) -> NOT excluded
  //   - Claim 10 (v1 hash, subject '*', private) -> NOT excluded (fact is world)
  //   - Member claim 1 (v2 hash, subject 'memory/members/alice-example', private) -> excluded
  //   - Member claim 2 (v2 hash, subject '*', private) -> NOT excluded (member page ignores '*')
  // Plus 39 noise withdrawals (all world, '*' and entity slugs) so fact_withdrawals has 46 rows.
  const EXPECTED_SOURCE_A = 2550 - 4;
  const EXPECTED_SOURCE_B = 400;

  async function seedWithdrawals(mode: 'unanalyzed' | 'stale_one_row') {
    await engine.executeRaw('DELETE FROM fact_withdrawals WHERE source_id = ANY($1::text[])', [[SOURCE_A, SOURCE_B]]);
    if (backend === 'postgres') {
      await engine.executeRaw('TRUNCATE fact_withdrawals');
      await engine.executeRaw("DELETE FROM pg_statistic WHERE starelid = 'fact_withdrawals'::regclass");
    }
    if (mode === 'stale_one_row') {
      await engine.executeRaw(
        `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash) VALUES ($1, 'world', '*', md5('noise-0'))`,
        [SOURCE_A],
      );
      await engine.executeRaw('ANALYZE fact_withdrawals');
    }
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
       SELECT $1, 'world', CASE WHEN g % 3 = 0 THEN '*' ELSE 'people/alice-example-' || (g % 20) END, md5('noise-' || g)
         FROM generate_series(1, 39) g ON CONFLICT DO NOTHING`,
      [SOURCE_A],
    );
    await engine.executeRaw(
      `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
       SELECT $1, w.vis, w.subject, w.fp FROM facts f
         CROSS JOIN LATERAL (VALUES
           (f.fact = 'Source A claim 2.', f.visibility, '*', gbrain_fact_fingerprint(f.fact)),
           (f.fact = 'Source A claim 4.', f.visibility, '*', gbrain_fact_fingerprint_v1(f.fact)),
           (f.fact = 'Source A claim 6.', f.visibility, f.entity_slug, gbrain_fact_fingerprint(f.fact)),
           (f.fact = 'Source A claim 8.', f.visibility, 'people/other-example', gbrain_fact_fingerprint(f.fact)),
           (f.fact = 'Source A claim 10.', 'private', '*', gbrain_fact_fingerprint_v1(f.fact)),
           (f.fact = 'Member private claim 1.', 'private', 'memory/members/alice-example', gbrain_fact_fingerprint(f.fact)),
           (f.fact = 'Member private claim 2.', 'private', '*', gbrain_fact_fingerprint(f.fact))
         ) AS w(hit, vis, subject, fp)
        WHERE f.source_id = $1 AND w.hit ON CONFLICT DO NOTHING`,
      [SOURCE_A],
    );
  }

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
    dims = (await readFactsEmbeddingDim(engine)).dims!;
    await engine.setConfig('embedding_model', MODEL);
    await engine.setConfig('embedding_dimensions', String(dims));
    await engine.setConfig('embedding_disabled', 'false');

    for (const id of [SOURCE_A, SOURCE_B]) {
      await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [id]);
    }
    await engine.executeRaw('DELETE FROM facts WHERE source_id = ANY($1::text[])', [[SOURCE_A, SOURCE_B]]);
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility)
       SELECT $1, 'Source A claim ' || g || '.', 'fact', 'notes', 'people/alice-example-' || (g % 25), 'world'
         FROM generate_series(1, 2500) g`,
      [SOURCE_A],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility)
       SELECT $1, 'Source A private claim ' || g || '.', 'fact', 'notes', 'people/alice-example-' || (g % 10), 'private'
         FROM generate_series(1, 40) g`,
      [SOURCE_A],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, source_markdown_slug, visibility)
       SELECT $1, 'Member private claim ' || g || '.', 'fact', 'notes', 'people/alice-example', 'memory/members/alice-example', 'private'
         FROM generate_series(1, 10) g`,
      [SOURCE_A],
    );
    // Excluded rows: expired + audit row
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility, expired_at)
       VALUES ($1, 'Expired claim.', 'fact', 'notes', 'people/alice-example-1', 'world', now())`,
      [SOURCE_A],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility)
       VALUES ($1, 'Audit marker.', 'fact', $2, 'people/alice-example-1', 'world')`,
      [SOURCE_A, AUDIT_ROW_SOURCES[0]],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility)
       SELECT $1, 'Source B claim ' || g || '.', 'fact', 'notes', 'people/bob-example-' || (g % 10), 'world'
         FROM generate_series(1, 400) g`,
      [SOURCE_B],
    );
    await engine.executeRaw('ANALYZE facts');
    await seedWithdrawals('unanalyzed');
  }, 120_000);

  afterAll(async () => {
    __setEmbedTransportForTests(null);
    resetGateway();
    if (backend === 'postgres') {
      const { teardownDB } = await import('./e2e/helpers.ts');
      await teardownDB();
    } else {
      await engine?.disconnect();
    }
  });

  test('forced probe: pre-#11350 SQL traps Postgres into visibility-only Merge Anti Join with Join Filter fingerprints', async () => {
    await seedWithdrawals('unanalyzed');
    const params = [SOURCE_A, [...AUDIT_ROW_SOURCES], MODEL, dims];
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL random_page_cost = 1.1');
      await tx.executeRaw("SET LOCAL work_mem = '4MB'");
      // On smaller fixture sizes (2.5k vs 96k facts), disable hashjoin/nestloop so
      // the merge path surfaces deterministically on both Postgres and PGLite.
      await tx.executeRaw('SET LOCAL enable_hashjoin = off');
      await tx.executeRaw('SET LOCAL enable_nestloop = off');
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON) SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id
           FROM facts f WHERE f.source_id = $1 AND ${PRE_11350_ELIGIBLE} AND ${staleFactEmbedding}`,
        params,
      );
      return parseExplainJson(rows);
    });
    expect(hasVisibilityOrSourceOnlyMergeAntiJoin(plan)).toBe(true);
    expect(hasUnbarricadedFingerprintInFilter(plan)).toBe(true);
  });

  test('fixed census, doctor, batch, and retainedFactEmbedding never plan a visibility-only Merge Anti Join or per-pair fingerprint filter', async () => {
    const params = [SOURCE_A, [...AUDIT_ROW_SOURCES], MODEL, dims];
    const nullParams = [null, [...AUDIT_ROW_SOURCES], MODEL, dims];
    const queries: Array<{ name: string; sql: string; params: unknown[]; lateral: boolean }> = [
      {
        name: 'embed census',
        sql: `SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id
                FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
               WHERE f.source_id = $1 AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
                 AND ${notWithdrawnEmbeddingFactSql('fp', { sourceIdExpr: '$1' })}`,
        params,
        lateral: true,
      },
      {
        name: 'embed repair batch',
        sql: `WITH candidate AS MATERIALIZED (
                SELECT f.id, f.source_id, f.fact, f.entity_slug, f.source_markdown_slug, f.visibility, f.xmin::text AS version
                  FROM facts f
                 WHERE f.source_id = $1 AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
                   AND f.id > $5::bigint AND f.id <= $6::bigint
                 ORDER BY f.id LIMIT $7
              )
              SELECT f.id::text, f.fact, f.version,
                     (${notWithdrawnEmbeddingFactSql('fp', { sourceIdExpr: '$1', keyMatch: 'equal' })}) AS not_withdrawn
                FROM candidate f ${factFingerprintsLateralSql('f', 'fp')}
               ORDER BY f.id`,
        params: [...params, '0', '999999999', 50],
        lateral: true,
      },
      {
        name: 'doctor fact_take_vectors ($1 = NULL)',
        sql: `SELECT f.source_id, count(*) FILTER (WHERE f.embedding IS NULL)::int AS missing,
                     count(*) FILTER (WHERE ${staleFactEmbedding})::int AS stale,
                     count(*) FILTER (WHERE NOT ${staleFactEmbedding} AND ${partiallyEmbeddedFact})::int AS partial
                FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
               WHERE ($1::text IS NULL OR f.source_id = $1) AND ${eligibleFactEmbeddingBase}
                 AND ${notWithdrawnEmbeddingFactSql('fp')}
               GROUP BY f.source_id`,
        params: nullParams,
        lateral: true,
      },
      {
        name: 'notWithdrawnEmbeddingFactSql(fp) bulk lateral',
        sql: `SELECT count(*)::int AS n FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
               WHERE f.source_id = $1 AND ${retainedFactEmbeddingBase} AND ${notWithdrawnEmbeddingFactSql('fp')}`,
        params: [SOURCE_A, [...AUDIT_ROW_SOURCES]],
        lateral: true,
      },
      {
        name: 'people candidates SELECT+WHERE',
        sql: `${CANDIDATE_FACT_SELECT} WHERE ${CANDIDATE_FACT_WHERE}`,
        params: [SOURCE_A, [...AUDIT_ROW_SOURCES]],
        lateral: true,
      },
      {
        name: 'value card factsRow',
        sql: `SELECT count(*) FILTER (WHERE NOT wd)::int AS active, count(*) FILTER (WHERE wd)::int AS withdrawn
                FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM fact_withdrawals LIMIT 1)
                                  THEN EXISTS (SELECT 1 FROM (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
                                                WHERE ${isWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })})
                                  ELSE false END AS wd
                        FROM facts f
                       WHERE f.source_id = $1) x`,
        params: [SOURCE_A],
        lateral: true,
      },
      {
        name: 'open-facts countReasons',
        sql: `SELECT cls, reason, count(*)::int AS n
                FROM (SELECT ${openFactClassSql('f')} AS cls, COALESCE(${openFactsReasonSql('f')}, 'eligible') AS reason
                        FROM facts f
                       WHERE f.source_id = $1 AND f.visibility = 'private' AND f.created_at < now()) x
               GROUP BY cls, reason ORDER BY cls, reason`,
        params: [SOURCE_A],
        lateral: true,
      },
      {
        name: 'open-facts planWindow',
        sql: `SELECT f.id, f.row_num, f.fact, f.source_markdown_slug, ${openFactClassSql('f')} AS cls
                FROM facts f
               WHERE f.source_id = $1 AND f.visibility = 'private' AND f.created_at < now()
                 AND f.id > 0 AND ${openFactsReasonSql('f')} IS NULL
               ORDER BY f.id LIMIT 100`,
        params: [SOURCE_A],
        lateral: true,
      },
    ];

    const plannerModes: Array<{ name: string; sets: string[] }> = [
      { name: 'supabase_defaults', sets: ['SET LOCAL random_page_cost = 1.1', "SET LOCAL work_mem = '4MB'"] },
      { name: 'merge_forced', sets: ['SET LOCAL random_page_cost = 1.1', 'SET LOCAL enable_hashjoin = off', 'SET LOCAL enable_nestloop = off'] },
    ];

    for (const statsMode of ['unanalyzed', 'stale_one_row'] as const) {
      await seedWithdrawals(statsMode);
      for (const mode of plannerModes) {
        for (const q of queries) {
          const plan = await engine.transaction(async tx => {
            for (const stmt of mode.sets) await tx.executeRaw(stmt);
            const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>('EXPLAIN (FORMAT JSON) ' + q.sql, q.params);
            return parseExplainJson(rows);
          });
          expect({ statsMode, mode: mode.name, query: q.name, badMerge: hasVisibilityOrSourceOnlyMergeAntiJoin(plan) })
            .toEqual({ statsMode, mode: mode.name, query: q.name, badMerge: false });
          if (q.lateral || statsMode === 'unanalyzed' || mode.name === 'merge_forced') {
            expect({ statsMode, mode: mode.name, query: q.name, badFilter: hasUnbarricadedFingerprintInFilter(plan) })
              .toEqual({ statsMode, mode: mode.name, query: q.name, badFilter: false });
          }
        }
      }
    }
  });

  test('single-row embed UPDATE keeps leading (source_id, visibility) and fact_hash in fact_withdrawals_claim_idx Index Cond', async () => {
    await engine.executeRaw('ANALYZE fact_withdrawals');
    const [{ id }] = await engine.executeRaw<{ id: string }>('SELECT id::text FROM facts WHERE source_id = $1 ORDER BY id LIMIT 1', [SOURCE_A]);
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan = off');
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON) UPDATE facts f SET embedding_model = $3
          WHERE f.source_id = $1 AND ${eligibleFactEmbedding} AND ${staleFactEmbedding} AND f.id = $5::bigint`,
        [SOURCE_A, [...AUDIT_ROW_SOURCES], MODEL, dims, id],
      );
      return parseExplainJson(rows);
    });
    const withdrawalScans = collectNodes(plan).filter(n =>
      (n['Node Type'] === 'Index Scan' || n['Node Type'] === 'Index Only Scan') && n['Relation Name'] === 'fact_withdrawals',
    );
    // Two probes per fingerprint: the keyed subjects, and any non-owned subject for an unbacked entity (withdrawalCoversRowSplitSql).
    expect(withdrawalScans.length).toBe(4);
    for (const scan of withdrawalScans) {
      const cond = String(scan['Index Cond'] ?? '');
      expect(cond).toContain('source_id');
      expect(cond).toContain('visibility');
      expect(cond).toContain('fact_hash');
    }
  });

  test('open-facts skips fingerprinting expired rows while still fencing active rows behind OFFSET 0', async () => {
    await seedWithdrawals('stale_one_row');
    const expiredSource = 'withdrawal-11350-open-facts';
    await engine.executeRaw('INSERT INTO sources (id, name) VALUES ($1, $1) ON CONFLICT (id) DO NOTHING', [expiredSource]);
    await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [expiredSource]);
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility, expired_at)
       SELECT $1, 'Expired private claim ' || g || '.', 'fact', 'notes', 'people/alice-example', 'private', now()
         FROM generate_series(1, 300) g`,
      [expiredSource],
    );
    await engine.executeRaw(
      `INSERT INTO facts (source_id, fact, kind, source, entity_slug, visibility)
       VALUES ($1, 'Active private claim.', 'fact', 'notes', 'people/alice-example', 'private')`,
      [expiredSource],
    );
    const plan = await engine.transaction(async tx => {
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON)
          SELECT f.id FROM facts f
           WHERE f.source_id = $1 AND f.visibility = 'private' AND f.created_at <= now() + interval '1 minute'
             AND ${openFactsReasonSql('f')} IS NULL
           ORDER BY f.id LIMIT 10`,
        [expiredSource],
      );
      return parseExplainJson(rows);
    });
    expect(hasUnbarricadedFingerprintInFilter(plan)).toBe(false);
    const resultNodes = collectNodes(plan).filter(n => n['Node Type'] === 'Result');
    expect(resultNodes.length).toBeGreaterThanOrEqual(1);
    // Only the 1 active private row should reach the fingerprint barrier; the 300 expired rows short-circuit in CASE.
    for (const r of resultNodes) {
      expect(r['Actual Loops']!).toBeLessThanOrEqual(1);
    }
    await engine.executeRaw('DELETE FROM facts WHERE source_id = $1', [expiredSource]);
  });

  test('bounded embed batch LIMIT 5 fingerprints at most 5 candidates and pins source_id on fact_withdrawals', async () => {
    await seedWithdrawals('stale_one_row');
    const params = [SOURCE_A, [...AUDIT_ROW_SOURCES], MODEL, dims, '0', '999999999', 5];
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan = off');
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON)
          WITH candidate AS MATERIALIZED (
            SELECT f.id, f.source_id, f.fact, f.entity_slug, f.source_markdown_slug, f.visibility, f.xmin::text AS version
              FROM facts f
             WHERE f.source_id = $1 AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
               AND f.id > $5::bigint AND f.id <= $6::bigint
             ORDER BY f.id LIMIT $7
          )
          SELECT f.id::text, f.fact, f.version,
                 (${notWithdrawnEmbeddingFactSql('fp', { sourceIdExpr: '$1', keyMatch: 'equal' })}) AS not_withdrawn
            FROM candidate f ${factFingerprintsLateralSql('f', 'fp')}
           ORDER BY f.id`,
        params,
      );
      return parseExplainJson(rows);
    });
    expect(hasUnbarricadedFingerprintInFilter(plan)).toBe(false);
    const resultNodes = collectNodes(plan).filter(n => n['Node Type'] === 'Result');
    expect(resultNodes.length).toBe(1);
    expect(resultNodes[0]!['Actual Loops']!).toBeLessThanOrEqual(5);
    const withdrawalScans = collectNodes(plan).filter(n =>
      (n['Node Type'] === 'Index Scan' || n['Node Type'] === 'Index Only Scan') && n['Relation Name'] === 'fact_withdrawals',
    );
    // Two probes per fingerprint: the keyed subjects, and any non-owned subject for an unbacked entity (withdrawalCoversRowSplitSql).
    expect(withdrawalScans.length).toBe(4);
    for (const scan of withdrawalScans) {
      const cond = String(scan['Index Cond'] ?? '');
      expect(cond).toContain('source_id');
      expect(cond).toContain('visibility');
      expect(cond).toContain('fact_hash');
    }
  });

  test('entity-views OR (endedFactSql) keeps (source_id, visibility, fact_hash) in fact_withdrawals_claim_idx Index Cond', async () => {
    await engine.executeRaw('ANALYZE fact_withdrawals');
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan = off');
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (FORMAT JSON)
          SELECT f.id FROM facts f
           WHERE f.source_id = $1 AND f.entity_slug = $2
             AND (f.expired_at IS NULL OR (${endedFactSql()}))`,
        [SOURCE_A, 'people/alice-example-1'],
      );
      return parseExplainJson(rows);
    });
    const withdrawalScans = collectNodes(plan).filter(n =>
      (n['Node Type'] === 'Index Scan' || n['Node Type'] === 'Index Only Scan') && n['Relation Name'] === 'fact_withdrawals',
    );
    expect(withdrawalScans.length).toBe(2);
    for (const scan of withdrawalScans) {
      const cond = String(scan['Index Cond'] ?? '');
      expect(cond).toContain('source_id');
      expect(cond).toContain('visibility');
      expect(cond).toContain('fact_hash');
    }
  });

  test('value card factsRow skips fingerprinting completely when fact_withdrawals is empty', async () => {
    await engine.executeRaw('DELETE FROM fact_withdrawals');
    try {
      const plan = await engine.transaction(async tx => {
        const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
          `EXPLAIN (ANALYZE, FORMAT JSON)
            SELECT count(*) FILTER (WHERE NOT wd)::int AS active, count(*) FILTER (WHERE wd)::int AS withdrawn
              FROM (SELECT CASE WHEN EXISTS (SELECT 1 FROM fact_withdrawals LIMIT 1)
                                THEN EXISTS (SELECT 1 FROM (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp
                                              WHERE ${isWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })})
                                ELSE false END AS wd
                      FROM facts f
                     WHERE f.source_id = $1) x`,
          [SOURCE_A],
        );
        return parseExplainJson(rows);
      });
      const resultNodes = collectNodes(plan).filter(n => n['Node Type'] === 'Result');
      for (const r of resultNodes) {
        expect(r['Actual Loops']!).toBe(0);
      }
    } finally {
      await seedWithdrawals('unanalyzed');
    }
  });

  test('EXPLAIN ANALYZE proves LATERAL fingerprint barrier evaluates at most once per eligible fact under stale 1-row stats', async () => {
    await seedWithdrawals('stale_one_row');
    const params = [SOURCE_A, [...AUDIT_ROW_SOURCES], MODEL, dims];
    const plan = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL random_page_cost = 1.1');
      await tx.executeRaw("SET LOCAL work_mem = '4MB'");
      await tx.executeRaw('SET LOCAL enable_hashjoin = off');
      const rows = await tx.executeRaw<{ 'QUERY PLAN': unknown }>(
        `EXPLAIN (ANALYZE, FORMAT JSON) SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id
           FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
          WHERE f.source_id = $1 AND ${eligibleFactEmbeddingBase} AND ${staleFactEmbedding}
            AND ${notWithdrawnEmbeddingFactSql('fp')}`,
        params,
      );
      return parseExplainJson(rows);
    });
    const resultNodes = collectNodes(plan).filter(n => n['Node Type'] === 'Result');
    expect(resultNodes.length).toBe(1);
    // Must execute at most once per active fact (2,550), NEVER 2,550 * 46 pairs.
    expect(resultNodes[0]!['Actual Loops']!).toBeLessThanOrEqual(2550);
    expect(resultNodes[0]!['Actual Loops']!).toBeGreaterThan(0);
  });

  test('embedStaleFacts, doctor fact_take_vectors, and countStaleFactEmbeddings preserve exact withdrawal semantics', async () => {
    await seedWithdrawals('unanalyzed');
    configureGateway({ embedding_model: MODEL, embedding_dimensions: dims, env: { OPENAI_API_KEY: 'test-key' } });
    const embeddedTexts: string[] = [];
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => {
      embeddedTexts.push(...values);
      return { values, usage: { tokens: values.length }, warnings: [], embeddings: values.map(() => Array(dims).fill(0.25)) };
    }) as never);

    const preview = await embedStaleFacts(engine, { sourceId: SOURCE_A, dryRun: true });
    expect(preview).toMatchObject({ dryRun: true, total_stale: EXPECTED_SOURCE_A, embedded: 0, stopped: 'preview' });

    const countedA = await countStaleFactEmbeddings(engine, MODEL, dims, SOURCE_A);
    expect(countedA.count).toBe(EXPECTED_SOURCE_A);
    const countedAll = await countStaleFactEmbeddings(engine, MODEL, dims);
    expect(countedAll.count).toBe(EXPECTED_SOURCE_A + EXPECTED_SOURCE_B);

    const oversized = await readOversizedStaleFacts(engine, { sourceId: SOURCE_A, model: MODEL, dims, maxTokens: 500 });
    expect(oversized).toEqual([]);

    const [check] = await factTakeVectorsEntry.run({
      engine,
      orphanRatioSourceId: SOURCE_A,
      progress: { heartbeat() {} },
    } as unknown as DoctorContext) as Check[];
    expect(check.name).toBe('fact_take_vectors');
    expect(check.status).toBe('warn');
    expect((check.details as { facts: { stale: number; missing: number } }).facts).toMatchObject({
      stale: EXPECTED_SOURCE_A,
      missing: EXPECTED_SOURCE_A,
    });

    // Run a bounded repair batch and verify withdrawn claims are never sent to the provider.
    const batch = await embedStaleFacts(engine, { sourceId: SOURCE_A, yes: true, maxFacts: 12, batchSize: 5, maxCostUsd: 1 });
    expect(batch).toMatchObject({ embedded: 12, failures: 0, remaining: EXPECTED_SOURCE_A - 12, stopped: 'limit' });
    expect(embeddedTexts).toHaveLength(12);
    expect(embeddedTexts).not.toContain('Source A claim 2.');
    expect(embeddedTexts).not.toContain('Source A claim 4.');
    expect(embeddedTexts).not.toContain('Source A claim 6.');
    expect(embeddedTexts).toContain('Source A claim 8.');
    expect(embeddedTexts).toContain('Source A claim 10.');
  });

  test('notWithdrawnFactSql matches exact withdrawal semantics across visibility, subject, and member pages', async () => {
    await seedWithdrawals('unanalyzed');
    const [row] = await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM facts f ${factFingerprintsLateralSql('f', 'fp')}
        WHERE f.source_id = $1 AND f.expired_at IS NULL AND NOT (f.source = ANY($2::text[]))
          AND ${notWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })}`,
      [SOURCE_A, [...AUDIT_ROW_SOURCES]],
    );
    expect(Number(row.n)).toBe(EXPECTED_SOURCE_A);
  });
});
