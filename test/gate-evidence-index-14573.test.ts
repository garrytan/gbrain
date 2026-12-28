/**
 * #14573 (reported by @andreineacsu): before a large page is saved, GBrain checks which versions wrote in the last seven
 * days. On default planner settings that check read the whole write journal twice, although it has an index for each half.
 *
 * Pinned on both engines: it returns what the statement it replaced returns, and it reads the journal through its indexes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { SEGMENTED_GATE_EVIDENCE_SQL } from '../src/core/engine-sql/writer-versions.ts';
import { testBackends } from './helpers/test-backends.ts';

const DAYS = 7;
const ROWS = 40_000;
const PRINCIPAL = 'gate14573-example';

/** The statement before #14573. */
const BEFORE = `WITH win AS (SELECT now()-($1::double precision*interval '1 day') AS since)
  SELECT 'admitter' AS role,r.admitter_host_id::text AS host_id,r.principal_kind||':'||r.principal_id AS principal,r.admitter_version AS version,
    COALESCE(r.admitter_segment_reader,false) AS segment_reader,MAX(r.created_at) AS last_seen,COUNT(*)::integer AS requests,MIN(r.created_at) AS first_seen
  FROM persistence_requests r CROSS JOIN win WHERE r.created_at>=win.since GROUP BY 2,3,4,5
  UNION ALL
  SELECT 'consumer',COALESCE(r.consumer_host_id,w.owner_host_id)::text,r.principal_kind||':'||r.principal_id,r.consumer_version,
    COALESCE(r.consumer_segment_reader,false),MAX(COALESCE(r.published_at,r.completed_at)),COUNT(*)::integer,MIN(COALESCE(r.published_at,r.completed_at))
  FROM persistence_requests r LEFT JOIN persistence_worktrees w ON w.id=r.worktree_id CROSS JOIN win
  WHERE r.state='committed' AND COALESCE(r.published_at,r.completed_at)>=win.since GROUP BY 2,3,4,5
  UNION ALL
  SELECT 'importer',l.writer_host_id::text,'ingest:'||l.source_type,l.writer_version,l.writer_segment_reader IS TRUE,MAX(l.created_at),COUNT(*)::integer,MIN(l.created_at)
  FROM ingest_log l CROSS JOIN win WHERE l.created_at>=win.since GROUP BY 2,3,4,5
  UNION ALL
  SELECT 'resident',c.host_id::text,'process:'||c.kind,c.version,COALESCE(c.segment_reader,false),MAX(c.renewed_at),COUNT(*)::integer,MIN(c.started_at)
  FROM persistence_consumers c CROSS JOIN win WHERE c.renewed_at>=win.since GROUP BY 2,3,4,5`;

interface PlanNode { 'Node Type': string; 'Relation Name'?: string; 'Index Name'?: string; 'Plan Rows': number; Plans?: PlanNode[] }
const nodesOf = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodesOf)];

for (const backend of testBackends()) describe(`the check for older writers reads the last week of the journal only #14573 (${backend})`, () => {
  let engine: BrainEngine;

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
    // One row in 25 is from the last week, in no order on disk; some were never published, some ended without a commit,
    // one in 90 committed rows has no end time at all, and a few are stamped ahead of the clock.
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind, principal_id, request_id, operation, source_id, source_incarnation, slug, digest, authority, intent_bytes, terminal_reservation,
        state, created_at, completed_at, published_at, admitter_version, consumer_version, admitter_host_id, consumer_host_id, admitter_segment_reader, consumer_segment_reader)
      SELECT 'local_cli', $1, gen_random_uuid(), 'put_page', 'default', (SELECT incarnation FROM sources WHERE id = 'default'), 'notes/n' || n, 'd', '{}'::jsonb, 1, 1,
             CASE WHEN n % 40 = 0 THEN 'failed' ELSE 'committed' END, t, CASE WHEN n % 90 <> 1 THEN t + interval '2 days' END,
             CASE WHEN n % 90 = 1 THEN NULL WHEN n % 700 = 2 THEN 'infinity'::timestamptz WHEN n % 3 = 0 THEN t + interval '1 day' END,
             '0.60.' || n % 5, '0.60.' || n % 4, ('00000000-0000-4000-8000-00000000000' || n % 3)::uuid, CASE WHEN n % 2 = 0 THEN '00000000-0000-4000-8000-000000000009'::uuid END, n % 2 = 0, CASE WHEN n % 3 = 0 THEN n % 2 = 0 END
        FROM (SELECT n, now() - (n - 200) * interval '6 minutes 18 seconds' AS t FROM generate_series(1, $2::int) n ORDER BY md5(n::text)) q`, [PRINCIPAL, ROWS]);
    await engine.executeRaw(`INSERT INTO ingest_log (source_type, source_ref, pages_updated, summary, writer_version, writer_segment_reader, created_at)
      SELECT 'gate14573', 'ref', '[]'::jsonb, 's', '0.60.' || n % 3, CASE n % 3 WHEN 0 THEN true WHEN 1 THEN false END, now() - n * interval '1 day' FROM generate_series(0, 20) n`);
    for (const t of ['persistence_requests', 'ingest_log']) await engine.executeRaw(`ANALYZE ${t}`);
  }, 240_000);

  afterAll(async () => {
    if (backend !== 'postgres') return void await engine?.disconnect();
    const { teardownDB } = await import('./e2e/helpers.ts');
    try {
      await engine.executeRaw('DELETE FROM persistence_requests WHERE principal_id = $1', [PRINCIPAL]);
      await engine.executeRaw(`DELETE FROM ingest_log WHERE source_type = 'gate14573'`);
    } finally {
      await teardownDB();
    }
  });

  test('it returns the same writers, counts and times as before', async () => {
    const total: number[] = [];
    for (const days of [0, 1, DAYS, 60, 10_000]) await engine.transaction(async tx => {
      const [now, before] = [SEGMENTED_GATE_EVIDENCE_SQL, BEFORE].map(sql => tx.executeRaw<{ row: string; requests: number }>(`SELECT to_jsonb(e)::text AS row, e.requests FROM (${sql}) e ORDER BY 1`, [days]));
      const rows = await now!;
      expect(rows.map(r => r.row), `${days} days`).toEqual((await before!).map(r => r.row));
      total.push(rows.reduce((sum, r) => sum + Number(r.requests), 0));
    });
    for (let i = 1; i < total.length; i++) expect(total[i]!).toBeGreaterThan(total[i - 1]!);
  }, 120_000);

  test('Postgres expects a small part of the journal, and reads it through its two indexes', async () => {
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': unknown }>(`EXPLAIN (FORMAT JSON) ${SEGMENTED_GATE_EVIDENCE_SQL}`, [DAYS]);
    const raw = row!['QUERY PLAN'];
    const nodes = nodesOf(((typeof raw === 'string' ? JSON.parse(raw) : raw) as Array<{ Plan: PlanNode }>)[0]!.Plan);
    const journal = nodes.filter(n => n['Relation Name'] === 'persistence_requests');
    expect(journal.filter(n => n['Node Type'] === 'Seq Scan')).toEqual([]);
    // With an estimate of a third of the journal or more, the size of an index or of the rows decides whether all of it is read.
    expect(journal).toHaveLength(2);
    for (const scan of journal) expect(scan['Plan Rows']).toBeLessThan(ROWS / 10);
    const used = nodes.map(n => n['Index Name']).filter(Boolean);
    expect(used).toContain('persistence_requests_created');
    expect(used).toContain('persistence_requests_committed_seen');
  }, 60_000);
});
