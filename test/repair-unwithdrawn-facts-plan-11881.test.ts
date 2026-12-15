/**
 * #11881: `classifyUnwithdrawnFacts` must not evaluate `gbrain_fact_fingerprint(a.fact)`
 * once per (candidate, active fact) pair inside `active_duplicate`, which blew past
 * the 5 s publication `statement_timeout` and wedged `gbrain repair unwithdrawn-facts --apply`
 * on fact-heavy pages.
 *
 * Protects:
 * - `active_duplicate` probes `idx_facts_withdrawal_fingerprint` on `(source_id, visibility,
 *   gbrain_fact_fingerprint(fact))` for both visibilities (`private` and `world`) and keeps
 *   `source_markdown_slug` out of `idx_facts_belief_stream`, so neither analyzed stats,
 *   stale/missing `pg_statistic`, sparse-page skew, nor `GENERIC_PLAN` can fall back to
 *   an N x M per-row fingerprint filter.
 * - `withdrawn` splits keyed vs unbacked-entity coverage (`withdrawalCoversRowSplitSql`) so
 *   keyed lookups probe all four columns of `fact_withdrawals_pkey`.
 * - End-to-end managed `gbrain repair unwithdrawn-facts --apply --expect <hash>` commits
 *   cleanly within the real 5 s publication `statement_timeout` on a fact-heavy page.
 * - Exact semantic equivalence with the legacy predicates across visibilities, punctuation
 *   folding, validity windows, speakers, entities, pages, sources, member/scope pages,
 *   unbacked entities, and v1/v2 withdrawal hashes.
 *
 * Runs on PGLite and real Postgres (registered in `test/postgres-unit-arms.txt`).
 */
import { describe, expect, test } from 'bun:test';
import { performance } from 'node:perf_hooks';
import type { BrainEngine } from '../src/core/engine.ts';
import { pathologicalArms } from './pathological/harness.ts';
import { FACTS_FENCE, managedSource, PERSON } from './pathological/managed-fixture.ts';
import { classifyUnwithdrawnFacts, type UnwithdrawnFactClass } from '../src/core/repair/unwithdrawn-facts.ts';
import { resolveRepairScope, type RepairResult } from '../src/core/repair/core.ts';
import { repairRunner } from '../src/core/repair/registry.ts';
import { publishFenceGeneration, readFenceBlocks, FACT_FENCE_KIND } from '../src/core/generations/fence.ts';
import { factFenceItems, factPreimages, factRetireItem } from '../src/core/generations/adapters/fact-rows.ts';
import { unwithdrawnFactsCheck } from '../src/commands/doctor/checks/unwithdrawn-facts.ts';
import { withdrawalCoversFactSql } from '../src/core/access/member-facts.ts';
import { factFingerprintsLateralSql, isWithdrawnFactSql } from '../src/core/facts/withdrawal-join-sql.ts';

interface PlanNode {
  'Node Type': string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'Index Cond'?: string;
  'Join Filter'?: string;
  'Filter'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  Plans?: PlanNode[];
}

interface CapturedStatement {
  sql: string;
  params: unknown[];
}

const SLUG = 'people/alice-example';
const OTHER_SLUG = 'people/bob-example';
const MEMBER_SLUG = 'memory/members/alice-example';
const SCOPE_SLUG = 'memory/scope';
const ROW = (n: number, claim: string) => `| ${n} | ${claim} | fact | 1.0 | private | medium | 2020-01-01 |  | chat |  |`;
const FOUNDED = ROW(1, 'Alice founded acme-example');
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const INSTANT = (column: string) => `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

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

function captureEngine(base: BrainEngine): { proxy: BrainEngine; statements: CapturedStatement[] } {
  const statements: CapturedStatement[] = [];
  const proxy = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return (sql: string, params: unknown[] = []) => {
          statements.push({ sql, params });
          return target.executeRaw(sql, params);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { proxy, statements };
}

const PARTIAL_ACTIVE_FACTS_INDEXES = new Set([
  'idx_facts_belief_stream',
  'idx_facts_session',
  'idx_facts_since',
  'idx_facts_since_event_time',
  'idx_facts_embedding_model',
  'idx_facts_entity_active',
  'idx_facts_unconsolidated',
  'idx_facts_unembedded',
  'idx_facts_unlinked_active',
]);

function hasFingerprintFilterOnFacts(root: PlanNode): boolean {
  return collectNodes(root).some(n => {
    if (n['Relation Name'] === 'facts' && (n['Filter'] ?? '').includes('gbrain_fact_fingerprint')) {
      return true;
    }
    const joinFilter = n['Join Filter'] ?? '';
    if (joinFilter.includes('gbrain_fact_fingerprint')) {
      return true;
    }
    return false;
  });
}

function usesPartialActiveFactsIndex(root: PlanNode): boolean {
  return collectNodes(root).some(n => n['Index Name'] !== undefined && PARTIAL_ACTIVE_FACTS_INDEXES.has(n['Index Name']));
}

function fingerprintIndexScans(root: PlanNode): PlanNode[] {
  return collectNodes(root).filter(n => n['Index Name'] === 'idx_facts_withdrawal_fingerprint');
}

function keyedWithdrawalIndexScans(root: PlanNode, opts: { requireSubjectInIndexCond?: boolean } = {}): PlanNode[] {
  const requireSubject = opts.requireSubjectInIndexCond ?? true;
  return collectNodes(root).filter(n => {
    if (n['Index Name'] !== 'fact_withdrawals_pkey') return false;
    const cond = n['Index Cond'] ?? '';
    return cond.includes('source_id')
      && cond.includes('visibility')
      && cond.includes('fact_hash')
      && (!requireSubject || cond.includes('subject'));
  });
}

function assertPlanSafe(plan: PlanNode, opts: { requireSubjectInIndexCond?: boolean } = {}): void {
  expect(hasFingerprintFilterOnFacts(plan)).toBe(false);
  expect(usesPartialActiveFactsIndex(plan)).toBe(false);
  const fpScans = fingerprintIndexScans(plan);
  expect(fpScans.length).toBeGreaterThanOrEqual(2);
  for (const scan of fpScans) {
    const cond = scan['Index Cond'] ?? '';
    expect(cond).toContain('source_id');
    expect(cond).toContain('visibility');
    expect(cond).toContain('gbrain_fact_fingerprint');
  }
  expect(keyedWithdrawalIndexScans(plan, opts).length).toBeGreaterThanOrEqual(2);
}

/** Pre-#11881 classification SQL (without visibility index probe on active_duplicate). */
const LEGACY_CLASSIFY_SQL = `
  WITH retired AS (
    SELECT DISTINCT ON ((i.preimage->>'id')::bigint) (i.preimage->>'id')::bigint AS fact_id, g.id AS generation_id, g.generation, g.source_id,
           substr(g.owner_key, 6) AS slug, ${INSTANT('g.created_at')} AS retired_at, i.preimage
      FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
     WHERE g.kind = $3 AND g.source_id = ANY($1::text[]) AND g.state <> 'held' AND i.action = 'retired' AND left(g.owner_key, 5) = 'page:'
       AND jsonb_typeof(i.preimage) = 'object' AND i.preimage ? 'id' AND i.preimage->>'expired_at' IS NULL AND i.preimage->>'row_num' IS NOT NULL
       AND ($2::text IS NULL OR g.owner_key = 'page:' || $2::text)
     ORDER BY (i.preimage->>'id')::bigint, g.id DESC
  )
  SELECT f.id,
         ${isWithdrawnFactSql({ subjectSql: withdrawalCoversFactSql('w', 'f'), fpExpr: 'fp.fp', fpV1Expr: 'fp.fp_v1' })} AS withdrawn,
         EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id AND a.source_markdown_slug = r.slug
           AND a.expired_at IS NULL AND (a.valid_until IS NULL OR a.valid_until > now())
           AND gbrain_fact_fingerprint(a.fact) = fp.fp AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
           AND (a.attributed_to IS NULL OR f.attributed_to IS NULL OR a.attributed_to = f.attributed_to)) AS active_duplicate
    FROM retired r
    JOIN facts f ON f.id = r.fact_id AND f.source_id = r.source_id
    ${factFingerprintsLateralSql('f', 'fp')}
    LEFT JOIN pages p ON p.source_id = r.source_id AND p.slug = r.slug
   WHERE f.expired_at IS NOT NULL AND f.row_num IS NULL AND f.fact = r.preimage->>'fact' AND f.visibility = r.preimage->>'visibility'
     AND COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%'
   ORDER BY r.source_id, r.slug, f.id`;

async function repair(engine: BrainEngine, sourceId: string, opts: { expect?: string; includeAmbiguous?: boolean } = {}): Promise<RepairResult & { listing?: Array<{ item: string; class: string }> }> {
  const scope = await resolveRepairScope(engine, sourceId);
  return (await repairRunner(engine, { apply: opts.expect !== undefined, noEmbed: true, logger: quiet })).run('unwithdrawn-facts', scope,
    { explicit: true, sourceFlag: sourceId, ...opts }) as Promise<RepairResult & { listing?: Array<{ item: string; class: string }> }>;
}

const hashOf = (result: RepairResult) => result.apply_command.match(/--expect ([0-9a-f]+)/)![1]!;

async function prefixRetire(engine: BrainEngine, sourceId: string, ids: number[], slug = SLUG): Promise<void> {
  await engine.transaction(async tx => {
    const page = (await tx.readPageSnapshot(slug, { sourceId }))!.page;
    await publishFenceGeneration(tx, {
      kind: FACT_FENCE_KIND, sourceId, slug, read: readFenceBlocks(page, 'facts'),
      items: factFenceItems([{ row_num: 1, fact: 'Alice founded acme-example', visibility: 'private' }]),
      retire: (await factPreimages(tx, sourceId, ids)).map(factRetireItem), writer: 'projection',
    });
    await tx.executeRaw('UPDATE facts SET expired_at=now(), row_num=NULL WHERE source_id=$1 AND id=ANY($2::bigint[])', [sourceId, ids]);
  });
}

describe('gbrain repair unwithdrawn-facts plan and scale safety (#11881)', () => {
  for (const { backend, databaseUrl } of pathologicalArms()) {
    test(`[${backend}] plan probes idx_facts_withdrawal_fingerprint and fact_withdrawals_pkey across analyzed, generic, stale-stats and skewed shapes (forced probe proves legacy SQL traps into N x M)`, async () => {
      const bgCount = backend === 'postgres' ? 12_000 : 2_000;
      const bgPages = backend === 'postgres' ? 6_000 : 1_000;
      const activeCount = 1_570;
      const candidateCount = 61;
      const withdrawalNoise = 2_000;

      await managedSource(databaseUrl, async s => {
        await s.put(SLUG, PERSON('Alice Example', FACTS_FENCE(FOUNDED)));
        await s.engine.executeRaw("DELETE FROM derived_generations WHERE source_id=$1 AND kind='fact_fence'", [s.sourceId]);
        await s.engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [s.sourceId, SLUG]);

        // Seed many sparse background pages and ANALYZE before populating the target page,
        // simulating sparse-page stats skew where idx_facts_belief_stream appears to match ~2 rows.
        await s.engine.executeRaw(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, 'people/other-example-' || (g % $3::int),
                 'Background synthetic fact ' || g || ' for page ' || (g % $3::int) || '.',
                 'fact', CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, 'mcp:put_page', g,
                 'people/other-example-' || (g % $3::int)
            FROM generate_series(1, $2::int) g
        `, [s.sourceId, bgCount, bgPages]);
        await s.engine.executeRaw('ANALYZE facts');

        await s.engine.executeRaw(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2,
                 'Alice active synthetic fact number ' || g || ' with punctuation, clauses, and dates.',
                 'fact', CASE WHEN g % 3 = 0 THEN 'world' ELSE 'private' END, 'mcp:put_page', g + 100, $2
            FROM generate_series(1, $3::int) g
        `, [s.sourceId, SLUG, activeCount]);

        await s.engine.executeRaw(`
          INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
          SELECT $1, CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, '*', md5('noise-11881-' || g)
            FROM generate_series(1, $2::int) g
          ON CONFLICT DO NOTHING
        `, [s.sourceId, withdrawalNoise]);
        await s.engine.executeRaw('ANALYZE fact_withdrawals');

        const inserted = await s.engine.executeRaw<{ id: number }>(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2,
                 CASE WHEN g <= 20
                      THEN 'Alice active synthetic fact number ' || g || ' with punctuation, clauses, and dates.'
                      ELSE 'Alice retired unique claim number ' || g || ' never held by a fence.' END,
                 'fact', 'private', 'mcp:put_page', 100000 + g, $2
            FROM generate_series(1, $3::int) g
          RETURNING id
        `, [s.sourceId, SLUG, candidateCount]);
        await prefixRetire(s.engine, s.sourceId, inserted.map(r => Number(r.id)));
      }, async ({ engine, sourceId }) => {
        const cap = captureEngine(engine);
        const candidates = await classifyUnwithdrawnFacts(cap.proxy, [sourceId], { slug: SLUG });
        expect(candidates.length).toBe(candidateCount);
        expect(candidates.filter(c => c.class === 'evidenced').length).toBe(41);
        expect(candidates.filter(c => c.reason === 'active_duplicate').length).toBe(20);

        const classifyStmt = cap.statements.find(st => st.sql.includes('WITH retired AS'));
        expect(classifyStmt).toBeDefined();

        // 1. Skewed stats (analyzed before target page filled): must still use idx_facts_withdrawal_fingerprint.
        const skewedPlan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
        );
        assertPlanSafe(skewedPlan);

        // 2. Analyzed stats: production SQL stays off all partial WHERE expired_at IS NULL indexes,
        // while forced probe confirms legacy SQL hits idx_facts_belief_stream + per-row fingerprint Filter.
        await engine.executeRaw('ANALYZE facts');
        await engine.executeRaw('ANALYZE fact_withdrawals');
        const analyzedPlan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
        );
        assertPlanSafe(analyzedPlan);
        // Proves O(1) work per candidate (O(N) total, independent of M = 1,570 active page facts), not O(N x M).
        for (const scan of fingerprintIndexScans(analyzedPlan)) {
          expect(scan['Rows Removed by Filter'] ?? 0).toBeLessThanOrEqual(5);
          expect(scan['Actual Loops'] ?? 0).toBeLessThanOrEqual(candidateCount);
        }
        // All candidates here are backed (entity_slug = SLUG), so the uncorrelated unbacked withdrawal scans stay unexecuted.
        const unbackedScans = collectNodes(analyzedPlan).filter(
          n => n['Relation Name'] === 'fact_withdrawals' && n['Index Name'] !== 'fact_withdrawals_pkey',
        );
        for (const scan of unbackedScans) expect(scan['Actual Loops'] ?? 0).toBe(0);

        const legacyPlan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${LEGACY_CLASSIFY_SQL}`, classifyStmt!.params),
        );
        expect(hasFingerprintFilterOnFacts(legacyPlan)).toBe(true);
        expect(usesPartialActiveFactsIndex(legacyPlan)).toBe(true);

        if (backend === 'postgres') {
          // 3. GENERIC_PLAN on PG16+: must still probe idx_facts_withdrawal_fingerprint and fact_withdrawals_pkey.
          const pgVer = Number((await engine.executeRaw<{ server_version_num: string }>('SHOW server_version_num'))[0]?.server_version_num ?? 0);
          if (pgVer >= 160000) {
            const genericPlan = parseExplainJson(
              await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (GENERIC_PLAN, FORMAT JSON) ${classifyStmt!.sql}`),
            );
            assertPlanSafe(genericPlan);
          }

          // 4. Missing/stale pg_statistic on facts and fact_withdrawals.
          // PG16 without pg_statistic keeps fact_withdrawals_pkey Index Only Scan on (source_id, visibility, fact_hash)
          // and evaluates subject = ANY(ARRAY[...]) in the index-only Filter (PG17+ keeps all 4 columns in Index Cond).
          await engine.executeRaw("DELETE FROM pg_statistic WHERE starelid IN ('facts'::regclass, 'fact_withdrawals'::regclass)");
          try {
            const stalePlan = parseExplainJson(
              await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
            );
            assertPlanSafe(stalePlan, { requireSubjectInIndexCond: pgVer >= 170000 });
          } finally {
            await engine.executeRaw('ANALYZE facts');
            await engine.executeRaw('ANALYZE fact_withdrawals');
          }
        }
      });
    }, 180_000);
  }

  for (const { backend, databaseUrl } of pathologicalArms()) {
    test(`[${backend}] managed repair --apply commits inside the 5 s statement_timeout on a fact-heavy page without write_interrupted`, async () => {
      // On Postgres, 2,000 active page facts x 180 candidates + 20k background facts blew past the 5 s
      // publication statement_timeout on pre-fix master (>8.6 s per statement -> write_interrupted).
      const bgCount = backend === 'postgres' ? 20_000 : 2_000;
      const activeCount = backend === 'postgres' ? 2_000 : 1_570;
      const candidateCount = backend === 'postgres' ? 180 : 61;
      const duplicateCount = 20;
      const withdrawalNoise = backend === 'postgres' ? 2_000 : 200;

      let candidateIds: number[] = [];
      let withdrawnId = 0;
      await managedSource(databaseUrl, async s => {
        await s.put(SLUG, PERSON('Alice Example', FACTS_FENCE(FOUNDED)));
        await s.engine.executeRaw("DELETE FROM derived_generations WHERE source_id=$1 AND kind='fact_fence'", [s.sourceId]);
        await s.engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [s.sourceId, SLUG]);

        await s.engine.executeRaw(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, 'people/other-example-' || (g % 200),
                 'Background brain fact ' || g || ' about entity ' || (g % 200) || ' with punctuation and clauses.',
                 'fact', CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, 'mcp:put_page', g,
                 'people/other-example-' || (g % 200)
            FROM generate_series(1, $2::int) g
        `, [s.sourceId, bgCount]);

        await s.engine.executeRaw(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2,
                 'Alice active heavy fact ' || g || ' with punctuation, dates (2026-01-01), and details.',
                 'fact', CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, 'mcp:put_page', g + 100, $2
            FROM generate_series(1, $3::int) g
        `, [s.sourceId, SLUG, activeCount]);

        await s.engine.executeRaw(`
          INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
          SELECT $1, CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, '*', md5('wd-heavy-' || g)
            FROM generate_series(1, $2::int) g
          ON CONFLICT DO NOTHING
        `, [s.sourceId, withdrawalNoise]);

        const inserted = await s.engine.executeRaw<{ id: number }>(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2,
                 CASE WHEN g <= $4::int
                      THEN 'Alice active heavy fact ' || g || ' with punctuation, dates (2026-01-01), and details.'
                      ELSE 'Alice retired heavy claim ' || g || ' never held by a fence.' END,
                 'fact', 'private', 'mcp:put_page', 100000 + g, $2
            FROM generate_series(1, $3::int) g
          RETURNING id
        `, [s.sourceId, SLUG, candidateCount, duplicateCount]);
        candidateIds = inserted.map(r => Number(r.id));
        withdrawnId = candidateIds[candidateIds.length - 1]!;
        await prefixRetire(s.engine, s.sourceId, candidateIds);

        await s.engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           SELECT source_id, visibility, entity_slug, gbrain_fact_fingerprint(fact) FROM facts WHERE id = $1`,
          [withdrawnId],
        );
        await s.engine.executeRaw('ANALYZE facts');
        await s.engine.executeRaw('ANALYZE fact_withdrawals');
      }, async ({ engine, sourceId }) => {
        // Bound transient retries to 1 so any 5 s statement_timeout regression fails fast instead of looping 6 times.
        await engine.setConfig('persistence.max_transient_retries', '1');

        const t0 = performance.now();
        const classified = await classifyUnwithdrawnFacts(engine, [sourceId], { slug: SLUG });
        const classifyMs = performance.now() - t0;
        const expectedEvidenced = candidateCount - duplicateCount - 1;
        expect(classified.filter(c => c.class === 'evidenced').length).toBe(expectedEvidenced);
        expect(classified.filter(c => c.reason === 'active_duplicate').length).toBe(duplicateCount);
        expect(classified.filter(c => c.reason === 'withdrawn').length).toBe(1);

        const preview = await repair(engine, sourceId);
        const applied = await repair(engine, sourceId, { expect: hashOf(preview) });
        expect(applied.applied).toBe(1);
        // gstack-timing-ok: regression asserts O(N+M) classification stays well under the 5 s publication statement_timeout (also enforced by Postgres statement_timeout above and plan Filter=0)
        expect(classifyMs).toBeLessThan(3_000);

        const [req] = await engine.executeRaw<{ state: string }>(
          "SELECT state FROM persistence_requests WHERE source_id=$1 AND intent->>'kind'='managed_maintenance_restore_unwithdrawn_facts' ORDER BY sequence DESC LIMIT 1",
          [sourceId],
        );
        expect(req?.state).toBe('committed');

        const states = await engine.executeRaw<{ id: number; active: boolean }>(
          'SELECT id, expired_at IS NULL AS active FROM facts WHERE id = ANY($1::bigint[]) ORDER BY id',
          [candidateIds],
        );
        const activeIds = new Set(states.filter(r => r.active).map(r => Number(r.id)));
        expect(activeIds.size).toBe(expectedEvidenced);
        for (const dupId of candidateIds.slice(0, duplicateCount)) expect(activeIds.has(dupId)).toBe(false);
        expect(activeIds.has(withdrawnId)).toBe(false);
        expect((await unwithdrawnFactsCheck(engine, [sourceId])).status).toBe('ok');
      });
    }, 180_000);
  }

  for (const { backend, databaseUrl } of pathologicalArms()) {
    test(`[${backend}] zero-active stale stats cannot fall back to partial WHERE expired_at IS NULL indexes`, async () => {
      const candidateCount = 120;
      const activeCount = 1_570;
      await managedSource(databaseUrl, async s => {
        await s.put(SLUG, PERSON('Alice Example', FACTS_FENCE(FOUNDED)));
        await s.engine.executeRaw("DELETE FROM derived_generations WHERE source_id=$1 AND kind='fact_fence'", [s.sourceId]);
        await s.engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [s.sourceId, SLUG]);

        const inserted = await s.engine.executeRaw<{ id: number }>(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2, 'Zero-active retired claim ' || g || ' never held by a fence.',
                 'fact', 'private', 'mcp:put_page', 100000 + g, $2
            FROM generate_series(1, $3::int) g
          RETURNING id
        `, [s.sourceId, SLUG, candidateCount]);
        await prefixRetire(s.engine, s.sourceId, inserted.map(r => Number(r.id)));
        await s.engine.executeRaw(`
          INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
          SELECT $1, CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, '*', md5('zero-active-wd-' || g)
            FROM generate_series(1, 2000) g
          ON CONFLICT DO NOTHING
        `, [s.sourceId]);
        // Ensure zero active rows exist when ANALYZE runs (simulating bulk retirement before active repopulation).
        await s.engine.executeRaw('UPDATE facts SET expired_at = now(), row_num = NULL WHERE source_id = $1 AND expired_at IS NULL', [s.sourceId]);
        await s.engine.executeRaw('ANALYZE facts');
        await s.engine.executeRaw('ANALYZE fact_withdrawals');

        // Repopulate active facts without re-running ANALYZE so pg_statistic still records 0 active rows.
        await s.engine.executeRaw(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, $2, 'Zero-active repopulated fact ' || g || ' with punctuation.',
                 'fact', CASE WHEN g % 2 = 0 THEN 'world' ELSE 'private' END, 'mcp:put_page', g + 10, $2
            FROM generate_series(1, $3::int) g
        `, [s.sourceId, SLUG, activeCount]);
      }, async ({ engine, sourceId }) => {
        const cap = captureEngine(engine);
        const candidates = await classifyUnwithdrawnFacts(cap.proxy, [sourceId], { slug: SLUG });
        expect(candidates.length).toBe(candidateCount);
        const classifyStmt = cap.statements.find(st => st.sql.includes('WITH retired AS'));
        expect(classifyStmt).toBeDefined();

        const customPlan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
        );
        assertPlanSafe(customPlan);
        for (const scan of fingerprintIndexScans(customPlan)) {
          expect(scan['Rows Removed by Filter'] ?? 0).toBeLessThanOrEqual(5);
        }

        const genericPlan = await engine.transaction(async tx => {
          await tx.executeRaw("SET LOCAL plan_cache_mode = 'force_generic_plan'");
          return parseExplainJson(
            await tx.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
          );
        });
        assertPlanSafe(genericPlan);

        // Forced probe: replacing IS NOT DISTINCT FROM NULL::timestamptz back with expired_at IS NULL
        // re-enables partial WHERE expired_at IS NULL indexes under 0-active stats.
        const partialProbeSql = classifyStmt!.sql.replaceAll('a.expired_at IS NOT DISTINCT FROM NULL::timestamptz', 'a.expired_at IS NULL');
        expect(partialProbeSql).not.toBe(classifyStmt!.sql);
        const partialProbePlan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${partialProbeSql}`, classifyStmt!.params),
        );
        expect(usesPartialActiveFactsIndex(partialProbePlan)).toBe(true);
        expect(hasFingerprintFilterOnFacts(partialProbePlan)).toBe(true);
      });
    }, 180_000);
  }

  for (const { backend, databaseUrl } of pathologicalArms()) {
    test(`[${backend}] unbacked bare-name candidates hash fact_withdrawals once instead of rescanning per candidate`, async () => {
      const candidateCount = 150;
      const withdrawalCount = 5_000;
      await managedSource(databaseUrl, async s => {
        await s.put(SLUG, PERSON('Alice Example', FACTS_FENCE(FOUNDED)));
        await s.engine.executeRaw("DELETE FROM derived_generations WHERE source_id=$1 AND kind='fact_fence'", [s.sourceId]);
        await s.engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [s.sourceId, SLUG]);

        await s.engine.executeRaw(`
          INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
          SELECT $1, 'private', 'people/noise-entity-' || (g % 50), md5('unbacked-noise-' || g)
            FROM generate_series(1, $2::int) g
          ON CONFLICT DO NOTHING
        `, [s.sourceId, withdrawalCount]);

        const inserted = await s.engine.executeRaw<{ id: number }>(`
          INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug)
          SELECT $1, 'Unbacked Name ' || g, 'Unbacked bare-name claim ' || g || ' never held by a fence.',
                 'fact', 'private', 'mcp:put_page', 200000 + g, $2
            FROM generate_series(1, $3::int) g
          RETURNING id
        `, [s.sourceId, SLUG, candidateCount]);
        await prefixRetire(s.engine, s.sourceId, inserted.map(r => Number(r.id)));

        await s.engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES ($1, 'private', $2, gbrain_fact_fingerprint('Unbacked bare-name claim 1 never held by a fence.')),
                  ($1, 'private', $2, gbrain_fact_fingerprint_v1('Unbacked bare-name claim 2 never held by a fence.'))`,
          [s.sourceId, OTHER_SLUG],
        );
        await s.engine.executeRaw('ANALYZE facts');
        await s.engine.executeRaw('ANALYZE fact_withdrawals');
      }, async ({ engine, sourceId }) => {
        const cap = captureEngine(engine);
        const candidates = await classifyUnwithdrawnFacts(cap.proxy, [sourceId], { slug: SLUG });
        expect(candidates.length).toBe(candidateCount);
        expect(candidates.filter(c => c.reason === 'withdrawn').length).toBe(2);
        expect(candidates.filter(c => c.class === 'evidenced').length).toBe(candidateCount - 2);

        const classifyStmt = cap.statements.find(st => st.sql.includes('WITH retired AS'));
        expect(classifyStmt).toBeDefined();
        const plan = parseExplainJson(
          await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${classifyStmt!.sql}`, classifyStmt!.params),
        );
        assertPlanSafe(plan);
        // Uncorrelated hashed IN sublink scans fact_withdrawals at most once (loops <= 1), not O(candidates x withdrawals).
        const unbackedScans = collectNodes(plan).filter(
          n => n['Relation Name'] === 'fact_withdrawals' && n['Index Name'] !== 'fact_withdrawals_pkey',
        );
        expect(unbackedScans.length).toBeGreaterThanOrEqual(1);
        for (const scan of unbackedScans) {
          expect(scan['Actual Loops'] ?? 0).toBeLessThanOrEqual(1);
        }
      });
    }, 180_000);
  }

  for (const { backend, databaseUrl } of pathologicalArms()) {
    test(`[${backend}] semantic equivalence with legacy active_duplicate and withdrawn predicates across edge cases`, async () => {
      let seededIds!: Record<string, number>;
      await managedSource(databaseUrl, async s => {
        await s.put(SLUG, PERSON('Alice Example', FACTS_FENCE(FOUNDED)));
        await s.put(OTHER_SLUG, PERSON('Bob Example', FACTS_FENCE(ROW(1, 'Bob works at acme-example'))));
        await s.put(MEMBER_SLUG, PERSON('Alice Member', FACTS_FENCE(FOUNDED)));
        await s.put(SCOPE_SLUG, PERSON('Scope Memory', FACTS_FENCE(FOUNDED)));

        for (const slug of [SLUG, OTHER_SLUG, MEMBER_SLUG, SCOPE_SLUG]) {
          await s.engine.executeRaw("DELETE FROM derived_generations WHERE source_id=$1 AND kind='fact_fence' AND owner_key=$2", [s.sourceId, `page:${slug}`]);
          await s.engine.executeRaw('DELETE FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [s.sourceId, slug]);
        }

        const secondSourceId = `${s.sourceId}-other`;
        await s.engine.executeRaw(
          `INSERT INTO sources (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
          [secondSourceId, secondSourceId],
        );

        const insertFact = async (opts: {
          sourceId?: string; slug?: string | null; entity?: string | null; claim: string; visibility?: 'private' | 'world';
          rowNum: number | null; attributedTo?: 'user' | 'assistant' | 'other' | null; validUntil?: string | null;
        }): Promise<number> => {
          const [row] = await s.engine.executeRaw<{ id: number }>(
            `INSERT INTO facts (source_id, entity_slug, fact, kind, visibility, source, row_num, source_markdown_slug, attributed_to, valid_until)
             VALUES ($1, $2, $3, 'fact', $4, 'mcp:put_page', $5, $6, $7, $8::timestamptz) RETURNING id`,
            [opts.sourceId ?? s.sourceId, opts.entity === undefined ? SLUG : opts.entity, opts.claim, opts.visibility ?? 'private',
              opts.rowNum, opts.slug === undefined ? SLUG : opts.slug, opts.attributedTo ?? null, opts.validUntil ?? null],
          );
          return Number(row!.id);
        };

        // Retired candidates on SLUG
        const dupPrivateVsWorld = await insertFact({ claim: 'Alice drinks espresso', visibility: 'world', rowNum: 10 });
        const dupWorldVsPrivate = await insertFact({ claim: 'Alice bikes to work', visibility: 'private', rowNum: 11 });
        const dupPunctuation = await insertFact({ claim: 'Alice prefers dark-roast coffee!', visibility: 'private', rowNum: 12 });
        const dupNullEntityMatch = await insertFact({ claim: 'Unlinked note claim', entity: null, visibility: 'private', rowNum: 13 });
        const noDupNullVsEntity = await insertFact({ claim: 'Entity mismatch claim', entity: null, visibility: 'private', rowNum: 14 });
        const noDupDiffEntity = await insertFact({ claim: 'Different entity claim', entity: SLUG, visibility: 'private', rowNum: 15 });
        const noDupDiffSpeaker = await insertFact({ claim: 'Speaker split claim', attributedTo: 'user', rowNum: 16 });
        const dupNullSpeakerOnActive = await insertFact({ claim: 'Null active speaker claim', attributedTo: 'user', rowNum: 17 });
        const dupNullSpeakerOnCand = await insertFact({ claim: 'Null cand speaker claim', attributedTo: null, rowNum: 18 });
        const noDupLapsedActive = await insertFact({ claim: 'Lapsed active claim', rowNum: 19 });
        const dupFutureValid = await insertFact({ claim: 'Future valid claim', rowNum: 20 });
        const noDupOtherPage = await insertFact({ claim: 'Active only on Bob page', rowNum: 21 });
        const wdEntityV2 = await insertFact({ claim: 'Withdrawn by entity v2', rowNum: 22 });
        const wdStarV1 = await insertFact({ claim: 'Withdrawn by star v1!', rowNum: 23 });
        const wdUnbackedOtherSubj = await insertFact({ claim: 'Withdrawn unbacked claim', entity: 'Alice Unbacked', rowNum: 24 });
        const noWdUnbackedByMember = await insertFact({ claim: 'Unbacked safe from member wd', entity: 'Alice Unbacked', rowNum: 25 });
        const wdNullEntityStar = await insertFact({ claim: 'Null entity star withdrawal', entity: null, rowNum: 26 });
        const worldCandIgnorePrivateWd = await insertFact({ claim: 'World cand ignores private wd', visibility: 'world', rowNum: 27 });
        const worldCandWorldWd = await insertFact({ claim: 'World cand matches world wd', visibility: 'world', rowNum: 28 });
        const wdUnbackedV1 = await insertFact({ claim: 'Withdrawn unbacked v1!', entity: 'Alice Unbacked', rowNum: 29 });
        const crossSourceIsolation = await insertFact({ claim: 'Cross source isolated claim', rowNum: 30 });
        const noDupUnpagedActive = await insertFact({ claim: 'Unpaged active fact claim', rowNum: 31 });

        await prefixRetire(s.engine, s.sourceId, [
          dupPrivateVsWorld, dupWorldVsPrivate, dupPunctuation, dupNullEntityMatch, noDupNullVsEntity,
          noDupDiffEntity, noDupDiffSpeaker, dupNullSpeakerOnActive, dupNullSpeakerOnCand, noDupLapsedActive,
          dupFutureValid, noDupOtherPage, wdEntityV2, wdStarV1, wdUnbackedOtherSubj, noWdUnbackedByMember,
          wdNullEntityStar, worldCandIgnorePrivateWd, worldCandWorldWd, wdUnbackedV1, crossSourceIsolation,
          noDupUnpagedActive,
        ], SLUG);

        // Retired candidates on MEMBER_SLUG and SCOPE_SLUG
        const memberWdOwn = await insertFact({ slug: MEMBER_SLUG, entity: SLUG, claim: 'Member own withdrawn claim', rowNum: 30 });
        const memberIgnoreStar = await insertFact({ slug: MEMBER_SLUG, entity: SLUG, claim: 'Member ignores star withdrawal', rowNum: 31 });
        const memberUnbackedIgnoreExt = await insertFact({ slug: MEMBER_SLUG, entity: 'Alice Unbacked', claim: 'Member unbacked ignores external wd', rowNum: 32 });
        await prefixRetire(s.engine, s.sourceId, [memberWdOwn, memberIgnoreStar, memberUnbackedIgnoreExt], MEMBER_SLUG);

        const scopeWdOwn = await insertFact({ slug: SCOPE_SLUG, entity: SLUG, claim: 'Scope own withdrawn claim', rowNum: 40 });
        await prefixRetire(s.engine, s.sourceId, [scopeWdOwn], SCOPE_SLUG);

        // Seed active facts AFTER retirement
        await insertFact({ claim: 'Alice drinks espresso', visibility: 'private', rowNum: 100 });
        await insertFact({ claim: 'Alice bikes to work', visibility: 'world', rowNum: 101 });
        await insertFact({ claim: '  alice   prefers dark roast coffee. ', visibility: 'world', rowNum: 102 });
        await insertFact({ claim: 'Unlinked note claim', entity: null, visibility: 'world', rowNum: 103 });
        await insertFact({ claim: 'Entity mismatch claim', entity: SLUG, visibility: 'private', rowNum: 104 });
        await insertFact({ claim: 'Different entity claim', entity: OTHER_SLUG, visibility: 'private', rowNum: 105 });
        await insertFact({ claim: 'Speaker split claim', attributedTo: 'assistant', rowNum: 106 });
        await insertFact({ claim: 'Null active speaker claim', attributedTo: null, rowNum: 107 });
        await insertFact({ claim: 'Null cand speaker claim', attributedTo: 'assistant', rowNum: 108 });
        await insertFact({ claim: 'Lapsed active claim', validUntil: '2020-01-01T00:00:00Z', rowNum: 109 });
        await insertFact({ claim: 'Future valid claim', validUntil: '2099-01-01T00:00:00Z', rowNum: 110 });
        await insertFact({ slug: OTHER_SLUG, claim: 'Active only on Bob page', rowNum: 111 });
        await insertFact({ sourceId: secondSourceId, claim: 'Cross source isolated claim', rowNum: 112 });
        await insertFact({ slug: null, claim: 'Unpaged active fact claim', rowNum: null });

        // Seed withdrawals
        await s.engine.executeRaw(
          `INSERT INTO fact_withdrawals (source_id, visibility, subject, fact_hash)
           VALUES
             ($1, 'private', $2, gbrain_fact_fingerprint('Withdrawn by entity v2')),
             ($1, 'private', '*', gbrain_fact_fingerprint_v1('Withdrawn by star v1!')),
             ($1, 'private', $3, gbrain_fact_fingerprint('Withdrawn unbacked claim')),
             ($1, 'private', $4, gbrain_fact_fingerprint('Unbacked safe from member wd')),
             ($1, 'private', '*', gbrain_fact_fingerprint('Null entity star withdrawal')),
             ($1, 'private', $4, gbrain_fact_fingerprint('Member own withdrawn claim')),
             ($1, 'private', '*', gbrain_fact_fingerprint('Member ignores star withdrawal')),
             ($1, 'private', $3, gbrain_fact_fingerprint('Member unbacked ignores external wd')),
             ($1, 'private', $5, gbrain_fact_fingerprint('Scope own withdrawn claim')),
             ($1, 'private', $2, gbrain_fact_fingerprint('World cand ignores private wd')),
             ($1, 'world', $2, gbrain_fact_fingerprint('World cand matches world wd')),
             ($1, 'private', $3, gbrain_fact_fingerprint_v1('Withdrawn unbacked v1!')),
             ($6, 'private', '*', gbrain_fact_fingerprint('Cross source isolated claim'))`,
          [s.sourceId, SLUG, OTHER_SLUG, MEMBER_SLUG, SCOPE_SLUG, secondSourceId],
        );

        seededIds = {
          dupPrivateVsWorld, dupWorldVsPrivate, dupPunctuation, dupNullEntityMatch, noDupNullVsEntity,
          noDupDiffEntity, noDupDiffSpeaker, dupNullSpeakerOnActive, dupNullSpeakerOnCand, noDupLapsedActive,
          dupFutureValid, noDupOtherPage, wdEntityV2, wdStarV1, wdUnbackedOtherSubj, noWdUnbackedByMember,
          wdNullEntityStar, worldCandIgnorePrivateWd, worldCandWorldWd, wdUnbackedV1, crossSourceIsolation,
          noDupUnpagedActive, memberWdOwn, memberIgnoreStar, memberUnbackedIgnoreExt, scopeWdOwn,
        };
      }, async ({ engine, sourceId }) => {
        const legacyRows = await engine.executeRaw<{ id: number | string; withdrawn: boolean; active_duplicate: boolean }>(
          LEGACY_CLASSIFY_SQL,
          [[sourceId], null, FACT_FENCE_KIND],
        );
        const legacyById = new Map(legacyRows.map(r => [Number(r.id), { withdrawn: r.withdrawn, active_duplicate: r.active_duplicate }]));

        const actual = await classifyUnwithdrawnFacts(engine, [sourceId]);
        const actualById = new Map(actual.map(c => [c.id, c]));

        // Verify exact match against both expected outcomes and the legacy reference SQL.
        const expectClass: Record<string, [UnwithdrawnFactClass, string]> = {
          dupPrivateVsWorld: ['excluded', 'active_duplicate'],
          dupWorldVsPrivate: ['excluded', 'active_duplicate'],
          dupPunctuation: ['excluded', 'active_duplicate'],
          dupNullEntityMatch: ['excluded', 'active_duplicate'],
          noDupNullVsEntity: ['evidenced', 'never_in_fence'],
          noDupDiffEntity: ['evidenced', 'never_in_fence'],
          noDupDiffSpeaker: ['evidenced', 'never_in_fence'],
          dupNullSpeakerOnActive: ['excluded', 'active_duplicate'],
          dupNullSpeakerOnCand: ['excluded', 'active_duplicate'],
          noDupLapsedActive: ['evidenced', 'never_in_fence'],
          dupFutureValid: ['excluded', 'active_duplicate'],
          noDupOtherPage: ['evidenced', 'never_in_fence'],
          wdEntityV2: ['excluded', 'withdrawn'],
          wdStarV1: ['excluded', 'withdrawn'],
          wdUnbackedOtherSubj: ['excluded', 'withdrawn'],
          noWdUnbackedByMember: ['evidenced', 'never_in_fence'],
          wdNullEntityStar: ['excluded', 'withdrawn'],
          worldCandIgnorePrivateWd: ['evidenced', 'never_in_fence'],
          worldCandWorldWd: ['excluded', 'withdrawn'],
          wdUnbackedV1: ['excluded', 'withdrawn'],
          crossSourceIsolation: ['evidenced', 'never_in_fence'],
          noDupUnpagedActive: ['evidenced', 'never_in_fence'],
          memberWdOwn: ['excluded', 'withdrawn'],
          memberIgnoreStar: ['evidenced', 'never_in_fence'],
          memberUnbackedIgnoreExt: ['evidenced', 'never_in_fence'],
          scopeWdOwn: ['excluded', 'withdrawn'],
        };

        for (const [name, [klass, reason]] of Object.entries(expectClass)) {
          const id = seededIds[name]!;
          const got = actualById.get(id);
          expect({ name, class: got?.class, reason: got?.reason }).toEqual({ name, class: klass, reason });
          const ref = legacyById.get(id);
          expect(ref).toBeDefined();
          expect({ name, withdrawn: reason === 'withdrawn', active_duplicate: reason === 'active_duplicate' }).toEqual({
            name, withdrawn: ref!.withdrawn, active_duplicate: ref!.active_duplicate,
          });
        }
      });
    }, 180_000);
  }
});
