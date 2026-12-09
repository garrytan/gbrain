import type { ChatUsageLogRow } from '../../engine-sql/chat-usage.ts';
import { storeCall, type StoreMember } from './common.ts';

/** Appends one chat usage ledger row; `created_at` crosses as ISO text (a Date) or the caller's text, null for now. */
export const logChatUsage: StoreMember<[row: ChatUsageLogRow], void> = async (brain, row) => {
  const created = row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at ?? null;
  await storeCall({ member: 'logChatUsage' }, () => brain.logChatUsage({ ...row, created_at: created }));
};
