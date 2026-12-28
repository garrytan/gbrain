import type {ChatCensusRow} from '../engine-sql/list-reads.ts';
import type { PageReadPolicy } from '../types.ts';
import type { PageSourceIdRow, TargetProbeSqlRow } from '../engine-sql/list-reads.ts';
export interface ListReadMembers {
  readChatCensusRows(sourceIds: readonly string[], chatTypes: readonly string[], dmTypes: readonly string[], hidePrivate: boolean): Promise<ChatCensusRow[]>;
  resolveChainAnchorRows(slug: string, policy: PageReadPolicy): Promise<PageSourceIdRow[]>;
  listLiveSlugSourceIds(slug: string): Promise<string[]>;
  probeTargetRows(slug: string, policy: PageReadPolicy, chunkManifest?: boolean): Promise<TargetProbeSqlRow[]>;
}
