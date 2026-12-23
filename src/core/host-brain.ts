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
import { databaseUrlReplacesHostBrain, separateCorpusDir } from './host-database-url.ts';

const OPENED_BRAIN = Symbol.for('gbrain.engine.openedBrain');
const SEPARATE_DIR = Symbol.for('gbrain.engine.separateCorpusDir');

/** `replaced`: no other brain was selected, but a database URL in the environment took the host's place. */
export type OpenedBrain = 'host' | 'mounted' | 'replaced';

function openedBrain(brainId: string): OpenedBrain {
  return brainId !== HOST_BRAIN_ID ? 'mounted' : databaseUrlReplacesHostBrain() ? 'replaced' : 'host';
}

/** Records which brain `engine` was opened for. Every path that opens a selected brain calls it before the engine is used. */
export function markEngineBrain(engine: object, brainId: string): void {
  const brain = openedBrain(brainId);
  Object.defineProperty(engineKey(engine), OPENED_BRAIN, { value: brain, writable: true, configurable: true });
  Object.defineProperty(engineKey(engine), SEPARATE_DIR, { value: brain === 'replaced' ? separateCorpusDir() : null, writable: true, configurable: true });
}

/** An engine nobody marked is judged by the current selection. */
export function brainOfEngine(engine: object): OpenedBrain {
  const marked = (engineKey(engine) as { [OPENED_BRAIN]?: OpenedBrain })[OPENED_BRAIN];
  if (marked) return marked;
  // silent-read-ok: when it isn't clear which brain this is, none of the host's folders is read
  try { return openedBrain(resolveBrainId(getCliOptions().brain)); } catch { return 'mounted'; }
}

/** The folder of OpenClaw sessions kept for the database this engine was opened for, when that took the host's place. */
export function separateDirOfEngine(engine: object): string | null {
  const marked = (engineKey(engine) as { [SEPARATE_DIR]?: string | null })[SEPARATE_DIR];
  if (marked !== undefined) return marked;
  return brainOfEngine(engine) === 'replaced' ? separateCorpusDir() : null;
}
