/**
 * The bookkeeping reads that run while nothing happens (`gbrain sources writer status`, `gbrain sync status`,
 * `gbrain jobs stats`) must not read finished requests and jobs: both tables keep their history, so such a read grows
 * with the brain's age. Each is held to the answer of the statement it replaced and to the rows its plan touches.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../src/core/engine.ts';
import { MinionQueue } from '../src/core/minions/queue.ts';
import { readWriterDiagnostics } from '../src/core/persistence/diagnostics.ts';
import { readSyncStatus } from '../src/core/persistence/sync-status.ts';
import { listIncompleteSyncReceipts } from '../src/core/persistence/checkpoint-validation.ts';
import { listWriterVersions, saveWriterVersions } from '../src/core/persistence/writer-versions.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const FINISHED = 6_000, HOSTS = [randomUUID(), randomUUID(), randomUUID()], WORKTREES = [randomUUID(), randomUUID(), randomUUID()];
const OPEN = "('queued','deferred','running','recovering')", SYNC = "COALESCE(r.intent->>'kind','') LIKE 'managed_sync_%'";

interface Plan { 'Relation Name'?: string; 'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number; 'Rows Removed by Index Recheck'?: number; Plans?: Plan[] }
const touched = (plan: Plan, table: string): number => (plan['Relation Name'] === table
  ? (plan['Actual Rows'] + (plan['Rows Removed by Filter'] ?? 0) + (plan['Rows Removed by Index Recheck'] ?? 0)) * plan['Actual Loops'] : 0)
  + (plan.Plans ?? []).reduce((sum, child) => sum + touched(child, table), 0);

/** Runs `read` and returns its answer with the rows of `table` its SELECT statements touched. */
async function rowsRead<T>(engine: BrainEngine, table: string, read: (engine: BrainEngine) => Promise<T>): Promise<{ answer: T; rows: number }> {
  const sent: Array<[string, unknown[] | undefined]> = [];
  const answer = await read(new Proxy(engine, { get(target, key) {
    if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: never) => { sent.push([sql, params]); return target.executeRaw(sql, params, opts); };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } }));
  let rows = 0;
  for (const [sql, params] of sent) {
    if (!sql.includes(table) || !/^\s*(SELECT|WITH)/.test(sql)) continue;
    const [row] = await engine.executeRaw<{ 'QUERY PLAN': string | Array<{ Plan: Plan }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    const plan = typeof row!['QUERY PLAN'] === 'string' ? JSON.parse(row!['QUERY PLAN']) as Array<{ Plan: Plan }> : row!['QUERY PLAN'];
    rows += touched(plan[0]!.Plan, table);
  }
  return { answer, rows };
}

for (const backend of testBackends()) describe(`bookkeeping reads (${backend})`, () => {
  let engine: BrainEngine, close: () => Promise<void>, incarnation: string;

  beforeAll(async () => {
    ({ engine, close } = await isolatedSharedSkillsEngine(backend === 'postgres' ? requirePostgresTestDatabase() : undefined));
    incarnation = (await engine.executeRaw<{ incarnation: string }>("SELECT incarnation::text AS incarnation FROM sources WHERE id='default'"))[0]!.incarnation;
    await engine.executeRaw('INSERT INTO persistence_worktrees (id,owner_host_id) SELECT * FROM unnest($1::uuid[],$2::uuid[])', [WORKTREES, HOSTS]);
    await engine.executeRaw("INSERT INTO persistence_source_bindings (source_id,source_incarnation,worktree_id) VALUES ('default',$1::uuid,$2::uuid)", [incarnation, WORKTREES[0]]);
    // Worktree 1 holds sync and other writes, 2 only sync writes of two incarnations, 3 nothing. Every 40th request waited three hours, so later ones finished first.
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,intent,authority,state,intent_bytes,terminal_reservation,
        created_at,completed_at,published_at,admitter_host_id,admitter_version,consumer_host_id,consumer_version,error_detail)
      SELECT CASE WHEN g%7=0 THEN 'application' ELSE 'local_cli' END,'p'||g%3,gen_random_uuid(),CASE WHEN g%5=0 THEN 'put_page' ELSE 'submit_job' END,'default',CASE WHEN g%4=1 THEN $3::uuid ELSE $1::uuid END,'s'||g,($2::uuid[])[1+g%2],'d',
        jsonb_build_object('kind',CASE WHEN g%5=0 AND g%2=0 THEN 'managed_file_import' WHEN g%3=0 THEN 'managed_sync_delete' ELSE 'managed_sync_import' END),'{}'::jsonb,CASE WHEN g%50=7 THEN 'failed' ELSE 'committed' END,0,0,
        at,at+wait,CASE WHEN g%6<>0 THEN at+wait-interval '1 second' END,($4::uuid[])[1+g%3],'0.60.'||g/100||'.0',($4::uuid[])[1+g%2],'0.60.'||g/100||'.0',CASE WHEN g%50=7 THEN '{"step":"write"}'::jsonb END
      FROM (SELECT g,now()-($5::int-g)*interval '2 minutes' AS at,CASE WHEN g%40=0 AND g<$5::int-200 THEN interval '3 hours' ELSE interval '20 seconds' END AS wait FROM generate_series(1,$5::int) g ORDER BY g) x`,
    [incarnation, WORKTREES, randomUUID(), HOSTS, FINISHED]);
    // Open ones in every state, and finished ones that still hold a recovery record, one of them from a sync just now.
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,worktree_id,digest,intent,authority,state,intent_bytes,terminal_reservation,recovery,blocked_reason,completed_at,compacted)
      SELECT 'local_cli','p0',gen_random_uuid(),'submit_job','default',$1::uuid,'o'||row_number() OVER (),$2::uuid,'d',CASE WHEN x.compacted THEN NULL ELSE '{"kind":"managed_sync_import"}'::jsonb END,'{}'::jsonb,x.state,0,0,x.recovery::jsonb,x.reason,CASE WHEN x.state='committed' THEN now() END,x.compacted
      FROM (VALUES ('queued',NULL,NULL,false),('deferred',NULL,NULL,false),('running',NULL,'writer_busy',false),('recovering','{"a":1}','recovery_required',false),('committed','{"a":1}','unexpected_file_bytes',false),('committed',NULL,NULL,true)) x(state,recovery,reason,compacted)`,
    [incarnation, WORKTREES[0]]);
    await engine.executeRaw('ALTER TABLE minion_jobs DISABLE TRIGGER minion_queue_protocol');
    await engine.executeRaw(`INSERT INTO minion_jobs (name,queue,status,created_at,started_at,finished_at,updated_at,lock_until)
      SELECT 'job'||g%4,CASE WHEN g%200=0 THEN 'dream-inline-'||g WHEN g%9=0 THEN 'other' ELSE 'default' END,status,at,at,CASE WHEN status IN ('completed','failed','dead','cancelled') THEN GREATEST(at,now()-($1::int-g)*interval '10 minutes') END,
        GREATEST(at,now()-($1::int-g)*interval '10 minutes'),CASE WHEN g%2=0 THEN now()+interval '1 hour' ELSE now()-interval '1 hour' END
      FROM (SELECT g,now()-($1::int-g)*interval '10 minutes'-CASE WHEN g%30=0 THEN interval '3 days' ELSE interval '0' END AS at,
        CASE WHEN g>$1::int-6 THEN 'active' WHEN g>$1::int-30 OR g%1000=0 THEN 'waiting' WHEN g%11=0 THEN 'failed' WHEN g%13=0 THEN 'dead' WHEN g%17=0 THEN 'cancelled' ELSE 'completed' END AS status FROM generate_series(1,$1::int) g) x`, [FINISHED]);
    await engine.executeRaw('ALTER TABLE minion_jobs ENABLE TRIGGER minion_queue_protocol');
    await engine.executeRaw('ANALYZE');
  }, 120_000);
  afterAll(async () => { await close?.(); }, 60_000);

  test('writer status counts open requests and names the last finished one without reading the finished', async () => {
    const before = await engine.executeRaw<Record<string, unknown>>(`SELECT w.id,COUNT(r.id) FILTER (WHERE r.state='queued')::integer AS queued,COUNT(r.id) FILTER (WHERE r.state='running')::integer AS running,
      COUNT(r.id) FILTER (WHERE r.state='recovering')::integer AS recovering,MIN(r.created_at) FILTER (WHERE r.state IN ${OPEN}) AS oldest_request_at,(MAX(r.sequence) FILTER (WHERE r.state='committed'))::text AS last_completed_sequence
      FROM persistence_worktrees w LEFT JOIN persistence_requests r ON r.worktree_id=w.id GROUP BY w.id ORDER BY w.id`);
    const blockers = await engine.executeRaw<{ request_id: string }>(`SELECT request_id FROM persistence_requests WHERE state IN ${OPEN} OR blocked_reason IS NOT NULL OR recovery IS NOT NULL ORDER BY sequence LIMIT 100`);
    const { answer, rows } = await rowsRead(engine, 'persistence_requests', async e => await readWriterDiagnostics(e) as unknown as { worktrees: Array<Record<string, unknown>>; blockers: Array<{ request_id: string }> });
    expect(answer.worktrees.map(row => Object.fromEntries(Object.keys(before[0]!).map(key => [key, row[key]])))).toEqual(before);
    expect(before.map(row => row.last_completed_sequence === null).sort()).toEqual([false, false, true]);
    expect(answer.blockers.map(row => row.request_id)).toEqual(blockers.map(row => row.request_id));
    expect(blockers).toHaveLength(5);
    expect(rows).toBeLessThan(FINISHED / 4);
  }, 60_000);

  test('the last finished sync request is found when an earlier one finishes after it', async () => {
    const highest = async () => (await engine.executeRaw<{ at: string }>("SELECT MAX(sequence)::text AS at FROM persistence_requests WHERE worktree_id=$1::uuid AND state='committed'", [WORKTREES[1]]))[0]!.at;
    const shown = async () => ((await readWriterDiagnostics(engine)).worktrees as unknown as Array<{ id: string; last_completed_sequence: string }>).find(row => row.id === WORKTREES[1])!.last_completed_sequence;
    const [late] = await engine.executeRaw<{ id: string; at: Date }>(`SELECT r.id,r.completed_at AS at FROM persistence_requests r WHERE worktree_id=$1::uuid AND state='committed' AND ${SYNC} ORDER BY sequence OFFSET 2400 LIMIT 1`, [WORKTREES[1]]);
    await engine.executeRaw('UPDATE persistence_requests SET completed_at=now() WHERE id=$1::uuid', [late!.id]);
    expect(await shown()).toBe(await highest());
    await engine.executeRaw('UPDATE persistence_requests SET completed_at=$2::timestamptz WHERE id=$1::uuid', [late!.id, late!.at]);
    expect(await shown()).toBe(await highest());
  }, 60_000);

  test('sync status counts the last ten minutes without reading older requests', async () => {
    const [before] = await engine.executeRaw<{ n: number; at: Date }>(`SELECT count(*)::int AS n,(SELECT max(r.completed_at) FROM persistence_source_bindings b JOIN persistence_requests r ON r.worktree_id=b.worktree_id AND r.source_incarnation=b.source_incarnation
        WHERE b.source_id='default' AND r.state='committed' AND ${SYNC}) AS at FROM persistence_requests WHERE source_id='default' AND state='committed' AND intent->>'kind' IN ('managed_sync_import','managed_sync_delete') AND completed_at>now()-interval '10 minutes'`);
    const { answer, rows } = await rowsRead(engine, 'persistence_requests', e => readSyncStatus(e, 'default', { detail: false }));
    expect(before!.n).toBeGreaterThan(1);
    expect(answer.committed_last_10m).toBe(before!.n);
    expect(new Date(answer.last_committed_at!).getTime()).toBe(new Date(before!.at).getTime());
    expect(rows).toBeLessThan(FINISHED / 10);
  }, 60_000);

  test('the requests that hold a checkpoint are listed without reading the others', async () => {
    const [worktree] = await engine.executeRaw<{ id: string }>('SELECT worktree_id::text AS id FROM persistence_requests WHERE worktree_id IS NOT NULL LIMIT 1');
    const { rows } = await rowsRead(engine, 'persistence_requests', e => listIncompleteSyncReceipts(e, worktree!.id, 'no-such-run'));
    expect(rows).toBeLessThan(FINISHED / 10);
  }, 60_000);

  test('jobs stats counts its window without reading older jobs', async () => {
    const since = new Date(Date.now() - 86_400_000);
    // Postgres may read a table this small whole by choice; without that choice only an index that knows the window stays under the limit.
    const { answer, rows } = await engine.transaction(async tx => {
      await tx.executeRaw('SET LOCAL enable_seqscan=off');
      return rowsRead(tx, 'minion_jobs', e => new MinionQueue(e).getStats({ since }));
    });
    const types = await engine.executeRaw<Record<string, unknown>>(`SELECT name,count(*) FILTER (WHERE created_at>=$1)::int AS total,count(*) FILTER (WHERE created_at>=$1 AND status='completed')::int AS completed,count(*) FILTER (WHERE created_at>=$1 AND status='failed')::int AS failed,
      count(*) FILTER (WHERE created_at>=$1 AND status='dead')::int AS dead,count(*) FILTER (WHERE finished_at>=$1 AND status='completed')::int AS drained_completed,count(*) FILTER (WHERE finished_at>=$1 AND status='failed')::int AS drained_failed,
      count(*) FILTER (WHERE finished_at>=$1 AND status='dead')::int AS drained_dead,count(*) FILTER (WHERE finished_at>=$1 AND status='cancelled')::int AS drained_cancelled,count(*) FILTER (WHERE status='waiting')::int AS waiting_now FROM minion_jobs GROUP BY name ORDER BY name`, [since.toISOString()]);
    expect([...answer.by_type].sort((a, b) => a.name.localeCompare(b.name)).map(row => Object.fromEntries(Object.keys(types[0]!).map(key => [key, row[key as keyof typeof row]])))).toEqual(types as never);
    const queues = await engine.executeRaw<Record<string, unknown>>(`SELECT CASE WHEN queue LIKE 'dream-inline-%' THEN 'dream-inline' ELSE queue END AS queue,count(DISTINCT queue)::int AS queues,count(*) FILTER (WHERE status='waiting')::int AS waiting_now,count(*) FILTER (WHERE status='active')::int AS active_now,
      count(*) FILTER (WHERE created_at>=$1)::int AS total FROM minion_jobs WHERE created_at>=$1 OR status IN ('waiting','active') GROUP BY 1 ORDER BY 1`, [since.toISOString()]);
    expect(answer.by_queue.map(({ queue, queues, waiting_now, active_now, total }) => ({ queue, queues, waiting_now, active_now, total }))).toEqual(queues as never);
    const [wedge] = await engine.executeRaw<{ active_healthy: number; waiting: number; last: string }>(`SELECT count(*) FILTER (WHERE status='active' AND lock_until>now())::int AS active_healthy,count(*) FILTER (WHERE status='waiting')::int AS waiting,
      (max(updated_at) FILTER (WHERE status='completed'))::text AS last FROM minion_jobs WHERE queue='default'`);
    expect(answer.wedge).toMatchObject({ active_healthy: wedge!.active_healthy, waiting: wedge!.waiting, last_completed_at: wedge!.last });
    // Two reads still go through every row, both inside an index: the count per status and the one that finds the window.
    expect(rows).toBeLessThan(FINISHED * 2.5);
  }, 60_000);

  test('the writer versions of all requests are read by the upkeep once an hour, then only what is new', async () => {
    const expected = async () => (await engine.executeRaw<{ role: string; host_id: string | null; principal: string; version: string | null; last_seen: Date }>(`SELECT * FROM (SELECT DISTINCT ON (admitter_host_id,principal_kind,principal_id) 'admitter' AS role,admitter_host_id::text AS host_id,
        principal_kind||':'||principal_id AS principal,admitter_version AS version,created_at AS last_seen FROM persistence_requests ORDER BY admitter_host_id,principal_kind,principal_id,created_at DESC) a
      UNION ALL SELECT * FROM (SELECT DISTINCT ON (consumer_host_id,principal_kind,principal_id) 'consumer' AS role,consumer_host_id::text AS host_id,principal_kind||':'||principal_id AS principal,consumer_version AS version,COALESCE(published_at,completed_at) AS last_seen
      FROM persistence_requests WHERE state='committed' ORDER BY consumer_host_id,principal_kind,principal_id,COALESCE(published_at,completed_at) DESC) c`)).map(row => JSON.stringify([row.role, row.host_id, row.principal, row.version, new Date(row.last_seen).toISOString()])).sort();
    const shown = (rows: Awaited<ReturnType<typeof listWriterVersions>>) => rows.map(row => JSON.stringify([row.role, row.host_id, row.principal, row.version, row.last_seen])).sort();
    await engine.executeRaw("DELETE FROM op_checkpoints WHERE op='writer-versions'");
    expect(shown(await listWriterVersions(engine))).toEqual(await expected());
    const saved = () => engine.executeRaw<{ at: string }>("SELECT updated_at::text AS at FROM op_checkpoints WHERE op='writer-versions'");
    expect(await saved()).toEqual([]);
    // A brain that keeps few requests reads them all each time and saves nothing.
    await saveWriterVersions(new Proxy(engine, { get: (target, key) => key === 'executeRaw' ? async (sql: string, params?: unknown[]) => /max\(sequence\)/.test(sql) ? [{ requests: 4_999 }] : target.executeRaw(sql, params) : Reflect.get(target, key, target) }));
    expect(await saved()).toEqual([]);
    await saveWriterVersions(engine);
    const first = await saved();
    expect(first).toHaveLength(1);
    await saveWriterVersions(engine);
    expect(await saved()).toEqual(first);
    // Another process within the hour, for example a restarted server, leaves the saved answer alone.
    await saveWriterVersions(new Proxy(engine, {}));
    expect(await saved()).toEqual(first);
    await engine.executeRaw(`INSERT INTO persistence_requests (principal_kind,principal_id,request_id,operation,source_id,source_incarnation,slug,digest,authority,state,intent_bytes,terminal_reservation,completed_at,admitter_host_id,admitter_version,consumer_host_id,consumer_version)
      SELECT 'local_cli',p,gen_random_uuid(),'put_page','default',$1::uuid,'n','d','{}'::jsonb,'committed',0,0,now(),$2::uuid,'9.0.0.0',$2::uuid,'9.0.0.0' FROM unnest(ARRAY['p1','new']) p`, [incarnation, HOSTS[0]]);
    const again = await rowsRead(engine, 'persistence_requests', e => listWriterVersions(e));
    expect(shown(again.answer)).toEqual(await expected());
    expect(again.answer.filter(row => row.version === '9.0.0.0')).toHaveLength(4);
    expect(again.rows).toBeLessThan(FINISHED / 10);
    await saveWriterVersions(engine, Date.now() + 3_600_000);
    expect(await saved()).not.toEqual(first);
    expect(shown(await listWriterVersions(engine))).toEqual(await expected());
    expect((await listWriterVersions(engine, 3)).map(row => row.last_seen)).toEqual(again.answer.slice(0, 3).map(row => row.last_seen));
  }, 60_000);
});
