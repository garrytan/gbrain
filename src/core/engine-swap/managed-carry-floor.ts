/**
 * The primary's request-sequence high-water mark, read for the managed carry's finish: the Rust store's counter must
 * end past every sequence the primary ever handed out, not only past the ones that still have a row. A request the
 * primary deleted, or an admission it rolled back, leaves the sequence ahead of `max(persistence_requests.sequence)`;
 * a request the Rust store then admits at that number would repeat one a barrier or a sweep cursor may still name.
 */
import type { BrainEngine } from '../engine.ts';

/**
 * The last value `persistence_requests.sequence`'s sequence handed out, as a decimal string ('0' when none was).
 * Postgres and PGLite both answer `last_value` and `is_called`; a primary with no such sequence answers undefined, and
 * the store then raises its counter past the carried requests only, as before.
 */
export async function primarySequenceFloor(primary: BrainEngine): Promise<string | undefined> {
  const [named] = await primary.executeRaw<{ seq: string | null }>(`SELECT pg_get_serial_sequence('persistence_requests', 'sequence')::text AS seq`);
  if (!named?.seq) return undefined;
  const [row] = await primary.executeRaw<{ last: string; called: boolean }>(`SELECT last_value::text AS last, is_called AS called FROM ${named.seq}`);
  if (!row) return undefined;
  return row.called ? row.last : '0';
}
