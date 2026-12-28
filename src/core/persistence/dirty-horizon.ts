/**
 * GST-5715 (Loop 3 #2): durable per-(source, incarnation, path) dirty-file horizon tracked in `op_checkpoints`.
 *
 * Replaces process-local attempt counters (~22 s cap) with a durable elapsed-time horizon (default 120 s) and
 * progressive backoff (5 s -> 10 s -> 15 s) that survives separate CLI processes, handles +58 s uncommitted-to-committed
 * races cleanly, and degrades persistent (>120 s) or continuously autosaved edits back to fail-closed reconcile guidance.
 *
 * Zero DB migrations: reuses `op_checkpoints` (`op = 'uncommitted-dirty-horizon'`, array-checked `completed_keys`).
 * Always executes as an isolated short statement outside worktree/page locks and gates on `!lacksRawSql(engine)`.
 */
import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import type { SqlEngine } from './model.ts';

export const UNCOMMITTED_PROBE_MS_KEY = 'persistence.uncommitted_edit_probe_ms';
export const UNCOMMITTED_MAX_AGE_MS_KEY = 'persistence.uncommitted_edit_max_age_ms';
export const DEFAULT_UNCOMMITTED_PROBE_MS = 2_500;
export const DEFAULT_UNCOMMITTED_MAX_AGE_MS = 120_000;
export const DIRTY_HORIZON_OP = 'uncommitted-dirty-horizon';

export function dirtyHorizonFingerprint(sourceId: string, incarnation: string, relPath: string): string {
  return `${sourceId}:${incarnation}:${relPath}`;
}

export async function readUncommittedProbeMs(engine: Pick<BrainEngine, 'getConfig'>): Promise<number> {
  // silent-read-ok: config lookup fallback uses bounded default probe budget
  const raw = await engine.getConfig(UNCOMMITTED_PROBE_MS_KEY).catch(err => { rethrowCapabilityRefusal(err); return null; });
  if (raw == null || !raw.trim()) return DEFAULT_UNCOMMITTED_PROBE_MS;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 0 ? Math.min(Math.trunc(n), 30_000) : DEFAULT_UNCOMMITTED_PROBE_MS;
}

export async function readUncommittedMaxAgeMs(engine: Pick<BrainEngine, 'getConfig'>): Promise<number> {
  // silent-read-ok: config lookup fallback uses bounded default dirty-file horizon
  const raw = await engine.getConfig(UNCOMMITTED_MAX_AGE_MS_KEY).catch(err => { rethrowCapabilityRefusal(err); return null; });
  if (raw == null || !raw.trim()) return DEFAULT_UNCOMMITTED_MAX_AGE_MS;
  const n = Number(raw.trim());
  return Number.isFinite(n) && n >= 1_000 ? Math.min(Math.trunc(n), 600_000) : DEFAULT_UNCOMMITTED_MAX_AGE_MS;
}

export interface DirtyHorizonVerdict {
  firstDirtyAtIso: string;
  firstDirtyAtMs: number;
  elapsedMs: number;
  fileAgeMs: number;
  effectiveDirtyAgeMs: number;
  withinHorizon: boolean;
  retryAfterMs: number;
}

/** Progressive backoff 5 s -> 10 s -> 15 s, clamped to remaining horizon budget (floor 1 s while within horizon). */
export function computeDirtyRetryAfterMs(effectiveDirtyAgeMs: number, maxAgeMs: number): number {
  const remaining = Math.max(0, maxAgeMs - effectiveDirtyAgeMs);
  if (remaining <= 0) return 0;
  const step = effectiveDirtyAgeMs < 15_000 ? 5_000 : effectiveDirtyAgeMs < 45_000 ? 10_000 : 15_000;
  return Math.max(1_000, Math.min(step, remaining));
}

interface HorizonRecord {
  first_dirty_at: string;
  last_seen_at: string;
  source_id: string;
  path: string;
  observed_mtime_ms: number;
}

/**
 * Record an observation of an uncommitted dirty file at `(sourceId, incarnation, relPath)` and return its durable
 * elapsed dirty-horizon verdict. Retains `first_dirty_at` across separate processes and continuous autosaves; resets
 * only if an older abandoned checkpoint sat untouched for more than `maxAgeMs` AND the file's mtime is strictly newer
 * than that old observation.
 */
export async function recordDirtyHorizon(
  engine: SqlEngine,
  input: { sourceId: string; incarnation: string; relPath: string; mtimeMs: number; maxAgeMs: number; nowMs?: number },
): Promise<DirtyHorizonVerdict> {
  const nowMs = input.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const fileAgeMs = Math.max(0, nowMs - input.mtimeMs);
  if (lacksRawSql(engine)) {
    const withinHorizon = fileAgeMs < input.maxAgeMs;
    return {
      firstDirtyAtIso: nowIso, firstDirtyAtMs: nowMs, elapsedMs: 0, fileAgeMs,
      effectiveDirtyAgeMs: fileAgeMs, withinHorizon,
      retryAfterMs: withinHorizon ? computeDirtyRetryAfterMs(fileAgeMs, input.maxAgeMs) : 0,
    };
  }
  const fp = dirtyHorizonFingerprint(input.sourceId, input.incarnation, input.relPath);
  const fresh: HorizonRecord = {
    first_dirty_at: nowIso, last_seen_at: nowIso, source_id: input.sourceId, path: input.relPath, observed_mtime_ms: Math.trunc(input.mtimeMs),
  };
  // Atomic UPSERT preserving first_dirty_at unless the previous observation itself is stale (> maxAgeMs ago)
  // AND the file's mtime is strictly newer than that stale observation (a fresh unrelated edit episode).
  const [row] = await engine.executeRaw<{ first_dirty_at: string }>(
    `INSERT INTO op_checkpoints(op, fingerprint, completed_keys, updated_at)
     VALUES ($1, $2, jsonb_build_array($3::text::jsonb), now())
     ON CONFLICT (op, fingerprint) DO UPDATE SET
       completed_keys = jsonb_build_array(
         CASE
           WHEN (op_checkpoints.completed_keys->0->>'last_seen_at') IS NOT NULL
             AND ($4::double precision - (EXTRACT(EPOCH FROM (op_checkpoints.completed_keys->0->>'last_seen_at')::timestamptz) * 1000.0)) > $5::double precision
             AND $6::double precision > (EXTRACT(EPOCH FROM (op_checkpoints.completed_keys->0->>'last_seen_at')::timestamptz) * 1000.0)
           THEN EXCLUDED.completed_keys->0
           ELSE jsonb_build_object(
             'first_dirty_at', COALESCE(op_checkpoints.completed_keys->0->>'first_dirty_at', EXCLUDED.completed_keys->0->>'first_dirty_at'),
             'last_seen_at', EXCLUDED.completed_keys->0->>'last_seen_at',
             'source_id', EXCLUDED.completed_keys->0->>'source_id',
             'path', EXCLUDED.completed_keys->0->>'path',
             'observed_mtime_ms', EXCLUDED.completed_keys->0->'observed_mtime_ms'
           )
         END
       ),
       updated_at = now()
     RETURNING completed_keys->0->>'first_dirty_at' AS first_dirty_at`,
    [DIRTY_HORIZON_OP, fp, JSON.stringify(fresh), nowMs, input.maxAgeMs, input.mtimeMs],
  );
  const firstDirtyAtIso = row?.first_dirty_at ?? nowIso;
  const parsedFirst = Date.parse(firstDirtyAtIso);
  const firstDirtyAtMs = Number.isFinite(parsedFirst) ? parsedFirst : nowMs;
  const elapsedMs = Math.max(0, nowMs - firstDirtyAtMs);
  const effectiveDirtyAgeMs = Math.max(elapsedMs, fileAgeMs);
  const withinHorizon = effectiveDirtyAgeMs < input.maxAgeMs;
  return {
    firstDirtyAtIso, firstDirtyAtMs, elapsedMs, fileAgeMs, effectiveDirtyAgeMs, withinHorizon,
    retryAfterMs: withinHorizon ? computeDirtyRetryAfterMs(effectiveDirtyAgeMs, input.maxAgeMs) : 0,
  };
}

/**
 * Clear a dirty-file horizon checkpoint on observed clean/committed resolution.
 * When `expectedFirstDirtyAt` is provided, clears only if no newer dirty episode replaced it (CAS).
 */
export async function clearDirtyHorizon(
  engine: SqlEngine,
  input: { sourceId: string; incarnation: string; relPath: string; expectedFirstDirtyAt?: string },
): Promise<void> {
  if (lacksRawSql(engine)) return;
  const fp = dirtyHorizonFingerprint(input.sourceId, input.incarnation, input.relPath);
  const sql = input.expectedFirstDirtyAt
    ? `DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2 AND completed_keys->0->>'first_dirty_at'=$3`
    : 'DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2';
  const params = input.expectedFirstDirtyAt ? [DIRTY_HORIZON_OP, fp, input.expectedFirstDirtyAt] : [DIRTY_HORIZON_OP, fp];
  // silent-read-ok: best-effort cleanup of expired dirty-file horizon checkpoint
  await engine.executeRaw(sql, params).catch(err => { rethrowCapabilityRefusal(err); });
}
