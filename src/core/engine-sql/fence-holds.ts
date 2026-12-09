import type { EngineRawRead } from './cli-reads-ops.ts';
export interface FenceHoldRow {
  source_id: string;
  kind: string;
  owner_key: string;
  held_reason: string;
  held_context: Record<string, unknown> | null;
  created_at: string;
}

const EVERY_OWNER_SQL = `SELECT source_id, kind, owner_key, held_reason, held_context, created_at::text AS created_at FROM derived_generations
      WHERE source_id = ANY($1::text[]) AND kind = ANY($2::text[]) AND state = 'held'
      ORDER BY created_at, id`;

const ONE_OWNER_SQL = `SELECT source_id, kind, owner_key, held_reason, held_context, created_at::text AS created_at FROM derived_generations
      WHERE source_id = ANY($1::text[]) AND kind = ANY($2::text[]) AND state = 'held' AND owner_key = $3
      ORDER BY created_at, id`;

export async function listFenceHoldRows(raw: EngineRawRead, sourceIds: readonly string[], kinds: readonly string[], ownerKey?: string): Promise<FenceHoldRow[]> {
  const params: unknown[] = [[...sourceIds], [...kinds]];
  if (ownerKey !== undefined) params.push(ownerKey);
  return raw<FenceHoldRow>(ownerKey === undefined ? EVERY_OWNER_SQL : ONE_OWNER_SQL, params);
}

const GENERATION_KEY_LOCK_SQL = 'SELECT pg_advisory_xact_lock(hashtext($1)::bigint)';

export async function lockGenerationKey(raw: EngineRawRead, lockKey: string): Promise<void> {
  await raw(GENERATION_KEY_LOCK_SQL, [lockKey]);
}



/** A held page's file state, as `fenceHoldEntries` reads it: `database_only` when the page records no file. */
export interface FenceHoldFileRow { source_id: string; slug: string; database_only: boolean }

const FENCE_HOLD_FILES_SQL = `SELECT source_id, slug, NULLIF(btrim(source_path), '') IS NULL AS database_only FROM pages
      WHERE source_id = ANY($1::text[]) AND slug = ANY($2::text[]) AND deleted_at IS NULL`;


/** The live pages of `slugs` in `sourceIds`, with whether each records no file. */
export async function readFenceHoldFiles(raw: EngineRawRead, sourceIds: readonly string[], slugs: readonly string[]): Promise<FenceHoldFileRow[]> {
  return raw<FenceHoldFileRow>(FENCE_HOLD_FILES_SQL, [[...sourceIds], [...slugs]]);
}
