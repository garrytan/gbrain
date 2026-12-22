/** The statements of persistence/owner-retirement.ts (#12976); the writes run in its transaction, with the counter rows locked. */
import type { BrainEngine } from '../engine.ts';
import type { WriteRequest } from '../persistence/model.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

const OPEN_WRITES = "worktree_id=ANY($1::uuid[]) AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)";
const TERMINAL = "state IN ('committed','conflict','failed','cancelled')";
/** Started on the old machine: a file, or on a `canonical: git` source a commit whose row never followed, may already hold it. */
const HALF_FINISHED = "(recovery IS NOT NULL OR publication_started OR state='recovering' OR COALESCE(outcome->'persistence'->>'landed_before_row','')='true')";
const TOO_LARGE = "intent->'body_ref'->>'kind'='staging' AND (intent->'body_ref'->>'bytes')::bigint>$2";
const OPEN_EFFECTS = "e.worktree_id=ANY($1::uuid[]) AND (e.state IN ('queued','running') OR e.recovery IS NOT NULL)";

/** Read through the row's json: a preview of a brain older than v360 has no such column and lists nobody. */
export async function readRetiredHosts(engine: RawSql): Promise<string[]> {
  const [row] = await engine.executeRaw<{ hosts: string[] | null }>("SELECT to_jsonb(b)->'retired_hosts' AS hosts FROM persistence_brain b WHERE singleton=1");
  return row?.hosts ?? [];
}

/** True once `host` owns a live worktree again. `connecting` also counts any prepared transfer, since accepting one needs an open brain; nothing else may. */
export async function retiredHostReadmitted(engine: RawSql, host: string, connecting = false): Promise<boolean> {
  return (await engine.executeRaw("SELECT 1 FROM persistence_worktrees WHERE $2::boolean AND state='draining' OR owner_host_id=$1::uuid AND state<>'retired' LIMIT 1", [host, connecting])).length > 0;
}

export async function readOwnedWorktrees(engine: RawSql): Promise<Array<{ id: string; owner: string; sources: string[] | null }>> {
  return engine.executeRaw(`SELECT w.id::text AS id, w.owner_host_id::text AS owner,
      (SELECT array_agg(b.source_id ORDER BY b.source_id) FROM persistence_source_bindings b WHERE b.worktree_id=w.id) AS sources
    FROM persistence_worktrees w WHERE w.state<>'retired' AND w.owner_host_id IS NOT NULL ORDER BY w.id`);
}

export async function countOpenWrites(engine: RawSql, worktrees: string[], keepable: number): Promise<{ waiting: number; half_finished: number; check_files: string[]; too_large: string[] }> {
  const [row] = await engine.executeRaw<{ waiting: number; half: number; files: string[] | null; large: string[] | null }>(`SELECT (count(*) FILTER (WHERE NOT ${TERMINAL}))::int AS waiting,
      (count(*) FILTER (WHERE NOT ${TERMINAL} AND ${HALF_FINISHED}))::int AS half, array_agg(DISTINCT source_id||':'||slug) FILTER (WHERE ${TERMINAL}) AS files,
      array_agg(source_id||':'||slug||' (request '||request_id||')') FILTER (WHERE NOT ${TERMINAL} AND ${TOO_LARGE}) AS large
    FROM persistence_requests WHERE ${OPEN_WRITES}`, [worktrees, keepable]);
  return { waiting: Number(row.waiting), half_finished: Number(row.half), check_files: row.files ?? [], too_large: row.large ?? [] };
}

/** Puts an upload's text into the request that waits for it, in place of the reference to its parts. */
export async function keepUploadText(tx: RawSql, id: string, key: 'content' | 'text', text: string): Promise<void> {
  await tx.executeRaw("UPDATE persistence_requests SET intent=(intent-'body_ref')||jsonb_build_object($2::text,$3::text) WHERE id=$1::uuid", [id, key, text]);
}

export async function readOpenEffects(engine: RawSql, worktrees: string[]): Promise<Array<{ kind: string; source_id: string; count: number; pages: string[] }>> {
  return engine.executeRaw(`SELECT e.kind, r.source_id, count(*)::int AS count, (array_agg(DISTINCT r.slug))[1:50] AS pages
    FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id WHERE ${OPEN_EFFECTS} GROUP BY e.kind, r.source_id ORDER BY r.source_id, e.kind`, [worktrees]);
}

export async function lockOpenWrites(tx: RawSql, worktrees: string[]): Promise<Array<WriteRequest & { half: boolean }>> {
  return tx.executeRaw(`SELECT *, ${HALF_FINISHED} AS half FROM persistence_requests WHERE ${OPEN_WRITES} ORDER BY sequence FOR UPDATE`, [worktrees]);
}

/** Drops a write's recovery record, keeping the path and hashes of each file it names, and gives its bytes back. */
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

/** Remembers which sources the lost owner kept from committing and pushing to Git: its bindings go, and a copied checkout's hook would turn that on again. */
export async function keepGitOff(tx: RawSql, worktrees: string[]): Promise<void> {
  await tx.executeRaw(`INSERT INTO config(key,value) SELECT $2,COALESCE(jsonb_agg(s),'[]')::text FROM (SELECT jsonb_array_elements_text(value::jsonb) AS s FROM config WHERE key=$2
      EXCEPT SELECT b.source_id||' '||b.source_incarnation FROM persistence_source_bindings b WHERE b.worktree_id=ANY($1::uuid[])
      UNION SELECT b.source_id||' '||b.source_incarnation FROM persistence_source_bindings b JOIN persistence_worktrees w ON w.id=b.worktree_id JOIN persistence_host_bindings h ON h.worktree_id=w.id AND h.host_id=w.owner_host_id
        WHERE w.id=ANY($1::uuid[]) AND h.git_durability='disabled') kept ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value`, [worktrees, GIT_OFF_KEY]);
}

/** The Git setting a new claim of the source starts with: off when a lost owner had it off, else not recorded. */
export async function gitSettingAfterRetirement(tx: RawSql, sourceId: string, incarnation: string): Promise<'disabled' | null> {
  return (await tx.executeRaw('SELECT 1 FROM config WHERE key=$1 AND value::jsonb ? $2', [GIT_OFF_KEY, `${sourceId} ${incarnation}`])).length ? 'disabled' : null;
}

/** Retires the worktrees, with any checkout refresh the old machine left running, and lists their owners as retired; `self` never stays on the list. The states are ACTIVE_REFRESH_STATES_SQL (worktree-refresh-schema.ts) written out. */
export async function retireOwners(tx: RawSql, worktrees: string[], owners: string[], self: string | null): Promise<void> {
  await tx.executeRaw(`UPDATE persistence_worktree_refreshes SET state='aborted',completed_at=now(),updated_at=now(),outcome=outcome||'{"refusal":{"code":"owner_retired"}}'
    WHERE worktree_id=ANY($1::uuid[]) AND state IN ('draining','fenced','merged','syncing','recovery_required')`, [worktrees]);
  await tx.executeRaw("UPDATE persistence_worktrees SET state='retired' WHERE id=ANY($1::uuid[])", [worktrees]);
  await tx.executeRaw('UPDATE persistence_brain SET retired_hosts=ARRAY(SELECT DISTINCT h FROM unnest(retired_hosts||$1::uuid[]) h WHERE h IS DISTINCT FROM $2::uuid) WHERE singleton=1',
    [owners, self]);
}

/**
 * Unbinds the sources and checkouts of retired `worktrees`, on a shared brain whose other worktrees stay. A source keeps
 * a path, so a write to it is refused (`unbound_source`) until a machine claims it, instead of landing in the database only.
 */
export async function releaseBindings(tx: RawSql, worktrees: string[]): Promise<{ sources: string[]; roots: Array<{ id: string; root: string }> }> {
  const sources = await tx.executeRaw<{ source_id: string; path: string | null }>(`DELETE FROM persistence_source_bindings b WHERE worktree_id=ANY($1::uuid[]) RETURNING source_id,
    (SELECT h.local_path||CASE WHEN b.relative_path IN ('','.') THEN '' ELSE '/'||b.relative_path END FROM persistence_worktrees w JOIN persistence_host_bindings h
      ON h.worktree_id=w.id AND h.host_id=w.owner_host_id WHERE w.id=b.worktree_id) AS path`, [worktrees]);
  await tx.executeRaw("SELECT set_config('gbrain.topology_change','on',true)");
  for (const row of sources) await tx.executeRaw('UPDATE sources SET local_path=$2 WHERE id=$1 AND local_path IS NULL', [row.source_id, row.path]);
  const roots = await tx.executeRaw<{ id: string; root: string }>('DELETE FROM persistence_host_bindings WHERE worktree_id=ANY($1::uuid[]) RETURNING worktree_id::text AS id, local_path AS root', [worktrees]);
  return { sources: sources.map(row => row.source_id).sort(), roots };
}

/** Takes every worktree and source row, in the order admission does. */
export async function lockTopologyRows(tx: RawSql): Promise<void> {
  await tx.executeRaw("SELECT set_config('lock_timeout','5000ms',true),set_config('synchronous_commit','on',true)");
  await tx.executeRaw('SELECT id FROM persistence_worktrees ORDER BY id FOR UPDATE');
  await tx.executeRaw('SELECT id FROM sources ORDER BY id FOR UPDATE');
}

export async function readSourcePaths(engine: RawSql): Promise<string[]> {
  return (await engine.executeRaw<{ local_path: string }>('SELECT local_path FROM sources WHERE local_path IS NOT NULL')).map(row => row.local_path);
}

/** True for an unbound source whose owner a retirement released: the machine that claims it brings its own folder. */
export async function sourceReleasedByRetirement(tx: RawSql, sourceId: string): Promise<boolean> {
  return (await tx.executeRaw("SELECT 1 FROM persistence_topology_changes WHERE operation='writer_deactivate' AND outcome->'retire_lost_owner'='true'::jsonb AND outcome->'sources' ? $1 LIMIT 1", [sourceId])).length > 0;
}

/** True when a token or client is bound to a disabled, removed or missing member: every live call it makes is refused (access/members.ts). */
export const credentialMemberOff = async (engine: RawSql, id: string): Promise<boolean> => (await engine.executeRaw(`SELECT 1 FROM (SELECT member_id FROM access_tokens WHERE id::text=$1 UNION ALL SELECT member_id FROM oauth_clients WHERE client_id=$1) c
  LEFT JOIN access_members m ON m.id=c.member_id AND m.disabled_at IS NULL AND m.tombstoned_at IS NULL WHERE c.member_id IS NOT NULL AND m.id IS NULL`, [id])).length > 0;
