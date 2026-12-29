import type { BrainEngine } from '../engine.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;

export interface BoundSourceRebindRow {
  id: string;
  incarnation: string;
  relative_path: string;
  last_commit: string | null;
  strategy: string | null;
  canonical_git: boolean;
  mirror_read_only: boolean;
}

export interface UncommittedDiskWriteRow {
  relative_path: string;
  expected_hash: string | null;
  slug: string;
  source_id: string;
}

export interface CheckoutRebindDbState {
  brainId: string | null;
  worktree: { owner_host_id: string | null; owner_epoch: string; state: string } | null;
  hostBinding: { local_path: string; coordination_path: string; git_durability: 'enabled' | 'disabled' | null } | null;
  activeRefresh: boolean;
  recoveringTopology: boolean;
  pendingRequest: { request_id: string; operation: string; state: string; recovering: boolean } | null;
  pendingEffect: { id: string; kind: string; state: string; error_code: string | null; recovering: boolean } | null;
  boundSources: BoundSourceRebindRow[];
  hasHistoricalFileOrGitWrite: boolean;
  hasUnverifiableLocalWrites: boolean;
  authoredGitCommits: string[];
  uncommittedDiskWrites: UncommittedDiskWriteRow[];
}

export async function readCheckoutRebindState(tx: RawSql, worktreeId: string, hostId: string): Promise<CheckoutRebindDbState> {
  const [brain] = await tx.executeRaw<{ brain_id: string }>(
    'SELECT brain_id::text AS brain_id FROM persistence_brain WHERE singleton=1',
  );
  const [worktree] = await tx.executeRaw<{ owner_host_id: string | null; owner_epoch: string; state: string }>(
    'SELECT owner_host_id::text AS owner_host_id, owner_epoch::text AS owner_epoch, state FROM persistence_worktrees WHERE id=$1::uuid FOR UPDATE',
    [worktreeId],
  );
  const [hostBinding] = await tx.executeRaw<{ local_path: string; coordination_path: string; git_durability: 'enabled' | 'disabled' | null }>(
    'SELECT local_path, coordination_path, git_durability FROM persistence_host_bindings WHERE worktree_id=$1::uuid AND host_id=$2::uuid FOR UPDATE',
    [worktreeId, hostId],
  );
  const [refreshRow] = await tx.executeRaw<{ active: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM persistence_worktree_refreshes
      WHERE worktree_id=$1::uuid AND state IN ('draining','fenced','merged','syncing','recovery_required')
    ) AS active`,
    [worktreeId],
  );
  const [topologyRow] = await tx.executeRaw<{ recovering: boolean }>(
    `SELECT EXISTS (
      SELECT 1 FROM persistence_topology_changes
      WHERE state='recovering' AND $1::uuid=ANY(worktree_ids)
    ) AS recovering`,
    [worktreeId],
  );
  const [pendingRequest] = await tx.executeRaw<{ request_id: string; operation: string; state: string; recovering: boolean }>(
    `SELECT request_id::text AS request_id, operation, state, (recovery IS NOT NULL) AS recovering
     FROM persistence_requests
     WHERE worktree_id=$1::uuid AND (state IN ('queued','deferred','running','recovering') OR recovery IS NOT NULL)
     ORDER BY sequence LIMIT 1`,
    [worktreeId],
  );
  const [pendingEffect] = await tx.executeRaw<{ id: string; kind: string; state: string; error_code: string | null; recovering: boolean }>(
    `SELECT e.id::text AS id, e.kind, e.state, e.error_code, (e.recovery IS NOT NULL) AS recovering
     FROM persistence_effects e
     JOIN persistence_requests r ON r.id=e.request_id
     WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid
       AND (
         e.recovery IS NOT NULL
         OR (
           e.kind IN ('git','withdrawal-mirror')
           AND (e.state IN ('queued','running') OR (e.state='failed' AND NOT (e.data ? 'settled')))
         )
       )
     ORDER BY e.id LIMIT 1`,
    [worktreeId],
  );
  const boundSources = await tx.executeRaw<BoundSourceRebindRow>(
    `SELECT s.id, s.incarnation::text AS incarnation, b.relative_path, s.last_commit,
            s.config->>'strategy' AS strategy,
            COALESCE(s.config->>'canonical','')='git' AS canonical_git,
            COALESCE(s.config->>'mirror_read_only','false')='true' AS mirror_read_only
     FROM persistence_source_bindings b
     JOIN sources s ON s.id=b.source_id AND s.incarnation=b.source_incarnation
     WHERE b.worktree_id=$1::uuid AND NOT s.archived
     ORDER BY s.id`,
    [worktreeId],
  );
  const [historyRow] = await tx.executeRaw<{ has_writes: boolean }>(
    `SELECT (
      EXISTS (
        SELECT 1 FROM persistence_requests r
        WHERE r.worktree_id=$1::uuid
          AND (
            r.operation IN ('put_skill','delete_skill')
            OR COALESCE(r.outcome->'persistence'->>'file_written','')='true'
            OR (r.operation<>'fast_import_head' AND r.outcome->'persistence'->>'git_commit' IS NOT NULL)
          )
      )
      OR EXISTS (
        SELECT 1 FROM persistence_effects e
        JOIN persistence_requests r ON r.id=e.request_id
        WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind IN ('git','withdrawal-mirror')
      )
    ) AS has_writes`,
    [worktreeId],
  );
  const [unverifiableRow] = await tx.executeRaw<{ has_unverifiable: boolean }>(
    `SELECT (
      EXISTS (
        SELECT 1 FROM persistence_effects e
        JOIN persistence_requests r ON r.id=e.request_id
        WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind='git' AND e.state='committed'
          AND COALESCE((e.data->>'source_scan')::boolean,false)=false
          AND NOT (COALESCE(e.outcome->>'commit','') ~ '^[0-9a-f]{40,64}$')
          AND NOT (r.operation<>'fast_import_head' AND COALESCE(r.outcome->'persistence'->>'git_commit','') ~ '^[0-9a-f]{40,64}$')
          AND ((e.data ? 'targets') OR e.data->>'relative_path' IS NULL)
      )
      OR EXISTS (
        SELECT 1 FROM persistence_effects e
        JOIN persistence_requests r ON r.id=e.request_id
        WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind='withdrawal-mirror' AND e.state='committed'
          AND NOT EXISTS (
            SELECT 1 FROM persistence_effects g
            WHERE g.request_id=e.request_id AND g.kind='git' AND g.state='committed'
              AND g.outcome->>'commit' ~ '^[0-9a-f]{40,64}$'
          )
      )
      OR EXISTS (
        SELECT 1 FROM persistence_requests r
        WHERE r.worktree_id=$1::uuid AND r.operation IN ('put_skill','delete_skill') AND r.state='committed'
          AND NOT EXISTS (
            SELECT 1 FROM persistence_effects g
            WHERE g.request_id=r.id AND g.kind='git' AND g.state='committed'
              AND g.outcome->>'commit' ~ '^[0-9a-f]{40,64}$'
          )
      )
      OR EXISTS (
        SELECT 1 FROM (
          SELECT DISTINCT ON (e.data->>'relative_path')
            e.state, (e.data ? 'settled') AS settled
          FROM persistence_effects e
          JOIN persistence_requests r ON r.id=e.request_id
          WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind='git'
            AND COALESCE((e.data->>'source_scan')::boolean,false)=false
            AND e.data->>'relative_path' IS NOT NULL
          ORDER BY e.data->>'relative_path', e.id DESC
        ) latest
        WHERE latest.state='failed' AND latest.settled
      )
    ) AS has_unverifiable`,
    [worktreeId],
  );
  const authoredRows = await tx.executeRaw<{ sha: string }>(
    `SELECT DISTINCT sha FROM (
      SELECT r.outcome->'persistence'->>'git_commit' AS sha
      FROM persistence_requests r
      WHERE r.worktree_id=$1::uuid AND r.operation<>'fast_import_head'
        AND r.outcome->'persistence'->>'git_commit' ~ '^[0-9a-f]{40,64}$'
      UNION
      SELECT e.outcome->>'commit' AS sha
      FROM persistence_effects e
      JOIN persistence_requests r ON r.id=e.request_id
      WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind='git' AND e.state='committed'
        AND e.outcome->>'commit' ~ '^[0-9a-f]{40,64}$'
    ) commits ORDER BY sha`,
    [worktreeId],
  );
  const uncommittedDiskWrites = await tx.executeRaw<UncommittedDiskWriteRow>(
    `SELECT relative_path, expected_hash, slug, source_id
     FROM (
       SELECT DISTINCT ON (e.data->>'relative_path')
         e.data->>'relative_path' AS relative_path,
         e.data->>'expected_hash' AS expected_hash,
         e.outcome->>'commit' AS commit_sha,
         e.outcome->>'git' AS git_status,
         e.outcome->>'reason' AS reason,
         CASE WHEN r.operation<>'fast_import_head' THEN r.outcome->'persistence'->>'git_commit' ELSE NULL END AS req_commit_sha,
         e.state,
         r.slug,
         r.source_id
       FROM persistence_effects e
       JOIN persistence_requests r ON r.id=e.request_id
       WHERE COALESCE(e.worktree_id, r.worktree_id)=$1::uuid AND e.kind='git'
         AND e.recovery IS NULL
         AND COALESCE((e.data->>'source_scan')::boolean,false)=false
         AND e.data->>'relative_path' IS NOT NULL
         AND NOT (e.data ? 'targets')
       ORDER BY e.data->>'relative_path', e.id DESC
     ) latest
     WHERE latest.state='committed'
       AND COALESCE(latest.git_status,'')<>'superseded'
       AND COALESCE(latest.reason,'') NOT IN ('db_only','mirror_read_only')
       AND NOT (COALESCE(latest.commit_sha,'') ~ '^[0-9a-f]{40,64}$')
       AND NOT (COALESCE(latest.req_commit_sha,'') ~ '^[0-9a-f]{40,64}$')`,
    [worktreeId],
  );
  return {
    brainId: brain?.brain_id ?? null,
    worktree: worktree ?? null,
    hostBinding: hostBinding ?? null,
    activeRefresh: refreshRow?.active === true,
    recoveringTopology: topologyRow?.recovering === true,
    pendingRequest: pendingRequest ?? null,
    pendingEffect: pendingEffect ?? null,
    boundSources,
    hasHistoricalFileOrGitWrite: historyRow?.has_writes === true,
    hasUnverifiableLocalWrites: unverifiableRow?.has_unverifiable === true,
    authoredGitCommits: authoredRows.map(row => row.sha),
    uncommittedDiskWrites,
  };
}
