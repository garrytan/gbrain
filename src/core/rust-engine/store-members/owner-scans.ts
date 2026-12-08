import type { OverdueHoldKind } from '../../engine-sql/persistence-owner-scans.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
export const listOverdueHeldWrites: StoreMember<[hostId: string, maxWaitMs: number, hold: OverdueHoldKind, opts?: { signal?: AbortSignal }], Record<string, unknown>[]> =
  async () => refuseMember('listOverdueHeldWrites', 'owner worktree holds are not exposed through the typed store fixture');

export const listOwnerRecoveryHeads: StoreMember<[hostId: string, excluded: readonly string[], opts?: { signal?: AbortSignal; direct?: boolean }], Record<string, unknown>[]> =
  async () => refuseMember('listOwnerRecoveryHeads', 'owner worktree recovery rows are not exposed through the typed store fixture');

export const listSourceLastCommits: StoreMember<[sourceIds: readonly string[]], { last_commit: string | null }[]> = async (brain, sourceIds) => {
  const commits: { last_commit: string | null }[] = [];
  for (const sourceId of [...new Set(sourceIds)].sort()) {
    const row = await storeCall({ member: 'listSourceLastCommits', sourceId }, () => brain.getSource(sourceId)) as { last_commit?: string | null } | null;
    if (row) commits.push({ last_commit: row.last_commit ?? null });
  }
  return commits;
};
