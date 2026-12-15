/**
 * The mention pass's source list, the stamp read `extract` makes and the by-mention rebuild and explain reads
 * (BrainEngine listMentionSourceIds, readPageStampTimes, readPageRevisionForShare, readExplainPage,
 * readExplainScanPage, countMentionLinksTo, readPageNameText, listFrontmatterAliasNorms and listRejectedDeclarationPages;
 * SQL in engine-sql/mention-pass.ts and engine-sql/mention-reads.ts), served by gbrain-store `mention_state` and
 * `cli_reads/mention_reads.rs`. The store orders ids bytewise. That differs from Postgres's locale `ORDER BY id` for some valid
 * hyphen/digit ids; preserve the original SQL statement and resolve that cross-engine gap as a separate decision.
 */
import type { ExplainScanPageRow, PageNameTextRow, PageStampTimeRow } from '../../engine-sql/mention-reads.ts';
import type { MentionStatusPatch } from '../../engine-sql/mention-pass.ts';
import { storeCall, type StoreMember } from './common.ts';

export const listMentionSourceIds: StoreMember<[], Array<{ id: string }>> = async brain =>
  (await storeCall({ member: 'listMentionSourceIds' }, () => brain.listMentionSourceIds())) as Array<{ id: string }>;

export const writeMentionIndexStatus: StoreMember<[sourceId: string, patch: MentionStatusPatch], void> = async (brain, sourceId, patch) => { await storeCall({ member: 'writeMentionIndexStatus' }, () => brain.writeMentionIndexStatus(sourceId, patch)); };

export const readPageStampTimes: StoreMember<[slugs: string[], sourceIds: string[]], PageStampTimeRow[]> = async (brain, slugs, sourceIds) =>
  (await storeCall({ member: 'readPageStampTimes' }, () => brain.readPageStampTimes([...slugs], [...sourceIds]))) as PageStampTimeRow[];

export const readPageRevisionForShare: StoreMember<[sourceId: string, slug: string], Array<{ revision: string }>> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'readPageRevisionForShare' }, () => brain.readPageRevisionForShare(sourceId, slug))) as Array<{ revision: string }>;

export const readExplainPage: StoreMember<[sourceId: string, slug: string], Array<{ slug: string; type: string | null; title: string | null }>> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'readExplainPage' }, () => brain.readExplainPage(sourceId, slug))) as Array<{ slug: string; type: string | null; title: string | null }>;

export const readExplainScanPage: StoreMember<[sourceId: string, slug: string, version: number], ExplainScanPageRow[]> = async (brain, sourceId, slug, version) =>
  (await storeCall({ member: 'readExplainScanPage' }, () => brain.readExplainScanPage(sourceId, slug, version))) as ExplainScanPageRow[];

export const countMentionLinksTo: StoreMember<[pageId: number, sourceId: string, targets: readonly string[]], Array<{ n: number }>> = async (brain, pageId, sourceId, targets) =>
  (await storeCall({ member: 'countMentionLinksTo' }, () => brain.countMentionLinksTo(Number(pageId), sourceId, [...targets]))) as Array<{ n: number }>;

export const readPageNameText: StoreMember<[sourceId: string, slug: string], PageNameTextRow[]> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'readPageNameText' }, () => brain.readPageNameText(sourceId, slug))) as PageNameTextRow[];

export const listFrontmatterAliasNorms: StoreMember<[sourceId: string, slug: string], Array<{ alias_norm: string }>> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'listFrontmatterAliasNorms' }, () => brain.listFrontmatterAliasNorms(sourceId, slug))) as Array<{ alias_norm: string }>;

export const listRejectedDeclarationPages: StoreMember<[sourceId: string, types: readonly string[], pattern: string], PageNameTextRow[]> = async (brain, sourceId, types, pattern) =>
  (await storeCall({ member: 'listRejectedDeclarationPages' }, () => brain.listRejectedDeclarationPages(sourceId, [...types], pattern))) as PageNameTextRow[];
