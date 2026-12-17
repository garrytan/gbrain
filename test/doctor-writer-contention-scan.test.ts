/**
 * The persistent-writer-contention scan of doctor's facts_extraction_health check.
 *
 * 1. Protects: the statement returns the rows the previous NOT EXISTS statement
 *    returned (kept below as the reference), per source, unscoped and scoped; and
 *    its work grows with deferrals plus completed jobs, not with their product.
 * 2. Fails if an earlier, skipped, partly refused, unfinished, other-page or
 *    other-source job clears a deferral, if a job finishing at the deferral's own
 *    timestamp stops clearing it, if the reporting threshold moves, or if the
 *    statement goes back to re-reading the completed jobs per deferral.
 * 3. test/doctor-facts-absorb-contention-6778.test.ts covers the check's message
 *    and fix on a handful of rows; nothing covered the statement's plan.
 * 4. No production seam: the statement is captured from a real run of the check.
 *    Rows read come from EXPLAIN ANALYZE, so nothing here depends on timing.
 *    Runs on PGLite always and on Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { WRITE_DEFERRED_UNADMITTED } from '../src/core/facts/absorb-log.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

interface Statement { sql: string; params: unknown[] | undefined }
interface Row { source_id: string; n: number; oldest: string | Date }

/** The statement the check ran before, verbatim. */
function referenceSql(scoped: boolean): string {
  return `SELECT l.source_id, COUNT(*)::int AS n, MIN(l.created_at) AS oldest
         FROM ingest_log l
        WHERE l.source_type = 'facts:absorb'
          AND l.created_at >= now() - INTERVAL '24 hours'
          AND split_part(l.summary, ':', 1) = $1
          ${scoped ? 'AND l.source_id = ANY($2::text[])' : ''}
          AND NOT EXISTS (
            SELECT 1 FROM minion_jobs j
             WHERE j.name = 'facts-absorb' AND j.status = 'completed' AND j.finished_at >= l.created_at
               AND COALESCE(j.result->>'skipped', '') = ''
               AND COALESCE(j.result->>'skipped_reason', '') = ''
               AND CASE WHEN jsonb_typeof(j.result->'refused') = 'array' THEN jsonb_array_length(j.result->'refused') = 0 ELSE true END
               AND CASE WHEN jsonb_typeof(j.result->'fence_refused') = 'number' THEN (j.result->>'fence_refused')::numeric = 0 ELSE true END
               AND j.data->>'slug' = l.source_ref AND COALESCE(j.data->>'sourceId', 'default') = l.source_id)
        GROUP BY l.source_id
       HAVING COUNT(*) > 10 OR MIN(l.created_at) < now() - INTERVAL '1 hour'
        ORDER BY l.source_id`;
}

/** Runs the real check and returns the contention statement it sent. */
async function statementOfCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Statement> {
  const seen: Statement[] = [];
  const proxy = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') return (sql: string, params?: unknown[]) => {
        if (sql.includes('ingest_log') && sql.includes('minion_jobs')) seen.push({ sql, params });
        return target.executeRaw(sql, params);
      };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  await factsExtractionEntry.run({ engine: proxy, sourceIds, progress: { heartbeat() {} } } as unknown as DoctorContext);
  expect(seen).toHaveLength(1);
  return seen[0]!;
}

interface Deferral { source: string; slug: string; hoursAgo: number; reason?: string; type?: string }
interface Job { slug?: string; source?: string; hoursAgo: number | null; name?: string; status?: string; result?: Record<string, unknown> }

/** Every timestamp is an offset from one instant, so a job can finish at exactly a deferral's time. */
async function seed(engine: BrainEngine, deferrals: Deferral[], jobs: Job[]): Promise<void> {
  const base = new Date().toISOString();
  await engine.executeRaw(`INSERT INTO ingest_log (source_id, source_type, source_ref, summary, created_at)
    SELECT r->>'source', COALESCE(r->>'type', 'facts:absorb'), r->>'slug', COALESCE(r->>'reason', $3) || ': synthetic',
           $2::timestamptz - (r->>'hoursAgo')::float8 * interval '1 hour'
      FROM jsonb_array_elements($1::text::jsonb) r`, [JSON.stringify(deferrals), base, WRITE_DEFERRED_UNADMITTED]);
  const rows = jobs.map(job => ({ name: job.name ?? 'facts-absorb', status: job.status ?? 'completed', hoursAgo: job.hoursAgo,
    data: { ...(job.slug ? { slug: job.slug } : {}), ...(job.source ? { sourceId: job.source } : {}) }, result: job.result ?? null }));
  await engine.executeRaw(`INSERT INTO minion_jobs (name, queue, status, submission_authority, data, result, finished_at)
    SELECT r->>'name', 'default', r->>'status', '{"version":1,"kind":"application"}'::jsonb, r->'data', NULLIF(r->'result', 'null'::jsonb),
           $2::timestamptz - (r->>'hoursAgo')::float8 * interval '1 hour'
      FROM jsonb_array_elements($1::text::jsonb) r`, [JSON.stringify(rows), base]);
}

const slug = 'notes/page-example';
/** One source per case, so the statement's per-source count says which deferrals stayed unresolved. */
const CASES: Array<{ source: string; unresolved: number; deferrals: Array<Omit<Deferral, 'source'>>; jobs: Array<Omit<Job, 'source'> & { source?: string | null }> }> = [
  { source: 'no-job', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [] },
  { source: 'completed-after', unresolved: 0, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2 }] },
  { source: 'completed-before', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 4 }] },
  { source: 'completed-at-the-same-instant', unresolved: 0, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 3 }] },
  { source: 'no-finish-time', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: null }] },
  { source: 'skipped', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, result: { skipped: 'no_key' } }] },
  { source: 'skipped-with-a-reason', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, result: { skipped_reason: 'halted' } }] },
  { source: 'partly-refused', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, result: { refused: ['x'] } }] },
  { source: 'refused-at-the-fence', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, result: { fence_refused: 2 } }] },
  { source: 'empty-refusals', unresolved: 0, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, result: { refused: [], fence_refused: 0 } }] },
  { source: 'other-page', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug: 'notes/another-example', hoursAgo: 2 }] },
  { source: 'job-without-slug', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ hoursAgo: 2 }] },
  { source: 'job-in-another-source', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, source: 'elsewhere' }] },
  { source: 'default', unresolved: 0, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, source: null }] },
  { source: 'another-job-name', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, name: 'sync' }] },
  { source: 'job-dead', unresolved: 1, deferrals: [{ slug, hoursAgo: 3 }], jobs: [{ slug, hoursAgo: 2, status: 'dead' }] },
  { source: 'deferred-again-after', unresolved: 2, deferrals: [{ slug, hoursAgo: 6 }, { slug, hoursAgo: 3 }, { slug, hoursAgo: 2 }], jobs: [{ slug, hoursAgo: 4 }] },
  { source: 'older-than-a-day', unresolved: 0, deferrals: [{ slug, hoursAgo: 25 }], jobs: [] },
  { source: 'other-reason', unresolved: 0, deferrals: [{ slug, hoursAgo: 3, reason: 'write_refused' }], jobs: [] },
  { source: 'other-log-type', unresolved: 0, deferrals: [{ slug, hoursAgo: 3, type: 'sync' }], jobs: [] },
  { source: 'ten-recent', unresolved: 0, deferrals: Array.from({ length: 10 }, (_, i) => ({ slug: `${slug}-${i}`, hoursAgo: 0.2 })), jobs: [] },
  { source: 'eleven-recent', unresolved: 11, deferrals: Array.from({ length: 11 }, (_, i) => ({ slug: `${slug}-${i}`, hoursAgo: 0.2 })), jobs: [] },
  { source: 'eleven-recent-one-cleared', unresolved: 0, deferrals: Array.from({ length: 11 }, (_, i) => ({ slug: `${slug}-${i}`, hoursAgo: 0.2 })), jobs: [{ slug: `${slug}-0`, hoursAgo: 0.1 }] },
];

interface PlanNode { 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; Plans?: PlanNode[] }
/** Rows every plan node produced or discarded, over all its loops. */
function rowsTouched(node: PlanNode): number {
  const own = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * (node['Actual Loops'] ?? 0);
  return (node.Plans ?? []).reduce((sum, child) => sum + rowsTouched(child), own);
}

for (const backend of testBackends()) describe(`doctor writer contention scan (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  beforeEach(async () => {
    await engine.executeRaw('TRUNCATE minion_jobs CASCADE');
    await engine.executeRaw('TRUNCATE ingest_log');
  });

  const sources = CASES.map(c => c.source);
  const scopes: Array<[string, string[] | undefined]> = [['every source', undefined], ['all of them by name', sources],
    ['two sources', ['default', 'no-job']], ['a source with nothing unresolved', ['completed-after']]];
  for (const [name, sourceIds] of scopes) test(`same rows as the previous statement: ${name}`, async () => {
    await seed(engine,
      CASES.flatMap(c => c.deferrals.map(d => ({ ...d, source: c.source }))),
      // A job belongs to its case's source unless it names another one; `null` leaves sourceId out, which means default.
      CASES.flatMap(c => c.jobs.map(j => ({ ...j, source: j.source === null ? undefined : j.source ?? c.source }))));
    const statement = await statementOfCheck(engine, sourceIds);
    const got = await engine.executeRaw<Row>(statement.sql, statement.params);
    expect(got).toEqual(await engine.executeRaw<Row>(referenceSql(sourceIds !== undefined), statement.params));
    const expected = Object.fromEntries(CASES.filter(c => c.unresolved > 0 && (!sourceIds || sourceIds.includes(c.source))).map(c => [c.source, c.unresolved]));
    expect(Object.fromEntries(got.map(r => [r.source_id, Number(r.n)]))).toEqual(expected);
  }, 60_000);

  async function rowsTouchedByCheck(): Promise<number> {
    await engine.executeRaw('ANALYZE minion_jobs');
    await engine.executeRaw('ANALYZE ingest_log');
    const statement = await statementOfCheck(engine);
    const rows = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.sql}`, statement.params);
    const raw = rows[0]!['QUERY PLAN'];
    return rowsTouched((typeof raw === 'string' ? JSON.parse(raw) : raw)[0].Plan as PlanNode);
  }

  test('completed jobs are read once, not once per deferral', async () => {
    const deferrals = 400, jobs = 2400;
    await seed(engine,
      Array.from({ length: deferrals }, (_, i) => ({ source: 'default', slug: `notes/deferred-${i}`, hoursAgo: 5 })),
      Array.from({ length: jobs }, (_, i) => ({ slug: `notes/other-${i}`, hoursAgo: 2, result: { pages: 1 } })));
    const touched = await rowsTouchedByCheck();
    console.log(`[writer-contention ${backend}] rows touched: ${touched} for ${deferrals} deferrals and ${jobs} completed jobs`);
    expect(touched).toBeLessThan((deferrals + jobs) * 20);
  }, 180_000);

  test('completed jobs older than every deferral are not read into the scan', async () => {
    const jobs = 2400;
    await seed(engine, [{ source: 'default', slug, hoursAgo: 3 }],
      Array.from({ length: jobs }, (_, i) => ({ slug: `notes/old-${i}`, hoursAgo: 48, result: { pages: 1 } })));
    // One pass over the jobs table to apply the time bound; anything well above that is the old jobs being keyed.
    expect(await rowsTouchedByCheck()).toBeLessThan(jobs * 1.5);
  }, 60_000);
});
