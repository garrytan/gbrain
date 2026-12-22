/**
 * The serve's side of the Hermes per-turn hook (IPC kind `active_task`): the
 * active task goes into a turn only while this brain is confirmed to serve one
 * person, read now, because a brain can start serving more people after setup.
 * Any other answer, a failed read included, is null.
 */
import { brainShared } from '../access/serves.ts';
import type { ActiveTaskRequest, ActiveTaskResponse } from '../context/resolve-ipc.ts';
import type { BrainEngine } from '../engine.ts';
import { newSourceJoinsDefaultSearch } from '../source-default-search.ts';
import { renderContinuityTurn1Block } from './envelope.ts';
import { getTaskContext } from './store.ts';

/** No member besides the owner, access.serves reads one, and the audience is personal by declaration or by a successful usage read. */
async function brainServesOnePerson(engine: BrainEngine): Promise<boolean> {
  try {
    return !(await brainShared(engine)) && await newSourceJoinsDefaultSearch(engine);
  } catch {
    return false;
  }
}

/** The task is read from this brain by the id the hook's snapshot names, so a snapshot of another brain's task gets nothing. */
export async function onePersonActiveTask(engine: BrainEngine, req: Omit<ActiveTaskRequest, 'kind' | 'protocol' | 'secret'>): Promise<ActiveTaskResponse> {
  const none: ActiveTaskResponse = { ok: true, protocol: 2, block: null };
  if (typeof req.owner_id !== 'string' || typeof req.task_id !== 'string' || !(await brainServesOnePerson(engine))) return none;
  const found = await getTaskContext(engine, { remote: false, ownerId: req.owner_id }, { task_id: req.task_id, ...(req.source_id ? { source_id: req.source_id } : {}) });
  return found.authorized && found.task.status === 'active' ? { ...none, block: renderContinuityTurn1Block(found.turn1_envelope) } : none;
}
