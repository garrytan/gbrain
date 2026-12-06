/**
 * The page-list, slug-source, access and storage-shelf reads of BrainEngine (SQL and contracts in engine-sql/list-reads.ts).
 * `BrainEngine` extends this interface.
 */
import type { PageReadPolicy } from '../types.ts';
import type { PageSourceIdRow } from '../engine-sql/list-reads.ts';

export interface ListReadMembers {
  /** The sources holding a live page at `slug`, by id in byte order (page-ref ambiguity, quarantine clear, --grammar). */
  listLiveSlugSourceIds(slug: string): Promise<string[]>;
  /** Every live copy of `slug` the read policy admits, as `{ id, source_id }`, by source id (relational chain anchors). */
  resolveChainAnchorRows(slug: string, policy: PageReadPolicy): Promise<PageSourceIdRow[]>;
}
