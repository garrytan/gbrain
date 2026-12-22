/** Example principals for the work graph tests. Tokens are made up; the default token of each is its own key. */
import type { WorkPrincipalSeed } from '../../src/core/work-graph/index.ts';

export const TEST_PROJECT = 'proj-example';

const ENGINEER = ['work_read', 'work_claim', 'work_report'];
const PRINCIPALS: Readonly<Record<string, Omit<WorkPrincipalSeed, 'raw_token' | 'project_id'>>> = {
  tok_worker_a: { principal_id: 'worker_a', role: 'engineer', task_id: 'TASK-1', thread_id: 'thr-a', scopes: ENGINEER },
  tok_worker_b: { principal_id: 'worker_b', role: 'engineer', task_id: 'TASK-1', thread_id: 'thr-b', scopes: ENGINEER },
  tok_revocable: { principal_id: 'worker_revocable', role: 'engineer', task_id: 'TASK-1', thread_id: 'thr-c', scopes: ENGINEER },
  tok_verifier: { principal_id: 'verifier', role: 'verifier', scopes: ['work_read', 'work_verify'] },
  tok_captain: { principal_id: 'captain', role: 'captain', scopes: ENGINEER },
};

export function testPrincipalSeeds(tokenOf: (key: string) => string = (key) => key): WorkPrincipalSeed[] {
  return Object.entries(PRINCIPALS).map(([key, p]) => ({ ...p, raw_token: tokenOf(key), project_id: TEST_PROJECT }));
}
