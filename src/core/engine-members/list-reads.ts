import type { PageReadPolicy } from '../types.ts';
import type { PageSourceIdRow } from '../engine-sql/list-reads.ts';
export interface ListReadMembers {
  resolveChainAnchorRows(slug: string, policy: PageReadPolicy): Promise<PageSourceIdRow[]>;
  listLiveSlugSourceIds(slug: string): Promise<string[]>;
}
