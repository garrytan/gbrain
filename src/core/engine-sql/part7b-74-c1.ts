/** Part 7b (7.4, c1): the statements of `gbrain repair generations`, the fence/slug-conflict verification and the hold fix, as master's callers sent them. */
import type { SqlExecutor } from './executor.ts';
import { renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';
import { filterFragment, type GenerationRepairFilter } from './generation-repair.ts';

/** One ledger item of a generation (`generation_id` is BIGINT: text on Postgres). */
export interface GenerationRepairItemRow { generation_id: number | string; item_key: string; identity_hash: string; action: string; preimage: Record<string, unknown> | null }
/** A live generation whose completeness lists earlier outputs it left live unmatched. */
export interface UnmatchedGenerationRow {
  id: number | string; source_id: string; owner_key: string; activation_id: string | null;
  unmatched: Array<{ slug: string; why: string; missing: { claims: number; quotes: number; citations: number } | null }>;
}
/** A live generation and the superseded generation it replaced. */
export interface RestorableGenerationRow { id: number | string; source_id: string; owner_key: string; generation: number; prev_id: number | string; prev_generation: number }
/** The retained proposal of a held row and its hold id. */
export interface HeldGenerationProposalRow { proposal: unknown[] | null; hold_id: string }
/** The sync-hold codes whose oldest hold a repair verification reports. */
export type SyncHoldCode = 'invalid_fence' | 'frontmatter_slug_conflict';

const run = async <R>(exec: SqlExecutor, fragment: SqlFragment): Promise<R[]> => {
  const { text, params } = renderFragment(fragment);
  return exec.executeRaw<R>(text, params);
};

export async function readGenerationItemsByIds(exec: SqlExecutor, generationIds: readonly number[]): Promise<GenerationRepairItemRow[]> {
  return exec.executeRaw<GenerationRepairItemRow>('SELECT generation_id, item_key, identity_hash, action, preimage FROM derived_generation_items WHERE generation_id = ANY($1::bigint[])', [[...generationIds]]);
}

export async function listUnmatchedGenerationRows(exec: SqlExecutor, sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<UnmatchedGenerationRow[]> {
  return run(exec, sqlFragment`SELECT g.id, g.source_id, g.owner_key, g.activation_id, g.completeness->'unmatched' AS unmatched FROM derived_generations g
      WHERE g.source_id = ANY(${[...sourceIds]}::text[]) AND g.kind = ${kind} AND g.state = 'live' AND jsonb_typeof(g.completeness->'unmatched') = 'array'${filterFragment(filter)} ORDER BY g.id`);
}

export async function listRestorableGenerationRows(exec: SqlExecutor, sourceIds: readonly string[], kind: string, filter: GenerationRepairFilter): Promise<RestorableGenerationRow[]> {
  return run(exec, sqlFragment`SELECT g.id, g.source_id, g.owner_key, g.generation, p.id AS prev_id, p.generation AS prev_generation
         FROM derived_generations g JOIN derived_generations p ON p.superseded_by = g.id AND p.state = 'superseded'
        WHERE g.source_id = ANY(${[...sourceIds]}::text[]) AND g.kind = ${kind} AND g.state = 'live'${filterFragment(filter)} ORDER BY g.id`);
}

export async function readHeldGenerationProposal(exec: SqlExecutor, id: number): Promise<HeldGenerationProposalRow | null> {
  const [row] = await exec.executeRaw<HeldGenerationProposalRow>(`SELECT proposal, hold_id FROM derived_generations WHERE id=$1 AND state='held'`, [id]);
  return row ?? null;
}

/** The one job name master's caller read. */
export const MAINTENANCE_JOB = 'autopilot-global-maintenance';

/** The hold codes and job name the members serve are the ones master's callers read; any other is refused on every engine. */
export function checkSyncHoldCode(code: string): asserts code is SyncHoldCode {
  if (!Object.hasOwn(OLDEST_HOLD, code)) throw new Error(`readOldestSyncHoldAt reads invalid_fence and frontmatter_slug_conflict holds only (got ${JSON.stringify(code)})`);
}
export function checkMaintenanceJob(name: string): asserts name is typeof MAINTENANCE_JOB {
  if (name !== MAINTENANCE_JOB) throw new Error(`readLastFinishedJobAt reads the last global maintenance job only (got ${JSON.stringify(name)})`);
}

/** The latest `finished_at` of the completed global maintenance jobs, as UTC ISO seconds, or null. */
export async function readLastFinishedJobAt(exec: SqlExecutor, name: typeof MAINTENANCE_JOB): Promise<string | null> {
  checkMaintenanceJob(name);
  const [row] = await exec.executeRaw<{ at: string | null }>(`SELECT to_char(max(finished_at) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS at
    FROM minion_jobs WHERE name='autopilot-global-maintenance' AND status='completed'`);
  return row?.at ?? null;
}

const OLDEST_HOLD: Record<SyncHoldCode, string> = {
  invalid_fence: `SELECT min(completed_keys->0->>'held_at') AS held_at FROM op_checkpoints
    WHERE op='sync-hold' AND completed_keys->0->>'code'='invalid_fence' AND completed_keys->0->>'source_id'=ANY($1::text[])`,
  frontmatter_slug_conflict: `SELECT min(completed_keys->0->>'held_at') AS held_at FROM op_checkpoints
    WHERE op='sync-hold' AND completed_keys->0->>'code'='frontmatter_slug_conflict' AND completed_keys->0->>'source_id'=ANY($1::text[])`,
};

/** The earliest `held_at` of the sources' sync holds with hold code `code`, or null. */
export async function readOldestSyncHoldAt(exec: SqlExecutor, code: SyncHoldCode, sourceIds: readonly string[]): Promise<string | null> {
  checkSyncHoldCode(code);
  const [row] = await exec.executeRaw<{ held_at: string | null }>(OLDEST_HOLD[code], [[...sourceIds]]);
  return row?.held_at ?? null;
}
