/**
 * The mention pass's statements (src/core/mentions/pass.ts), each with the text and parameters the pass ran through
 * `executeRaw`; only their home moved. Each member runs on the engine it is called on, so a member called on a
 * transaction's engine runs in that transaction, as the statement did. The Rust engine answers the same members from
 * its store (rust/crates/gbrain-store/src/mention_state.rs, rust/docs/store/mention-state.md).
 */

/** The engine's own `executeRaw`, so each statement takes the path it took before (Postgres counts the raw gauge). */
export interface MentionRaw {
  executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]>;
}

/**
 * How far before its count's own statement time a status row saves `counted_at` (seconds). Coverage adds the due
 * pages written at or after `counted_at` to the saved count. Defined here, where the status write applies it, and
 * re-exported by `src/core/mentions/pass.ts` with the reasoning. The Rust store's `MENTION_COUNT_MARGIN_US`
 * (mention_state.rs) holds the same value.
 */
export const MENTION_COUNT_MARGIN_SECONDS = 5;

export type MentionStatusState = 'complete' | 'pending' | 'disabled' | 'failed';

/** One status write: the columns `writeStatus` set (null keeps the stored value, except `error`). */
export interface MentionStatusPatch {
  state: MentionStatusState;
  pending: number | null;
  lastPassAt: string | null;
  error: string | null;
  bumpGeneration: boolean;
  /** The policy fingerprint to store; `setFingerprint` false keeps the stored one. */
  fingerprint: string | null;
  setFingerprint: boolean;
  /**
   * The clock reading taken with `pending` (`countPagesDueForMentionsAt`, microsecond ISO text); the row saves it
   * less `MENTION_COUNT_MARGIN_SECONDS` as `counted_at`. Unset: the write's own time less the margin.
   */
  countedAt?: string | null;
}


/**
 * Every source id in the original caller's `ORDER BY id` order. Do not add an explicit collation: the SQL statement text
 * and database ordering are the contract. The Rust store's byte-order route differs for some valid hyphen/digit ids under
 * the Postgres locale; that cross-engine ordering gap is an explicit follow-up decision, not a reason to change SQL output.
 */
export async function listMentionSourceIds(raw: MentionRaw): Promise<Array<{ id: string }>> {
  return raw.executeRaw<{ id: string }>('SELECT id FROM sources ORDER BY id');
}

/** Insert or update one source's status row (pass.ts writeStatus). */
export async function writeMentionIndexStatus(raw: MentionRaw, sourceId: string, patch: MentionStatusPatch): Promise<void> {
  await raw.executeRaw(
    `INSERT INTO mention_index_status (source_id, generation, state, pending, counted_at, last_pass_at, policy_fingerprint, error, updated_at)
     VALUES ($1, CASE WHEN $6::boolean THEN 1 ELSE 0 END, $2, COALESCE($3::int, 0), COALESCE($9::text::timestamptz, now()) - ($10::int * interval '1 second'), $4::timestamptz, $7, $5, now())
     ON CONFLICT (source_id) DO UPDATE SET
       state = EXCLUDED.state,
       pending = COALESCE($3::int, mention_index_status.pending),
       counted_at = CASE WHEN $3::int IS NULL THEN mention_index_status.counted_at ELSE COALESCE($9::text::timestamptz, now()) - ($10::int * interval '1 second') END,
       last_pass_at = COALESCE($4::timestamptz, mention_index_status.last_pass_at),
       error = $5,
       generation = mention_index_status.generation + CASE WHEN $6::boolean THEN 1 ELSE 0 END,
       policy_fingerprint = CASE WHEN $8::boolean THEN $7 ELSE mention_index_status.policy_fingerprint END,
       updated_at = now()`,
    [sourceId, patch.state, patch.pending ?? null, patch.lastPassAt ?? null, patch.error ?? null, patch.bumpGeneration === true,
      patch.fingerprint ?? null, patch.setFingerprint, patch.countedAt ?? null, MENTION_COUNT_MARGIN_SECONDS]);
}

