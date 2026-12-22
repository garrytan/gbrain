/**
 * #12131: `factsAbsorbJobsStillDead` and `persistentWriterContention` in
 * `src/commands/doctor/checks/knowledge-health.ts` run in a single pass over
 * `minion_jobs` (bounded by the oldest dead job / deferral) instead of a
 * correlated `NOT EXISTS` that degenerates into a quadratic scan once old
 * failures have been retried, when doctor is scoped to a source, or under
 * hot-page writer contention.
 *
 * 1. Protects: exact row-level equivalence with the original `NOT EXISTS`
 *    semantics (status filtering, usable-completion JSONB predicates, NULL vs
 *    empty-string slugs, source scoping, scan-cap truncation, and timestamp
 *    boundary), linear row-touch counts under `EXPLAIN (ANALYZE, FORMAT JSON)`
 *    on both PGLite and Postgres, and zero completed-job scan when no dead job
 *    or deferral needs matching.
 * 2. Fails on master: the `EXPLAIN ANALYZE` linear-scan assertions fail on both
 *    `factsAbsorbJobsStillDead` (nested loop over 1,200 dead x 1,200 completed)
 *    and `persistentWriterContention` (merge anti-join mark/restore over 1,200
 *    hot-page deferrals x 1,200 historical completions) on both engines.
 * 3. No production seam: statements are captured by wrapping `engine.executeRaw`
 *    passed to `factsExtractionEntry.run`, with zero schema changes.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { LATEST_VERSION } from '../src/core/migrate.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { Check } from '../src/commands/doctor.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends, type TestBackend } from './helpers/test-backends.ts';

interface CapturedSql {
  sql: string;
  params?: unknown[];
}

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Actual Rows'?: number;
  'Actual Loops'?: number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  Plans?: PlanNode[];
}

const REFERENCE_USABLE_COMPLETION_SQL = `
  COALESCE(k.result->>'skipped', '') = ''
  AND COALESCE(k.result->>'skipped_reason', '') = ''
  AND CASE WHEN jsonb_typeof(k.result->'refused') = 'array' THEN jsonb_array_length(k.result->'refused') = 0 ELSE true END
  AND CASE WHEN jsonb_typeof(k.result->'fence_refused') = 'number' THEN (k.result->>'fence_refused')::numeric = 0 ELSE true END
`;

function referenceDeadSql(scoped: boolean): string {
  return `SELECT j.id,
         j.data->>'slug' AS slug,
         COALESCE(j.data->>'sourceId', 'default') AS source_id,
         j.status,
         j.data->>'persistence_request_id' AS persistence_request_id,
         j.result
    FROM minion_jobs j
   WHERE j.name = 'facts-absorb' AND j.status IN ('dead', 'failed')
     ${scoped ? "AND COALESCE(j.data->>'sourceId', 'default') = ANY($1::text[])" : ''}
     AND NOT EXISTS (
       SELECT 1 FROM minion_jobs k
        WHERE k.name = 'facts-absorb' AND k.status = 'completed'
          AND ${REFERENCE_USABLE_COMPLETION_SQL}
          AND k.id > j.id
          AND k.data->>'slug' = j.data->>'slug'
          AND COALESCE(k.data->>'sourceId', 'default') = COALESCE(j.data->>'sourceId', 'default'))
   ORDER BY j.id DESC
   LIMIT 101`;
}

function referenceContentionSql(scoped: boolean): string {
  return `SELECT l.source_id, COUNT(*)::int AS n, MIN(l.created_at) AS oldest
    FROM ingest_log l
   WHERE l.source_type = 'facts:absorb'
     AND l.created_at >= now() - INTERVAL '24 hours'
     AND split_part(l.summary, ':', 1) = $1
     ${scoped ? 'AND l.source_id = ANY($2::text[])' : ''}
     AND NOT EXISTS (
       SELECT 1 FROM minion_jobs k
        WHERE k.name = 'facts-absorb' AND k.status = 'completed' AND k.finished_at >= l.created_at
          AND ${REFERENCE_USABLE_COMPLETION_SQL}
          AND k.data->>'slug' = l.source_ref AND COALESCE(k.data->>'sourceId', 'default') = l.source_id)
   GROUP BY l.source_id
  HAVING COUNT(*) > 10 OR MIN(l.created_at) < now() - INTERVAL '1 hour'
   ORDER BY l.source_id`;
}

function sumRowsTouched(node: PlanNode): number {
  const self =
    ((node['Actual Rows'] ?? 0) +
      (node['Rows Removed by Filter'] ?? 0) +
      (node['Rows Removed by Join Filter'] ?? 0)) *
    (node['Actual Loops'] ?? 1);
  return self + (node.Plans ?? []).reduce((acc, child) => acc + sumRowsTouched(child), 0);
}

function minionJobsScanLoops(node: PlanNode, predicate: (n: PlanNode) => boolean): number {
  let loops = predicate(node) ? (node['Actual Loops'] ?? 0) : 0;
  for (const child of node.Plans ?? []) loops += minionJobsScanLoops(child, predicate);
  return loops;
}

async function explainRoot(engine: BrainEngine, sql: string, params?: unknown[]): Promise<PlanNode> {
  const rows = await engine.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(
    `EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`,
    params,
  );
  return rows[0]!['QUERY PLAN'][0]!.Plan;
}

async function runDoctorCapturingSql(
  engine: BrainEngine,
  sourceIds?: string[],
): Promise<{ check: Check; statements: CapturedSql[] }> {
  const statements: CapturedSql[] = [];
  const wrapped = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') {
        return <T>(sql: string, params?: unknown[]): Promise<T[]> => {
          statements.push({ sql, params });
          return target.executeRaw<T>(sql, params);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const checks = (await factsExtractionEntry.run({
    engine: wrapped,
    progress: { heartbeat() {} },
    ...(sourceIds !== undefined ? { sourceIds } : {}),
  } as unknown as DoctorContext)) as Check[];
  expect(checks).toHaveLength(1);
  return { check: checks[0]!, statements };
}

function findCapturedDeadStatement(statements: CapturedSql[]): CapturedSql {
  const found = statements.find(
    (s) => s.sql.includes('minion_jobs') && s.sql.includes("'dead'") && s.sql.includes("'failed'"),
  );
  expect(found).toBeDefined();
  return found!;
}

function findCapturedContentionStatement(statements: CapturedSql[]): CapturedSql {
  const found = statements.find(
    (s) => s.sql.includes('minion_jobs') && s.sql.includes('ingest_log') && s.sql.includes('HAVING COUNT(*) > 10'),
  );
  expect(found).toBeDefined();
  return found!;
}

async function insertJob(
  engine: BrainEngine,
  opts: {
    status: string;
    data: Record<string, unknown>;
    result?: Record<string, unknown> | null;
    finishedAtSql?: string;
    name?: string;
  },
): Promise<number> {
  const finishedExpr = opts.finishedAtSql ?? 'now()';
  const [row] = await engine.executeRaw<{ id: number }>(
    `INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
     VALUES ($1, 'default', $2, $3::text::jsonb, $4::text::jsonb, now(), ${finishedExpr}, '{"kind":"local"}'::jsonb)
     RETURNING id`,
    [
      opts.name ?? 'facts-absorb',
      opts.status,
      JSON.stringify(opts.data),
      opts.result === undefined ? '{}' : opts.result === null ? null : JSON.stringify(opts.result),
    ],
  );
  return Number(row!.id);
}

async function insertDeferral(
  engine: BrainEngine,
  sourceId: string,
  slug: string,
  createdAtSql: string,
  reason = WRITE_DEFERRED_UNADMITTED,
): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary, created_at)
     VALUES ($1, 'facts:absorb', $2, '[]'::jsonb, $3, ${createdAtSql})`,
    [sourceId, slug, `${reason}: writer busy`],
  );
}

for (const backend of testBackends()) {
  describe(`#12131 single-pass doctor facts-absorb scans (${backend})`, () => {
    let engine: BrainEngine;
    let closeDb: () => Promise<void>;

    beforeAll(async () => {
      if (backend === 'postgres') {
        const pg = await isolatedPersistencePostgres(requirePostgresTestDatabase());
        engine = pg.engine;
        closeDb = pg.close;
      } else {
        const pglite = new PGLiteEngine();
        await pglite.connect({});
        await pglite.initSchema();
        engine = pglite;
        closeDb = () => pglite.disconnect();
      }
    }, 60_000);

    afterAll(async () => {
      await closeDb();
    });

    beforeEach(async () => {
      await engine.executeRaw('TRUNCATE minion_jobs, ingest_log RESTART IDENTITY CASCADE');
      await engine.setConfig('version', String(LATEST_VERSION));
    });

    test('factsAbsorbJobsStillDead matches reference NOT EXISTS row-for-row across all edge cases (unscoped, single-source, multi-source, scan cap)', async () => {
      // 1. Earlier completion followed by dead job -> stays unresolved.
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/earlier-only', sourceId: 'default' } });
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/earlier-only', sourceId: 'default' } });

      // 2. Dead job superseded by later usable completion -> excluded.
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/superseded-dead', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/superseded-dead', sourceId: 'default' }, result: { refused: [], fence_refused: 0 } });

      // 3. Failed job superseded by later usable completion with missing sourceId -> excluded.
      await insertJob(engine, { status: 'failed', data: { slug: 'notes/superseded-failed' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/superseded-failed', sourceId: 'default' }, result: null });

      // 4. Two dead jobs with a usable completion between them -> earlier superseded, later unresolved.
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/sandwich', sourceId: 'src-a' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/sandwich', sourceId: 'src-a' } });
      await insertJob(engine, { status: 'failed', data: { slug: 'notes/sandwich', sourceId: 'src-a' } });

      // 5. Unusable completions (skipped, skipped:false stringified, skipped_reason, refused[], fence_refused>0) never supersede.
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/skipped-true', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/skipped-true', sourceId: 'default' }, result: { skipped: true } });

      await insertJob(engine, { status: 'dead', data: { slug: 'notes/skipped-false', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/skipped-false', sourceId: 'default' }, result: { skipped: false } });

      await insertJob(engine, { status: 'dead', data: { slug: 'notes/skipped-reason', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/skipped-reason', sourceId: 'default' }, result: { skipped_reason: 'empty' } });

      await insertJob(engine, { status: 'dead', data: { slug: 'notes/refused-array', sourceId: 'src-a' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/refused-array', sourceId: 'src-a' }, result: { refused: [{ slug: 'x' }] } });

      await insertJob(engine, { status: 'dead', data: { slug: 'notes/fence-refused', sourceId: 'src-b' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/fence-refused', sourceId: 'src-b' }, result: { fence_refused: 2 } });

      // 6. Non-numeric fence_refused follows existing ELSE true semantics -> supersedes.
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/fence-string', sourceId: 'src-b' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/fence-string', sourceId: 'src-b' }, result: { fence_refused: '1' } });

      // 7. Other-source completion does not supersede.
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/cross-source', sourceId: 'src-a' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/cross-source', sourceId: 'src-b' } });

      // 8. NULL slug dead job stays unresolved even if a NULL-slug completed job runs later.
      await insertJob(engine, { status: 'dead', data: { sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { sourceId: 'default' } });

      // 9. Empty-string slug is distinct from NULL and IS superseded by a later empty-string completion.
      await insertJob(engine, { status: 'dead', data: { slug: '', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', data: { slug: '', sourceId: 'default' } });

      // 10. Non-terminal / cancelled / other-name jobs never count as dead or superseding.
      await insertJob(engine, { status: 'cancelled', data: { slug: 'notes/cancelled', sourceId: 'default' } });
      await insertJob(engine, { status: 'dead', data: { slug: 'notes/non-completed-later', sourceId: 'default' } });
      await insertJob(engine, { status: 'waiting', data: { slug: 'notes/non-completed-later', sourceId: 'default' } });
      await insertJob(engine, { status: 'cancelled', data: { slug: 'notes/non-completed-later', sourceId: 'default' } });
      await insertJob(engine, { status: 'completed', name: 'other-job', data: { slug: 'notes/non-completed-later', sourceId: 'default' } });

      for (const scope of [undefined, ['default'], ['src-a'], ['src-a', 'src-b']] as const) {
        const { statements } = await runDoctorCapturingSql(engine, scope ? [...scope] : undefined);
        const captured = findCapturedDeadStatement(statements);
        const actual = await engine.executeRaw<Record<string, unknown>>(captured.sql, captured.params);
        const expected = await engine.executeRaw<Record<string, unknown>>(
          referenceDeadSql(scope !== undefined),
          scope !== undefined ? [[...scope]] : undefined,
        );
        expect(actual).toEqual(expected);
      }

      // 11. Scan cap (> 100 unresolved rows) returns exact top 101 rows matching reference query.
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'dead',
               jsonb_build_object('slug', 'notes/cap-' || g, 'sourceId', 'src-cap'),
               '{}'::jsonb, now(), now(), '{"kind":"local"}'::jsonb
          FROM generate_series(1, 105) g
      `);
      const { check, statements } = await runDoctorCapturingSql(engine, ['src-cap']);
      const captured = findCapturedDeadStatement(statements);
      const actual = await engine.executeRaw<Record<string, unknown>>(captured.sql, captured.params);
      const expected = await engine.executeRaw<Record<string, unknown>>(referenceDeadSql(true), [['src-cap']]);
      expect(actual).toHaveLength(101);
      expect(actual).toEqual(expected);
      expect(check.status).toBe('warn');
      expect(check.details?.facts_absorb).toMatchObject({ jobs_still_dead: 100, truncated: true });
    });

    test('persistentWriterContention matches reference NOT EXISTS row-for-row across boundaries, unusable completions, and source scopes', async () => {
      const exactTs = new Date(Date.now() - 2 * 3600_000).toISOString();

      // 1. Exact timestamp equality (finished_at = created_at) covers the deferral.
      await insertDeferral(engine, 'src-covered', 'notes/exact-eq', `'${exactTs}'::timestamptz`);
      await insertJob(engine, {
        status: 'completed',
        data: { slug: 'notes/exact-eq', sourceId: 'src-covered' },
        finishedAtSql: `'${exactTs}'::timestamptz`,
      });

      // 2. Completion finished strictly before deferral does NOT cover; NULL finished_at does NOT cover.
      await insertDeferral(engine, 'src-old', 'notes/before-only', "now() - INTERVAL '2 hours'");
      await insertJob(engine, {
        status: 'completed',
        data: { slug: 'notes/before-only', sourceId: 'src-old' },
        finishedAtSql: "now() - INTERVAL '3 hours'",
      });
      await insertJob(engine, {
        status: 'completed',
        data: { slug: 'notes/before-only', sourceId: 'src-old' },
        finishedAtSql: 'NULL',
      });

      // 3. Unusable completions (skipped, skipped_reason, refused, fence_refused) and other-source completions do NOT cover.
      await insertDeferral(engine, 'src-unusable', 'notes/u1', "now() - INTERVAL '2 hours'");
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/u1', sourceId: 'src-unusable' }, result: { skipped: true } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/u1', sourceId: 'src-unusable' }, result: { skipped_reason: 'empty' } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/u1', sourceId: 'src-unusable' }, result: { refused: [{ slug: 'x' }] } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/u1', sourceId: 'src-unusable' }, result: { fence_refused: 1 } });
      await insertJob(engine, { status: 'completed', data: { slug: 'notes/u1', sourceId: 'other-src' } });

      // 4. Two deferrals for the same slug with a usable completion between them: older covered, newer uncovered.
      // 11 recent uncovered deferrals cross the >10 threshold on 'default'.
      await insertDeferral(engine, 'default', 'notes/mid', "now() - INTERVAL '2 hours'");
      await insertJob(engine, {
        status: 'completed',
        data: { slug: 'notes/mid' }, // missing sourceId coalesces to 'default'
        finishedAtSql: "now() - INTERVAL '1 hour'",
      });
      for (let i = 0; i < 11; i++) {
        await insertDeferral(engine, 'default', `notes/burst-${i}`, "now() - INTERVAL '5 minutes'");
      }

      // 5. Exactly 10 recent uncovered deferrals stay under both thresholds (>10 and >1h).
      for (let i = 0; i < 10; i++) {
        await insertDeferral(engine, 'src-quiet', `notes/q-${i}`, "now() - INTERVAL '5 minutes'");
      }

      for (const scope of [undefined, ['default'], ['src-old', 'src-unusable'], ['src-covered', 'src-quiet']] as const) {
        const { statements } = await runDoctorCapturingSql(engine, scope ? [...scope] : undefined);
        const captured = findCapturedContentionStatement(statements);
        const actual = await engine.executeRaw<Record<string, unknown>>(captured.sql, captured.params);
        const expected = await engine.executeRaw<Record<string, unknown>>(
          referenceContentionSql(scope !== undefined),
          scope !== undefined ? [WRITE_DEFERRED_UNADMITTED, [...scope]] : [WRITE_DEFERRED_UNADMITTED],
        );
        expect(actual).toEqual(expected);
      }
    });

    test('factsAbsorbJobsStillDead stays linear (no dead x completed nested loop) on 1,200 retried failures, unscoped and scoped', async () => {
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'dead',
               jsonb_build_object('slug', 'notes/retried-' || g, 'sourceId', 'default'),
               '{}'::jsonb, now() - INTERVAL '3 hours', now() - INTERVAL '3 hours', '{"kind":"local"}'::jsonb
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'completed',
               jsonb_build_object('slug', 'notes/retried-' || g, 'sourceId', 'default'),
               '{}'::jsonb, now() - INTERVAL '1 hour', now() - INTERVAL '30 minutes', '{"kind":"local"}'::jsonb
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw('ANALYZE minion_jobs');

      for (const scope of [undefined, ['default']] as const) {
        const { check, statements } = await runDoctorCapturingSql(engine, scope ? [...scope] : undefined);
        const captured = findCapturedDeadStatement(statements);
        const root = await explainRoot(engine, captured.sql, captured.params);
        const touched = sumRowsTouched(root);
        // Master's correlated NOT EXISTS touches ~1,444,200 rows here (1,200 x 1,200);
        // a single-pass window scan stays well under 80,000 rows on both engines.
        expect(touched).toBeLessThan(80_000);
        expect(check.status).toBe('ok');
      }
    }, 30_000);

    test('persistentWriterContention stays linear on 1,200 hot-page deferrals with both historical and in-window earlier completions, unscoped and scoped', async () => {
      // One older deferral on another page widens MIN(created_at) to 3h ago so the 1,200 in-window
      // completions (finished 2h ago) must enter the window pass, while 1,200 3-day-old historical
      // completions are excluded by the lower bound.
      await insertDeferral(engine, 'default', 'notes/anchor-old', "now() - INTERVAL '3 hours'");
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'completed',
               jsonb_build_object('slug', 'notes/hot-page', 'sourceId', 'default'),
               '{}'::jsonb, now() - INTERVAL '3 days', now() - INTERVAL '3 days', '{"kind":"local"}'::jsonb
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'completed',
               jsonb_build_object('slug', 'notes/hot-page', 'sourceId', 'default'),
               '{}'::jsonb, now() - INTERVAL '2 hours', now() - INTERVAL '2 hours', '{"kind":"local"}'::jsonb
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw(`
        INSERT INTO ingest_log (source_id, source_type, source_ref, pages_updated, summary, created_at)
        SELECT 'default', 'facts:absorb', 'notes/hot-page', '[]'::jsonb,
               '${WRITE_DEFERRED_UNADMITTED}: writer busy', now() - INTERVAL '1 hour'
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw('ANALYZE minion_jobs');
      await engine.executeRaw('ANALYZE ingest_log');

      for (const scope of [undefined, ['default']] as const) {
        const { check, statements } = await runDoctorCapturingSql(engine, scope ? [...scope] : undefined);
        const captured = findCapturedContentionStatement(statements);
        const root = await explainRoot(engine, captured.sql, captured.params);
        const touched = sumRowsTouched(root);
        // Master's NOT EXISTS Merge Anti Join re-scans 1,200 x 2,400 = 2,880,000+ rows here;
        // the bounded single-pass window scan stays well under 80,000 rows on both engines.
        expect(touched).toBeLessThan(80_000);
        expect(check.status).toBe('warn');
        expect(check.details).toMatchObject({
          persistent_writer_contention: [{ source_id: 'default', deferred: 1201 }],
        });
      }
    }, 30_000);

    test('healthy queues (zero dead jobs, NULL-slug-only dead jobs, zero deferrals) skip scanning completed minion_jobs', async () => {
      await engine.executeRaw(`
        INSERT INTO minion_jobs (name, queue, status, data, result, created_at, finished_at, submission_authority)
        SELECT 'facts-absorb', 'default', 'completed',
               jsonb_build_object('slug', 'notes/healthy-' || g, 'sourceId', 'default'),
               '{}'::jsonb, now() - INTERVAL '1 hour', now() - INTERVAL '30 minutes', '{"kind":"local"}'::jsonb
          FROM generate_series(1, 1200) g
      `);
      await engine.executeRaw('ANALYZE minion_jobs');

      // 1. Zero dead jobs: completed arm never executes.
      const { statements: zeroDeadStmts } = await runDoctorCapturingSql(engine);
      const deadSql = findCapturedDeadStatement(zeroDeadStmts);
      const zeroDeadRoot = await explainRoot(engine, deadSql.sql, deadSql.params);
      expect(sumRowsTouched(zeroDeadRoot)).toBeLessThan(100);

      // 2. Only a NULL-slug dead job: still unresolved, and completed arm still never scans the 1,200 completed jobs.
      await insertJob(engine, { status: 'dead', data: { sourceId: 'default' } });
      await engine.executeRaw('ANALYZE minion_jobs');
      const { check: nullSlugCheck, statements: nullSlugStmts } = await runDoctorCapturingSql(engine);
      const nullSlugSql = findCapturedDeadStatement(nullSlugStmts);
      const nullSlugRoot = await explainRoot(engine, nullSlugSql.sql, nullSlugSql.params);
      expect(sumRowsTouched(nullSlugRoot)).toBeLessThan(100);
      expect(nullSlugCheck.status).toBe('warn');
      expect(nullSlugCheck.details?.facts_absorb).toMatchObject({ jobs_still_dead: 1 });

      // 3. Capture persistentWriterContention SQL once, then clear ingest_log and verify 0 minion_jobs scans.
      await insertDeferral(engine, 'default', 'notes/tmp', "now() - INTERVAL '2 hours'");
      const { statements: contStmts } = await runDoctorCapturingSql(engine);
      const contSql = findCapturedContentionStatement(contStmts);
      await engine.executeRaw('DELETE FROM ingest_log');
      await engine.executeRaw('ANALYZE ingest_log');
      const zeroDeferredRoot = await explainRoot(engine, contSql.sql, contSql.params);
      const mjLoops = minionJobsScanLoops(zeroDeferredRoot, (n) => n['Relation Name'] === 'minion_jobs');
      expect(mjLoops).toBe(0);
    }, 30_000);
  });
}
