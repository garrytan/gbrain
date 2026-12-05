/**
 * The reads of `gbrain sources writer status` (persistence/administration.ts, persistence/diagnostics.ts) and the
 * helpers it shares with other writer commands: the writer diagnostics row sets, the status bindings and stopped
 * retire requests, the onboarding preflight's sources (persistence/onboarding.ts), the blocking effects
 * (persistence/blocking-effects.ts) and the active worktree refreshes (persistence/worktree-refresh.ts).
 *
 * Text keys sort in byte order (`COLLATE "C"`), so the output does not depend on the server's locale. Timestamps come
 * back as the driver returns them (a `Date` on both SQL engines); a Rust brain answers the same rows from its records
 * (src/core/rust-engine/store-members/writer-status.ts).
 */
import type { BrainEngine } from '../engine.ts';

type RawSql = Pick<BrainEngine, 'executeRaw'>;
type Time = Date | string;

/** One source binding as writer status prints it, with this host's root and Git durability. */
export interface WriterStatusBindingRow {
  source_id: string; source_incarnation: string; worktree_id: string; relative_path: string; topology_generation: string;
  owner_host_id: string | null; owner_epoch: string; state: string; manifest_digest: string | null; prepared_at: string | null;
  local_path: string | null; git_durability: string | null; git_durability_state: 'on' | 'off' | 'unknown';
}
/** A stopped remove or purge request (a retire admission), or one a later lifecycle change superseded. */
export interface WriterStatusTopologyRow {
  request_id: string; operation: string; source_id: string; source_incarnation: string; state: string; error: string | null; created_at: string;
}
export interface WriterStatusRows { bindings: WriterStatusBindingRow[]; topology_requests: WriterStatusTopologyRow[] }

/** One active source as the onboarding preflight reads it. */
export interface OnboardingSourceRow { id: string; local_path: string | null; incarnation: string; kind: string | null }

/** One effect that keeps the brain from quiescing. */
export interface BlockingEffectRow {
  effect_id: string; kind: string; state: string; recovering: boolean; source_id: string; slug: string; request_id: string;
  attempts: number | string; next_attempt_at: Time | null;
}

/** The source bindings (one source, or all) with `hostId`'s root, and the stopped retire requests (newest first, at most 20). */
export async function readWriterStatusRows(engine: RawSql, hostId: string | null, sourceId: string | null): Promise<WriterStatusRows> {
  const bindings = await engine.executeRaw<WriterStatusBindingRow>(`SELECT b.source_id,b.source_incarnation,b.worktree_id,b.relative_path,b.topology_generation::text AS topology_generation,
      w.owner_host_id,w.owner_epoch::text AS owner_epoch,w.state,w.manifest->>'digest' AS manifest_digest,w.manifest->>'prepared_at' AS prepared_at,h.local_path,h.git_durability,
      CASE h.git_durability WHEN 'enabled' THEN 'on' WHEN 'disabled' THEN 'off' ELSE 'unknown' END AS git_durability_state FROM persistence_source_bindings b
      JOIN persistence_worktrees w ON w.id=b.worktree_id
      LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid
      WHERE ($2::text IS NULL OR b.source_id=$2) ORDER BY b.source_id COLLATE "C"`, [hostId, sourceId]);
  const topology_requests = await engine.executeRaw<WriterStatusTopologyRow>(`SELECT request_id::text AS request_id,operation,source_id,source_incarnation::text AS source_incarnation,state,outcome->>'error' AS error,created_at::text AS created_at
      FROM persistence_topology_changes WHERE ($1::text IS NULL OR source_id=$1) AND operation IN ('remove','purge') AND recovery IS NULL
      AND (state='recovering' OR state='failed' AND outcome->>'error'='source_retire_superseded') ORDER BY created_at DESC LIMIT 20`, [sourceId]);
  return { bindings, topology_requests };
}

/** The active sources (one, or all), by id in byte order. */
export async function listOnboardingSources(engine: RawSql, sourceId: string | null): Promise<OnboardingSourceRow[]> {
  return engine.executeRaw<OnboardingSourceRow>(
    `SELECT id,local_path,incarnation,config->>'kind' AS kind FROM sources WHERE NOT archived AND ($1::text IS NULL OR id=$1) ORDER BY id COLLATE "C"`, [sourceId]);
}

/** Effects in state queued or running (unless `recoveringOnly`), or holding a recovery record, by id; at most `limit`. */
export async function listBlockingEffectRows(engine: RawSql, sourceId: string | null, limit: number, recoveringOnly: boolean): Promise<BlockingEffectRow[]> {
  return engine.executeRaw<BlockingEffectRow>(`SELECT e.id::text AS effect_id,e.kind,e.state,(e.recovery IS NOT NULL) AS recovering,
    COALESCE(e.source_id,r.source_id) AS source_id,r.slug,r.request_id::text AS request_id,e.attempts,e.next_attempt_at
    FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id
    WHERE (e.recovery IS NOT NULL OR (NOT $3::boolean AND e.state IN ('queued','running')))
      AND ($1::text IS NULL OR COALESCE(e.source_id,r.source_id)=$1)
    ORDER BY e.id LIMIT $2`, [sourceId, limit, recoveringOnly]);
}
