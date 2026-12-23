/** The statements of persistence/owner-retirement.ts (#12976); the writes run in its transaction, with the counter rows locked. */
import type { BrainEngine } from '../engine.ts';
import type { RecoveryRecord, WriteRequest } from '../persistence/model.ts';
import type { TopologyChange } from '../persistence/topology-receipts.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

const OPEN_WRITES = "worktree_id=ANY($1::uuid[]) AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)";
const TERMINAL = "state IN ('committed','conflict','failed','cancelled')";
/** Started on the old machine: a file, or on a `canonical: git` source a commit whose row never followed, may already hold it. */
const HALF_FINISHED = "(recovery IS NOT NULL OR publication_started OR state='recovering' OR COALESCE(outcome->'persistence'->>'landed_before_row','')='true')";
const TOO_LARGE = "intent->'body_ref'->>'kind'='staging' AND (intent->'body_ref'->>'bytes')::bigint>$2";
const OPEN_EFFECTS = "e.worktree_id=ANY($1::uuid[]) AND (e.state IN ('queued','running') OR e.recovery IS NOT NULL)";

/** Tells the v360 triggers that this gbrain knows about retired owners; an older one never says so and stays shut out. */
export const declareRetiredOwnerAware = (db: { query(sql: string): Promise<unknown> }): Promise<unknown> => db.query("SELECT set_config('gbrain.retired_owner_aware','1',false)");

/** Read through the row's json: a preview of a brain older than v360 has no such column and lists nobody. */
export async function readRetiredHosts(engine: RawSql): Promise<string[]> {
  const [row] = await engine.executeRaw<{ hosts: string[] | null }>("SELECT to_jsonb(b)->'retired_hosts' AS hosts FROM persistence_brain b WHERE singleton=1");
  return row?.hosts ?? [];
}

export async function readOwnedWorktrees(engine: RawSql): Promise<Array<{ id: string; owner: string; sources: string[] | null }>> {
  return engine.executeRaw(`SELECT w.id::text AS id, w.owner_host_id::text AS owner,
      (SELECT array_agg(b.source_id ORDER BY b.source_id) FROM persistence_source_bindings b WHERE b.worktree_id=w.id) AS sources
    FROM persistence_worktrees w WHERE w.state<>'retired' AND w.owner_host_id IS NOT NULL ORDER BY w.id`);
}

export async function countOpenWrites(engine: RawSql, worktrees: string[], keepable: number): Promise<{ waiting: number; half_finished: number; check_files: string[]; large_uploads: string[]; recoveries: RecoveryRecord[] }> {
  const [row] = await engine.executeRaw<{ waiting: number; half: number; files: string[] | null; large: string[] | null; recoveries: RecoveryRecord[] | null }>(`SELECT (count(*) FILTER (WHERE NOT ${TERMINAL}))::int AS waiting,
      (count(*) FILTER (WHERE NOT ${TERMINAL} AND ${HALF_FINISHED}))::int AS half, array_agg(DISTINCT source_id||':'||slug) FILTER (WHERE ${TERMINAL}) AS files,
      array_agg(source_id||':'||slug||' (request '||request_id||')') FILTER (WHERE NOT ${TERMINAL} AND ${TOO_LARGE}) AS large, jsonb_agg(recovery) FILTER (WHERE recovery IS NOT NULL) AS recoveries
    FROM persistence_requests WHERE ${OPEN_WRITES}`, [worktrees, keepable]);
  return { waiting: Number(row.waiting), half_finished: Number(row.half), check_files: row.files ?? [], large_uploads: row.large ?? [], recoveries: row.recoveries ?? [] };
}

/** Puts an upload's text into the request that waits for it, in place of the reference to its parts, and counts its size: the request reserved room for the reference only. */
export async function keepUploadText(tx: RawSql, id: string, key: 'content' | 'text', text: string): Promise<void> {
  await tx.executeRaw(`WITH kept AS (UPDATE persistence_requests SET intent=(intent-'body_ref')||jsonb_build_object($2::text,$3::text),terminal_reservation=terminal_reservation+$4 WHERE id=$1::uuid RETURNING principal_kind||':'||principal_id AS who)
    UPDATE persistence_counters SET terminal_bytes=terminal_bytes+$4 FROM kept WHERE key IN ('brain','principal:'||who)`, [id, key, text, Buffer.byteLength(JSON.stringify(text))]);
}

export async function readOpenEffects(engine: RawSql, worktrees: string[]): Promise<Array<{ kind: string; source_id: string; count: number; pages: string[] }>> {
  return engine.executeRaw(`SELECT e.kind, r.source_id, count(*)::int AS count, (array_agg(DISTINCT r.slug))[1:50] AS pages
    FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE ${OPEN_EFFECTS} GROUP BY e.kind, r.source_id ORDER BY r.source_id, e.kind`, [worktrees]);
}

/** A lost owner's removals of private text that did not reach every file or its Git commit, any other follow-up work stopped inside a file, and the full copy a finished write to a very large page left beside it. */
export async function readUnfinishedRemovals(engine: RawSql, worktrees: string[]): Promise<Array<{ id: string; kind: string; state: string; source_id: string; request_id: string; pages: string }>> {
  return engine.executeRaw(`SELECT e.id::text AS id, e.kind, e.state, r.source_id, r.request_id::text AS request_id, COALESCE((SELECT string_agg(s#>>'{}',', ') FROM jsonb_path_query(e.data,'$.targets[*].slug') s),r.slug) AS pages
    FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE e.worktree_id=ANY($1::uuid[]) AND (e.recovery IS NOT NULL OR e.kind IN ('withdrawal-mirror','git')
      AND e.state<>'committed' AND NOT e.data ? 'settled' AND EXISTS (SELECT 1 FROM persistence_effects m WHERE m.request_id=e.request_id AND m.kind='withdrawal-mirror'))
    UNION ALL SELECT id::text, 'large-file cleanup', state, source_id, request_id::text, slug FROM persistence_requests
      WHERE worktree_id=ANY($1::uuid[]) AND state='committed' AND jsonb_path_exists(recovery,'$.**.staging.before.path') ORDER BY 1 LIMIT 50`, [worktrees]);
}

export async function lockOpenWrites(tx: RawSql, worktrees: string[]): Promise<Array<WriteRequest & { half: boolean }>> {
  await tx.executeRaw("SELECT set_config('gbrain.retired_text','drop',true)"); // a write that carries purged text ends without it
  return tx.executeRaw(`SELECT *, ${HALF_FINISHED} AS half FROM persistence_requests WHERE ${OPEN_WRITES} ORDER BY sequence FOR UPDATE`, [worktrees]);
}

/** Source removals and purges that stopped partway: no other machine can resume one, and a takeover never finishes a deletion. */
export const readStoppedRemovals = (engine: RawSql): Promise<TopologyChange[]> => engine.executeRaw("SELECT * FROM persistence_topology_changes WHERE state='recovering' AND recovery IS NULL AND operation IN ('remove','purge') ORDER BY id");

/** Drops a write's recovery record, keeping what `files` says of each file it names, and gives its bytes back. */
export async function releaseRecovery(tx: RawSql, row: WriteRequest, files: unknown): Promise<void> {
  await tx.executeRaw(`WITH released AS (UPDATE persistence_counters SET recovery_bytes=recovery_bytes-$2 WHERE key=ANY($3::text[]))
    UPDATE persistence_requests SET recovery=NULL,recovery_bytes=0,blocked_reason=NULL,
      error_detail=COALESCE(error_detail,'{}'::jsonb)||jsonb_build_object('files',$4::text::jsonb) WHERE id=$1::uuid`,
  [row.id, Number(row.recovery_bytes), ['brain', `worktree:${row.worktree_id}`], JSON.stringify(files)]);
}

/** Settles the unfinished follow-up work of `worktrees`; returns the requests it belonged to. */
export async function settleOpenEffects(tx: RawSql, worktrees: string[], code: string, host: string | null): Promise<string[]> {
  await tx.executeRaw(`WITH held AS (SELECT worktree_id, sum(recovery_bytes) AS bytes FROM persistence_effects e WHERE ${OPEN_EFFECTS} GROUP BY worktree_id)
    UPDATE persistence_counters c SET recovery_bytes=c.recovery_bytes-h.bytes FROM (SELECT 'worktree:'||worktree_id AS key, bytes FROM held
      UNION ALL SELECT 'brain', sum(bytes) FROM held HAVING count(*)>0) h WHERE c.key=h.key`, [worktrees]);
  const rows = await tx.executeRaw<{ request_id: string }>(`UPDATE persistence_effects e SET state=CASE WHEN state='committed' THEN state ELSE 'failed' END, error_code=$2,execution_token=NULL,
      claim_expires_at=NULL,claim_owner=NULL,recovery=NULL,recovery_bytes=0,updated_at=now(),
      data=data||jsonb_build_object('settled',jsonb_build_object('reason',$2::text,'at',now(),'host_id',$3::text)) WHERE e.worktree_id=ANY($1::uuid[]) AND (e.state IN ('queued','running') OR e.recovery IS NOT NULL) RETURNING request_id::text`, [worktrees, code, host]);
  return rows.map(row => row.request_id);
}

const GIT_OFF_KEY = 'persistence.git_off_sources';

/** Remembers which sources any owner kept from committing and pushing to Git: a retirement releases every binding, this machine's own too, and a checkout's hook would turn that on again. */
export async function keepGitOff(tx: RawSql): Promise<void> {
  await tx.executeRaw(`INSERT INTO config(key,value) SELECT $1,COALESCE(jsonb_agg(s),'[]')::text FROM (SELECT jsonb_array_elements_text(value::jsonb) AS s FROM config WHERE key=$1
      EXCEPT SELECT source_id||' '||source_incarnation FROM persistence_source_bindings
      UNION SELECT b.source_id||' '||b.source_incarnation FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id=b.worktree_id JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=w.owner_host_id
        WHERE h.git_durability='disabled') kept ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [GIT_OFF_KEY]);
}

/** Turns Git commits and pushes off for the checkout a source is claimed into when they were off before a retirement, also when this machine already owned that checkout. The claim then holds the setting, so a later --enable stays. */
export async function carryGitOff(tx: RawSql, worktree: string, sourceId: string, incarnation: string): Promise<void> {
  await tx.executeRaw(`WITH kept AS (UPDATE config SET value=(value::jsonb-$3::text)::text WHERE key=$2 AND value::jsonb ? $3::text RETURNING 1)
    UPDATE persistence_host_bindings SET git_durability='disabled' WHERE worktree_id=$1::uuid AND EXISTS (SELECT 1 FROM kept)`, [worktree, GIT_OFF_KEY, `${sourceId} ${incarnation}`]);
}

/** Retires the worktrees, with any checkout refresh the old machine left running, and lists their owners as retired; `self` never stays on the list, and the zero id keeps it from emptying (an older gbrain stays shut out). The states are ACTIVE_REFRESH_STATES_SQL (worktree-refresh-schema.ts) written out. */
export async function retireOwners(tx: RawSql, worktrees: string[], owners: string[], self: string | null): Promise<void> {
  await tx.executeRaw(`UPDATE persistence_worktree_refreshes SET state='aborted',completed_at=now(),updated_at=now(),outcome=outcome||'{"refusal":{"code":"owner_retired"}}'
    WHERE worktree_id=ANY($1::uuid[]) AND state IN ('draining','fenced','merged','syncing','recovery_required')`, [worktrees]);
  await tx.executeRaw("UPDATE persistence_worktrees SET state='retired' WHERE id=ANY($1::uuid[])", [worktrees]);
  await tx.executeRaw("UPDATE persistence_brain SET retired_hosts=ARRAY(SELECT DISTINCT h FROM unnest(retired_hosts||$1::uuid[]||'00000000-0000-0000-0000-000000000000'::uuid) h WHERE h IS DISTINCT FROM $2::uuid ORDER BY h) WHERE singleton=1",
    [owners, self]);
}

export async function readSourcePaths(engine: RawSql): Promise<string[]> {
  return (await engine.executeRaw<{ local_path: string }>('SELECT local_path FROM sources WHERE local_path IS NOT NULL')).map(row => row.local_path);
}

/** True when a token or client is bound to a disabled, removed or missing member: every live call it makes is refused (access/members.ts). */
export const credentialMemberOff = async (engine: RawSql, id: string): Promise<boolean> => (await engine.executeRaw(`SELECT 1 FROM (SELECT member_id FROM access_tokens WHERE id::text=$1 UNION ALL SELECT member_id FROM oauth_clients WHERE client_id=$1) c
  LEFT JOIN access_members m ON m.id=c.member_id AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL WHERE c.member_id IS NOT NULL AND m.id IS NULL`, [id])).length > 0;
