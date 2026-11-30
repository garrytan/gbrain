/**
 * Which gbrain operations carry a policy verb, and the typed effect each derives from its validated parameters
 * (three-features plan PR 3, item 8). A call whose parameters derive no effect (a soft delete, a dry run) is not an
 * outside action and passes untouched; missing inputs are never invented. Import-light: operation-load.ts reads it to
 * stamp `policyVerb` and `effect` into every operation (and so into the generated manifest).
 *
 * delete_page: a purge removes the page with no 72-hour restore, so it counts as delete (decision E); a soft delete
 * does not.
 */
import type { AgentVerb } from '../agent-verbs.ts';
import type { PolicyQuery } from './evaluate.ts';

export interface PolicyEffect { verb: AgentVerb; effectOf: (params: Record<string, unknown>) => PolicyQuery | null }

export const POLICY_EFFECTS: Readonly<Record<string, PolicyEffect>> = {
  delete_page: { verb: 'delete', effectOf: p => (p.purge === true ? { verb: 'delete' } : null) },
};
