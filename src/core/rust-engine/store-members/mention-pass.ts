/**
 * The mention pass's source list and the stamp read `extract` makes (BrainEngine listMentionSourceIds and
 * readPageStampTimes; SQL in engine-sql/mention-pass.ts and engine-sql/mention-reads.ts), served by gbrain-store
 * `mention_state`. The store orders ids bytewise. That differs from Postgres's locale `ORDER BY id` for some valid
 * hyphen/digit ids; preserve the original SQL statement and resolve that cross-engine gap as a separate decision.
 */
import type { PageStampTimeRow } from '../../engine-sql/mention-reads.ts';
import { storeCall, type StoreMember } from './common.ts';

export const listMentionSourceIds: StoreMember<[], Array<{ id: string }>> = async brain =>
  (await storeCall({ member: 'listMentionSourceIds' }, () => brain.listMentionSourceIds())) as Array<{ id: string }>;

export const readPageStampTimes: StoreMember<[slugs: string[], sourceIds: string[]], PageStampTimeRow[]> = async (brain, slugs, sourceIds) =>
  (await storeCall({ member: 'readPageStampTimes' }, () => brain.readPageStampTimes([...slugs], [...sourceIds]))) as PageStampTimeRow[];
