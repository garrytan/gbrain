/**
 * The dead facts-absorb scan of doctor's facts_extraction_health check.
 *
 * 1. Protects: the statement returns the rows the previous NOT EXISTS statement
 *    returned (kept below as the reference), for unscoped and source-scoped runs;
 *    its work grows with the number of facts-absorb jobs, not with (dead jobs) x
 *    (completed jobs) once old failures have been redone; and with no failed job
 *    it does not read the completed ones.
 * 2. Fails if a later skipped, partly refused, other-page or other-source job
 *    supersedes a failure, if a job with no slug is superseded, or if the
 *    statement goes back to re-reading the completed jobs per dead job.
 * 3. test/doctor-facts-absorb-history-6761.test.ts covers the check's message
 *    and fix on a handful of jobs; nothing covered the statement's plan.
 * 4. No production seam: the statement is captured from a real run of the check.
 *    Rows read come from EXPLAIN ANALYZE, so nothing here depends on timing.
 *    Runs on PGLite always and on Postgres when DATABASE_URL names a test database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { factsExtractionEntry } from '../src/commands/doctor/checks/knowledge-health.ts';
import type { DoctorContext } from '../src/commands/doctor/context.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

interface Statement { sql: string; params: unknown[] | undefined }
interface Row { id: number | string; slug: string | null; source_id: string; status: string; persistence_request_id: string | null; result: unknown }

/** The statement the check ran before, verbatim. */
function referenceSql(scoped: boolean): string {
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
               AND COALESCE(k.result->>'skipped', '') = ''
               AND COALESCE(k.result->>'skipped_reason', '') = ''
               AND CASE WHEN jsonb_typeof(k.result->'refused') = 'array' THEN jsonb_array_length(k.result->'refused') = 0 ELSE true END
               AND CASE WHEN jsonb_typeof(k.result->'fence_refused') = 'number' THEN (k.result->>'fence_refused')::numeric = 0 ELSE true END
               AND k.id > j.id
               AND k.data->>'slug' = j.data->>'slug'
               AND COALESCE(k.data->>'sourceId', 'default') = COALESCE(j.data->>'sourceId', 'default'))
        ORDER BY j.id DESC
        LIMIT 101`;
}

/** Runs the real check and returns the dead-jobs statement it sent. */
async function statementOfCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Statement> {
  const seen: Statement[] = [];
  const proxy = new Proxy(engine, {
    get(target, prop, receiver) {
      if (prop === 'executeRaw') return (sql: string, params?: unknown[]) => {
        if (sql.includes('facts-absorb') && sql.includes("'dead', 'failed'")) seen.push({ sql, params });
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

type Status = 'dead' | 'failed' | 'completed' | 'cancelled';
interface Job { status: Status; slug?: string; source?: string; name?: string; result?: Record<string, unknown> }

/** Inserts the jobs with ids 1..n in the given order. */
async function seed(engine: BrainEngine, jobs: Job[]): Promise<void> {
  const rows = jobs.map((job, i) => ({ id: i + 1, name: job.name ?? 'facts-absorb', status: job.status,
    data: { ...(job.slug ? { slug: job.slug } : {}), ...(job.source ? { sourceId: job.source } : {}) },
    result: job.result ?? null }));
  await engine.executeRaw(`INSERT INTO minion_jobs (id, name, queue, status, submission_authority, data, result)
    SELECT (j->>'id')::bigint, j->>'name', 'default', j->>'status', '{"version":1,"kind":"application"}'::jsonb, j->'data', NULLIF(j->'result', 'null'::jsonb)
      FROM jsonb_array_elements($1::text::jsonb) j`, [JSON.stringify(rows)]);
}

const page = (name: string) => `notes/${name}-example`;
/** One entry per case: the jobs, and whether its first job is still unresolved. */
const CASES: Array<{ case: string; unresolved: boolean; jobs: Job[] }> = [
  { case: 'recent failure', unresolved: true, jobs: [{ status: 'dead', slug: page('recent') }] },
  { case: 'failed, not yet dead', unresolved: true, jobs: [{ status: 'failed', slug: page('failed') }] },
  { case: 'redone', unresolved: false, jobs: [{ status: 'dead', slug: page('redone') }, { status: 'completed', slug: page('redone'), result: { pages: 1 } }] },
  { case: 'redone, no result recorded', unresolved: false, jobs: [{ status: 'dead', slug: page('no-result') }, { status: 'completed', slug: page('no-result') }] },
  { case: 'redone with empty refusals', unresolved: false, jobs: [{ status: 'failed', slug: page('empty') }, { status: 'completed', slug: page('empty'), result: { refused: [], fence_refused: 0 } }] },
  { case: 'no slug, later job with no slug', unresolved: true, jobs: [{ status: 'dead' }, { status: 'completed' }] },
  { case: 'completed in another source', unresolved: true, jobs: [{ status: 'dead', slug: page('crossed') }, { status: 'completed', slug: page('crossed'), source: 'other' }] },
  { case: 'other source, unresolved', unresolved: true, jobs: [{ status: 'dead', slug: page('theirs'), source: 'other' }] },
  { case: 'other source, redone there', unresolved: false, jobs: [{ status: 'dead', slug: page('theirs-redone'), source: 'other' }, { status: 'completed', slug: page('theirs-redone'), source: 'other' }] },
  { case: 'no sourceId, redone as default', unresolved: false, jobs: [{ status: 'dead', slug: page('implicit') }, { status: 'completed', slug: page('implicit'), source: 'default' }] },
  { case: 'completed before the failure', unresolved: true, jobs: [{ status: 'completed', slug: page('earlier') }, { status: 'dead', slug: page('earlier') }] },
  { case: 'later run skipped', unresolved: true, jobs: [{ status: 'dead', slug: page('skipped') }, { status: 'completed', slug: page('skipped'), result: { skipped: 'no_key' } }] },
  { case: 'later run skipped with a reason', unresolved: true, jobs: [{ status: 'dead', slug: page('reason') }, { status: 'completed', slug: page('reason'), result: { skipped_reason: 'halted' } }] },
  { case: 'later run partly refused', unresolved: true, jobs: [{ status: 'dead', slug: page('refused') }, { status: 'completed', slug: page('refused'), result: { refused: ['x'] } }] },
  { case: 'later run refused at the fence', unresolved: true, jobs: [{ status: 'dead', slug: page('fence') }, { status: 'completed', slug: page('fence'), result: { fence_refused: 2 } }] },
  { case: 'another job name completed', unresolved: true, jobs: [{ status: 'dead', slug: page('other-name') }, { status: 'completed', slug: page('other-name'), name: 'sync' }] },
  { case: 'later run cancelled', unresolved: true, jobs: [{ status: 'dead', slug: page('cancelled') }, { status: 'cancelled', slug: page('cancelled') }] },
  { case: 'superseded twice over', unresolved: false, jobs: [{ status: 'dead', slug: page('twice') }, { status: 'failed', slug: page('twice') }, { status: 'completed', slug: page('twice') }] },
  { case: 'completed, then a skip', unresolved: false, jobs: [{ status: 'dead', slug: page('then-skip') }, { status: 'completed', slug: page('then-skip') }, { status: 'completed', slug: page('then-skip'), result: { skipped: 'fresh' } }] },
];

interface PlanNode { 'Actual Rows'?: number; 'Actual Loops'?: number; 'Rows Removed by Filter'?: number; 'Rows Removed by Join Filter'?: number; Plans?: PlanNode[] }
/** Rows every plan node produced or discarded, over all its loops. */
function rowsTouched(node: PlanNode): number {
  const own = ((node['Actual Rows'] ?? 0) + (node['Rows Removed by Filter'] ?? 0) + (node['Rows Removed by Join Filter'] ?? 0)) * (node['Actual Loops'] ?? 0);
  return (node.Plans ?? []).reduce((sum, child) => sum + rowsTouched(child), own);
}

for (const backend of testBackends()) describe(`doctor dead facts-absorb scan (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  let engine: BrainEngine;
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(databaseUrl));
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);
  beforeEach(async () => { await engine.executeRaw('TRUNCATE minion_jobs CASCADE'); });

  const scopes: Array<[string, string[] | undefined]> = [['every source', undefined], ['default', ['default']], ['other', ['other']], ['both', ['default', 'other']]];
  for (const [name, sourceIds] of scopes) test(`same rows as the previous statement: ${name}`, async () => {
    await seed(engine, CASES.flatMap(c => c.jobs));
    const statement = await statementOfCheck(engine, sourceIds);
    const got = await engine.executeRaw<Row>(statement.sql, statement.params);
    expect(got).toEqual(await engine.executeRaw<Row>(referenceSql(sourceIds !== undefined), statement.params));
    let next = 1;
    const expected: number[] = [];
    for (const c of CASES) {
      // The case's failure is its first dead or failed job.
      const at = c.jobs.findIndex(j => j.status === 'dead' || j.status === 'failed');
      if (c.unresolved && (!sourceIds || sourceIds.includes(c.jobs[at]!.source ?? 'default'))) expected.push(next + at);
      next += c.jobs.length;
    }
    expect(expected.length).toBeGreaterThan(0);
    expect(got.map(r => Number(r.id))).toEqual(expected.reverse());
  }, 60_000);

  test('same rows as the previous statement past the scan limit: the newest 101', async () => {
    await seed(engine, Array.from({ length: 260 }, (_, i): Job => i < 130
      ? { status: i % 2 ? 'failed' : 'dead', slug: page(`p${i}`) }
      : { status: 'completed', slug: page(`p${i - 130}`), ...(i % 10 ? { result: { skipped: 'no_key' } } : {}) }));
    const statement = await statementOfCheck(engine);
    const got = await engine.executeRaw<Row>(statement.sql, statement.params);
    expect(got).toHaveLength(101);
    expect(got).toEqual(await engine.executeRaw<Row>(referenceSql(false), statement.params));
  }, 60_000);

  async function rowsTouchedByCheck(): Promise<number> {
    await engine.executeRaw('ANALYZE minion_jobs');
    const statement = await statementOfCheck(engine);
    const rows = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (ANALYZE, TIMING OFF, FORMAT JSON) ${statement.sql}`, statement.params);
    const raw = rows[0]!['QUERY PLAN'];
    return rowsTouched((typeof raw === 'string' ? JSON.parse(raw) : raw)[0].Plan as PlanNode);
  }

  test('failures that were all redone later are read once, not once per failure', async () => {
    const failures = 1200;
    await seed(engine, Array.from({ length: failures * 2 }, (_, i): Job => i < failures
      ? { status: 'dead', slug: page(`p${i}`) }
      : { status: 'completed', slug: page(`p${i - failures}`), result: { pages: 1 } }));
    const touched = await rowsTouchedByCheck();
    console.log(`[dead-scan ${backend}] rows touched: ${touched} for ${failures * 2} jobs`);
    expect(touched).toBeLessThan(failures * 2 * 20);
  }, 180_000);

  test('with no failed job the completed jobs are not read into the scan', async () => {
    const completed = 2400;
    await seed(engine, Array.from({ length: completed }, (_, i): Job => ({ status: 'completed', slug: page(`p${i}`), result: { pages: 1 } })));
    // Looking for the oldest failure may scan the table once; anything above that is the completed jobs being keyed.
    expect(await rowsTouchedByCheck()).toBeLessThan(completed * 1.5);
  }, 60_000);
});
