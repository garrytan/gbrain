import type { EngineRawRead } from './cli-reads-ops.ts';
export interface GenerationRowKey { sourceId: string; kind: string; ownerKey: string }

export interface LiveGenerationRow {
  id: number;
  generation: number;
  input_pin: string | null;
  input_size: number | null;
  locator: string | null;
  items: Array<{ item_key: string; identity_hash: string }>;
}

const LIVE_ROW_SQL = `SELECT id, generation, input_pin, input_size, locator FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='live'`;

const LIVE_ITEMS_SQL = `SELECT item_key, identity_hash FROM derived_generation_items WHERE generation_id=$1 AND action IN ('published','kept','adopted','revived') ORDER BY item_key COLLATE "C"`;

const RESTORED_SQL = `SELECT restore_of IS NOT NULL AS restored FROM derived_generations
    WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='live'`;

const CLEAR_TIES_SQL = `DELETE FROM derived_generations WHERE source_id=$1 AND kind=$2 AND state='held' AND held_reason='tie' AND starts_with(owner_key, $3)`;

export async function readLiveGenerationRow(raw: EngineRawRead, key: GenerationRowKey): Promise<LiveGenerationRow | null> {
  const [row] = await raw<{ id: number; generation: number; input_pin: string | null; input_size: number | null; locator: string | null }>(
    LIVE_ROW_SQL, [key.sourceId, key.kind, key.ownerKey]);
  if (!row) return null;
  const items = await raw<{ item_key: string; identity_hash: string }>(LIVE_ITEMS_SQL, [row.id]);
  return { id: Number(row.id), generation: Number(row.generation), input_pin: row.input_pin, input_size: row.input_size === null ? null : Number(row.input_size),
    locator: row.locator, items };
}

export async function readGenerationRestored(raw: EngineRawRead, key: GenerationRowKey): Promise<boolean> {
  const [row] = await raw<{ restored: boolean }>(RESTORED_SQL, [key.sourceId, key.kind, key.ownerKey]);
  return row?.restored === true;
}

export async function clearTieHeldGenerationRows(raw: EngineRawRead, sourceId: string, kind: string, ownerPrefix: string): Promise<void> {
  await raw(CLEAR_TIES_SQL, [sourceId, kind, ownerPrefix]);
}

export interface HeldGenerationRow {
  holdId: string;
  runId: string | null;
  inputPin: string | null;
  inputSize: number | null;
  setHash: string;
  reason: string;
  context: string;
  proposal: string | null;
  proposalBytes: number;
}
const HELD_ROW_SQL = `SELECT id, hold_id FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held'`;
const BUMP_ATTEMPTS_SQL = `UPDATE derived_generations SET attempts=attempts+1, updated_at=now() WHERE id=$1`;
const DELETE_ROW_SQL = `DELETE FROM derived_generations WHERE id=$1`;
const INSERT_HELD_SQL = `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, input_pin, input_size, item_set_hash,
       held_reason, held_context, proposal, proposal_bytes, attempts)
     VALUES ($1,$2,$3,0,'held',$4,$5,$6,$7,$8,$9,$10,$11::text::jsonb,$12::text::jsonb,$13,1)`;
export function checkGenerationJsonNumbers(op: string, column: string, text: string | null): void {
  if (text === null) return;
  let huge = false;
  try {
    JSON.parse(text, (_key, value: unknown) => {
      if (typeof value === 'number' && !Number.isFinite(value)) huge = true;
      return value;
    });
  } catch {
    return;
  }
  if (huge) throw new Error(`${op}: a JSON number in ${column} is past the double range`);
}
export function checkHeldGenerationRow(row: HeldGenerationRow): void {
  checkGenerationJsonNumbers('recordHeldGenerationRow', 'held_context', row.context);
  checkGenerationJsonNumbers('recordHeldGenerationRow', 'proposal', row.proposal);
}
export async function recordHeldGenerationRow(raw: EngineRawRead, key: GenerationRowKey, row: HeldGenerationRow): Promise<void> {
  checkHeldGenerationRow(row);
  const [existing] = await raw<{ id: number; hold_id: string }>(HELD_ROW_SQL, [key.sourceId, key.kind, key.ownerKey]);
  if (existing?.hold_id === row.holdId) {
    await raw(BUMP_ATTEMPTS_SQL, [existing.id]);
    return;
  }
  if (existing) await raw(DELETE_ROW_SQL, [existing.id]);
  await raw(INSERT_HELD_SQL, [key.sourceId, key.kind, key.ownerKey, row.runId, `held:${row.holdId}`, row.holdId, row.inputPin, row.inputSize, row.setHash,
    row.reason, row.context, row.proposal, row.proposalBytes]);
}
