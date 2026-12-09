/**
 * The single-source sync routing read src/core/sync-dispatch-read.ts ran through `executeRaw`: the source row, its
 * claim and company-brain receipt, and the brain's persistence mode, in one round trip. The statement text is the
 * caller's, with the managed-mode scalar fragment (engine-sql/persistence-state.ts) written through, so PGLite and Postgres answer
 * exactly as before. The Rust engine builds the same row from its source members
 * (src/core/rust-engine/store-members/cli-reads-import.ts).
 */
import { SYNC_DISPATCH_SQL as PERSISTENCE_SYNC_DISPATCH_SQL } from './persistence-state.ts';

export interface SyncDispatchRow {
  /** Null when no source has the id. */
  id: string | null; archived: boolean | null; config: unknown; incarnation: string | null; local_path: string | null;
  claimed: boolean; company_receipt: boolean;
  /** `enabled` of every managed-mode row. */
  modes: unknown[];
}

/** The canonical persistence-state statement, re-exported from the sync-routing member's home. */
export const SYNC_DISPATCH_SQL = PERSISTENCE_SYNC_DISPATCH_SQL;

/** The routing row of `sourceId`: the source row, its claim and company-brain receipt, and the brain's persistence mode. */
export async function readSyncDispatchRow(exec: { executeRaw<R = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<R[]> }, sourceId: string): Promise<SyncDispatchRow | undefined> {
  const rows = await exec.executeRaw<SyncDispatchRow>(SYNC_DISPATCH_SQL, [sourceId]);
  return rows[0];
}
