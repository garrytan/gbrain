import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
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

/** Static predicate over alias `p`: machine-written or trust-backfill/claim/relower origin without an owner decision. */
export const ATOM_TRUST_PRESERVED_VISIBILITY_SQL = `(p.write_origin->>'channel' = 'derive:atoms' OR (p.write_origin->>'channel' IN ('trust_backfill', 'trust_claim', 'trust_relower') AND NOT (p.write_origin ? 'owner_decision')))`;

/** Static predicate over alias `p`: origin-unknown (NULL) or non-owner machine/trust-backfill write origin. */
export const ATOM_MACHINE_OR_UNKNOWN_ORIGIN_SQL = `(p.write_origin IS NULL OR ${ATOM_TRUST_PRESERVED_VISIBILITY_SQL})`;

/** Static predicate over alias `p`: live inline atom with no user/owner curation marks (excludes `readable_by` and `pinned_question`, preserved in place by preserveAtomMarkdownMetadata). */
export const ATOM_NOT_USER_CURATED_SQL = `p.body_storage = 'inline'
    AND p.trust_tier NOT IN ('operator_curated', 'user_confirmed')
    AND ${ATOM_MACHINE_OR_UNKNOWN_ORIGIN_SQL}
    AND NULLIF(btrim(COALESCE(p.frontmatter->>'imported_from', '')), '') IS NULL
    AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = p.source_id AND (f.source_markdown_slug = p.slug OR f.entity_slug = p.slug)
      AND f.expired_at IS NULL
      AND (f.trust_tier IN ('operator_curated', 'user_confirmed')
        OR COALESCE(f.write_origin->>'channel', '') LIKE 'cli:%'
        OR COALESCE(f.write_origin->>'channel', '') LIKE 'mcp:%'))
    AND NOT EXISTS (SELECT 1 FROM takes t WHERE t.page_id = p.id AND COALESCE(t.source, '') <> 'cli:takes-bootstrap-from-pages')
    AND NOT EXISTS (SELECT 1 FROM timeline_entries te WHERE te.page_id = p.id
      AND te.event_page_id IS NULL
      AND (te.trust_tier IN ('operator_curated', 'user_confirmed')
        OR COALESCE(te.write_origin->>'channel', '') LIKE 'cli:%'
        OR COALESCE(te.write_origin->>'channel', '') LIKE 'mcp:%'))
    AND NOT EXISTS (SELECT 1 FROM tags tg WHERE tg.page_id = p.id)`;

const ATOM_AUTO_RETIRE_EXTRA_SQL = `COALESCE(p.frontmatter->>'extracted_by', '') LIKE 'extract\\_atoms%'
    AND NOT (p.frontmatter ? 'readable_by')
    AND NOT (p.frontmatter ? 'pinned_question')
    AND ${ATOM_NOT_USER_CURATED_SQL}`;

/**
 * Live inline atom rows with `extract_atoms` provenance and no user/owner curation, tags, ACLs, pins, or
 * non-bootstrap annotations. Applied across every automatic retirement and evidence route.
 */
export async function readAtomAutoRetireEligible(raw: EngineRawRead, sourceId: string, slugs: readonly string[]): Promise<Set<string>> {
  if (!slugs.length) return new Set();
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug FROM pages p
    WHERE p.source_id = ${sourceId} AND p.type = 'atom' AND p.deleted_at IS NULL
      AND p.slug = ANY(${[...slugs]}::text[]) AND ${trustedSql(ATOM_AUTO_RETIRE_EXTRA_SQL)}`);
  const rows = await raw<{ slug: string }>(text, params);
  return new Set(rows.map(row => row.slug));
}

/**
 * Unrecorded inline atom rows whose live revision was stamped directly by the `derive:atoms` trust trigger
 * (`v226`+) with `extract_atoms` provenance and no user/owner additions. Any user edit replaces `write_origin`.
 */
export async function readAtomWriteOriginEvidence(raw: EngineRawRead, sourceId: string, slugs: readonly string[]): Promise<Set<string>> {
  if (!slugs.length) return new Set();
  const { text, params } = renderFragment(sqlFragment`SELECT p.slug FROM pages p
    WHERE p.source_id = ${sourceId} AND p.type = 'atom' AND p.deleted_at IS NULL
      AND p.slug = ANY(${[...slugs]}::text[]) AND ${trustedSql(ATOM_AUTO_RETIRE_EXTRA_SQL)}
      AND p.write_origin->>'channel' = 'derive:atoms'`);
  const rows = await raw<{ slug: string }>(text, params);
  return new Set(rows.map(row => row.slug));
}

/** The held row `recordHeldGenerationRow` keeps. `context` and `proposal` are JSON text; a null `proposal` keeps no copy. */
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

/** The held row of a key. */
const HELD_ROW_SQL = `SELECT id, hold_id FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held'`;

/** Counts one more attempt of the held row $1. */
const BUMP_ATTEMPTS_SQL = `UPDATE derived_generations SET attempts=attempts+1, updated_at=now() WHERE id=$1`;

/** Deletes the row $1. */
const DELETE_ROW_SQL = `DELETE FROM derived_generations WHERE id=$1`;

/** Inserts the key's held row. */
const INSERT_HELD_SQL = `INSERT INTO derived_generations (source_id, kind, owner_key, generation, state, run_id, operation_id, hold_id, input_pin, input_size, item_set_hash,
       held_reason, held_context, proposal, proposal_bytes, attempts)
     VALUES ($1,$2,$3,0,'held',$4,$5,$6,$7,$8,$9,$10,$11::text::jsonb,$12::text::jsonb,$13,1)`;

/**
 * Refuses JSON text that holds a number past the double range (such as `1e400`) on every engine, before anything is
 * written. Postgres stores it as `numeric`, but every gbrain reader parses it to `Infinity`, which `JSON.stringify`
 * writes back as `null`; the Rust store cannot parse it. gbrain's own writers build this text with `JSON.stringify`,
 * which never writes such a number. Text that is not JSON is left to the engine's own refusal.
 */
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

/** The JSON text checks of `recordHeldGenerationRow`. */
export function checkHeldGenerationRow(row: HeldGenerationRow): void {
  checkGenerationJsonNumbers('recordHeldGenerationRow', 'held_context', row.context);
  checkGenerationJsonNumbers('recordHeldGenerationRow', 'proposal', row.proposal);
}

/**
 * Records `row` as the held row of `key`: the same hold counts one more attempt; another hold replaces it. Runs in the
 * caller's transaction.
 */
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
