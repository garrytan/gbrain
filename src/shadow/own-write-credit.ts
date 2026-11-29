/**
 * Which of a followed transaction's own writes the shadow seal may credit (docs/designs/SHADOW_OWN_WRITE_CREDIT.md).
 *
 * The engine counts an outermost followed transaction's row changes per sealed relation
 * (src/core/postgres-engine/own-writes.ts). The wrapper (wrapper.ts `wrapTransaction`) books a count into the ledger
 * only after the transaction committed and its follow batch was published, and only the part `creditable` allows:
 *
 * - no credit at all when the published frame holds an `invalid` item or a relation-level item (the follower re-reads
 *   or invalidates a whole relation; a count cannot say which of its rows the follower saw);
 * - per relation, credit only for a relation the follower applies (the seed plan) for which the frame holds a rows item;
 * - `page_projection_jobs` has no follower relation of its own: the follower carries a job row through the pages row of
 *   the same source and slug (seed.ts `relationRead` joins it), so it is credited only when the frame holds a pages
 *   rows item. That every job row a credited transaction writes belongs to a page the frame names is not checked at
 *   run time (no statement is parsed); the census guard proves it for every member that writes the queue
 *   (test/e2e/own-write-credit-census.test.ts). A job write without its page item refuses the seal.
 *
 * Anything left out keeps the counters ahead of the ledger, so the seal refuses: the credit can only fall short.
 */
import type { OwnCounts, OwnWriteLedger, OwnWriteRequest } from '../core/postgres-engine/own-writes.ts';
import type { Invalidation } from './invalidations.ts';

/** The carried table credited only through its pages row (seal.ts SEAL_CARRIED_TABLES). */
export const PROJECTION_JOBS = 'page_projection_jobs';

/** One booked transaction, for the census test. */
export interface OwnWriteCreditRecord {
  backend: { pid: string; at: string } | undefined;
  credited: ReadonlyMap<string, OwnCounts>;
  items: readonly Invalidation[];
}

/**
 * The credit state the wrapper reads, filled by attach.ts once the seal's count is on (`countSealWrites`): the engine's
 * ledger, and the relations the follower applies. Either one null: no transaction asks for a count.
 */
export interface OwnWriteCredit {
  ledger: OwnWriteLedger | null;
  relations: Pick<ReadonlySet<string>, 'has'> | null;
  /** Test seam: told each transaction booked into the ledger. */
  onCredit?: (record: OwnWriteCreditRecord) => void;
}

/** The part of `counts` the seal may credit, given the published frame's items and the follower's relations. */
export function creditable(counts: ReadonlyMap<string, OwnCounts> | null, items: readonly Invalidation[] | null, relations: Pick<ReadonlySet<string>, 'has'> | null): Map<string, OwnCounts> {
  const out = new Map<string, OwnCounts>();
  if (!counts || !items || !relations || items.some((item) => item.kind !== 'rows')) return out;
  const rows = new Set(items.map((item) => (item as { relation: string }).relation));
  const applied = (relation: string): boolean => relations.has(relation) && rows.has(relation);
  for (const [name, c] of counts) {
    if (c[0] === 0n && c[1] === 0n && c[2] === 0n) continue;
    if (name === PROJECTION_JOBS ? applied('pages') : applied(name)) out.set(name, c);
  }
  return out;
}

/** Books one committed, published transaction into the ledger. Never throws. */
export function bookCredit(credit: OwnWriteCredit, ledger: OwnWriteLedger, bucket: number, req: OwnWriteRequest, items: readonly Invalidation[] | null): void {
  try {
    const credited = creditable(req.counts, items, credit.relations);
    ledger.commit(bucket, credited);
    credit.onCredit?.({ backend: req.backend, credited, items: items ?? [] });
  } catch { /* the shadow never fails a call; no credit only makes a seal refuse */ }
}
