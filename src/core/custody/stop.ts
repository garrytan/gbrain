/**
 * Ordinary stops: Ctrl-C, a request to end, and a closed terminal. Outside a held part the command ends at once, as it
 * always did. In a held part it goes on until that part is complete or undone, so nothing is left half done. A second
 * stop ends it at once too, except while readable files are being written: those are always deleted first.
 */
import { showTyping } from '../interaction.ts';
import { registerSignalOwner } from '../process-cleanup.ts';

const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
type Stop = keyof typeof CODES;
const held = { change: 0, files: 0 };
let asked: Stop | null = null;

export class StoppedError extends Error { constructor() { super('Stopped before the file was in place.'); } }

/** Listens until the returned function is called, which gives the exit code of a stop that came meanwhile, or null. */
export function watchStops(): () => number | null {
  asked = null;
  const onStop = (signal: NodeJS.Signals): void => {
    if (!(signal in CODES)) return;
    if (held.files > 0 || held.change > 0 && !asked) { asked ??= signal as Stop; return; }
    showTyping();
    release();
    process.kill(process.pid, signal);
  };
  const onInterrupt = (): void => onStop('SIGINT');
  const unregister = registerSignalOwner('gbrain custody', onStop, ['SIGTERM', 'SIGHUP']);
  process.on('SIGINT', onInterrupt);
  const release = (): number | null => { process.off('SIGINT', onInterrupt); unregister(); return asked && CODES[asked]; };
  return release;
}

export async function holdStops<T>(part: keyof typeof held, work: () => Promise<T>): Promise<T> {
  held[part]++;
  try { return await work(); } finally { held[part]--; }
}

export const stopAsked = (): boolean => asked !== null;
/** Lets a stop that arrived during synchronous work be seen. */
export const noticeStops = (): Promise<void> => new Promise(resume => { setImmediate(resume); });
export async function throwIfStopped(): Promise<void> {
  await noticeStops();
  if (asked) throw new StoppedError();
}
