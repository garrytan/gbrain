/**
 * Whether an open engine is this machine's own brain, the one `config.json` and the session hooks belong to (#13376).
 *
 * The answer is fixed when the engine is opened. A long-running serve keeps its database for life, so looking the
 * selection up again later (a changed `.gbrain-mount`, a disabled mount) would hand the host's private sessions to a
 * mounted brain that is still open.
 */
import { HOST_BRAIN_ID } from './brain-registry.ts';
import { resolveBrainId } from './brain-resolver.ts';
import { getCliOptions } from './cli-options.ts';
import { engineKey } from './engine-key.ts';
import { databaseUrlReplacesHostBrain } from './host-database-url.ts';

const OPENED_BRAIN = Symbol.for('gbrain.engine.openedBrain');

/** `replaced`: no other brain was selected, but a database URL in the environment took the host's place. */
export type OpenedBrain = 'host' | 'mounted' | 'replaced';

function openedBrain(brainId: string): OpenedBrain {
  return brainId !== HOST_BRAIN_ID ? 'mounted' : databaseUrlReplacesHostBrain() ? 'replaced' : 'host';
}

/** Records which brain `engine` was opened for. Every path that opens a selected brain calls it before the engine is used. */
export function markEngineBrain(engine: object, brainId: string): void {
  Object.defineProperty(engineKey(engine), OPENED_BRAIN, { value: openedBrain(brainId), writable: true, configurable: true });
}

/** An engine nobody marked is judged by the current selection. */
export function brainOfEngine(engine: object): OpenedBrain {
  const marked = (engineKey(engine) as { [OPENED_BRAIN]?: OpenedBrain })[OPENED_BRAIN];
  if (marked) return marked;
  // silent-read-ok: when it isn't clear which brain this is, none of the host's folders is read
  try { return openedBrain(resolveBrainId(getCliOptions().brain)); } catch { return 'mounted'; }
}
