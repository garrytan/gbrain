import { storeCall, type StoreMember } from './common.ts';
export const listSourceLastCommits: StoreMember<[sourceIds: readonly string[]], { last_commit: string | null }[]> = async (brain, sourceIds) => {
  const commits: { last_commit: string | null }[] = [];
  for (const sourceId of [...new Set(sourceIds)].sort()) {
    const row = await storeCall({ member: 'listSourceLastCommits', sourceId }, () => brain.getSource(sourceId)) as { last_commit?: string | null } | null;
    if (row) commits.push({ last_commit: row.last_commit ?? null });
  }
  return commits;
};
