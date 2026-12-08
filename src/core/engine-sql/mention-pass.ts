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
