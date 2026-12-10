import type {SqlExecutor} from './executor.ts';
export interface SharedSkillCatalogIdentity { brain_id: string; token_secret: string; serving_epoch: string }

export async function readSharedSkillCatalogIdentity(exec: SqlExecutor): Promise<SharedSkillCatalogIdentity | undefined> {
  const [row] = await exec.executeRaw<SharedSkillCatalogIdentity>(
    'SELECT b.brain_id,s.token_secret,s.serving_epoch FROM persistence_brain b CROSS JOIN shared_skill_state s WHERE b.singleton=1 AND s.singleton=1');
  return row;
}
