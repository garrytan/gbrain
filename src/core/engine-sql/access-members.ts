import type { SqlExecutor } from './executor.ts';
export type AccessMemberKind = 'person' | 'audience';

export interface AccessMemberInsert { id: string; displayName: string | null; email: string | null; kind: AccessMemberKind; groups: readonly string[]; bindTokenId: string | null }

async function ensureGroups(exec: SqlExecutor, groups: readonly string[]): Promise<string[]> {
  const created: string[] = [];
  for (const g of groups) {
    const rows = await exec.executeRaw<{ id: string }>('INSERT INTO access_groups (id) VALUES ($1) ON CONFLICT (id) DO NOTHING RETURNING id', [g]);
    if (rows.length) created.push(g);
  }
  return created;
}

export async function insertAccessMember(exec: SqlExecutor, spec: AccessMemberInsert): Promise<{ groupsCreated: string[] }> {
  return exec.transaction(async tx => {
    await tx.executeRaw('INSERT INTO access_members (id, display_name, email, kind) VALUES ($1, $2, $3, $4)', [spec.id, spec.displayName, spec.email, spec.kind]);
    const groupsCreated = await ensureGroups(tx, spec.groups);
    for (const g of spec.groups) await tx.executeRaw('INSERT INTO access_group_members (group_id, member_id) VALUES ($1, $2) ON CONFLICT DO NOTHING', [g, spec.id]);
    if (spec.bindTokenId !== null) await tx.executeRaw('UPDATE access_tokens SET member_id = $2 WHERE id::text = $1', [spec.bindTokenId, spec.id]);
    return { groupsCreated };
  });
}
