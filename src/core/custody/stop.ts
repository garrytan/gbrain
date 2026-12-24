/**
 * Ordinary stops: Ctrl-C, a request to end, and a closed terminal. Outside a held part the command ends at once, as it
 * always did. In a held part it goes on until that part is complete or undone, so nothing is left half done. A second
 * stop ends it at once too, except while readable files are being written: those are always deleted first, until all of
 * them are in place and that is saved. While an editor is open, Ctrl-C belongs to the editor, and any other stop ends the edit.
 */
import { showTyping } from '../interaction.ts';
import { registerSignalOwner } from '../process-cleanup.ts';

const CODES = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 } as const;
type Stop = keyof typeof CODES;
const held = { change: 0, files: 0 };
let asked: Stop | null = null;
let finished = false;
/** A stop came while nothing was held, so the process is about to end. */
let ending = false;
let unwatch: (() => void) | null = null;
let endEdit: (() => void) | null = null;

export class StoppedError extends Error { constructor(readonly outcome = 'The file was not written', /** Nothing of the part that was about to begin was done. */ readonly early = false) { super(early ? 'Stopped.' : `Stopped. ${outcome}.`); } }

/** Listens until the returned function is called, which gives the exit code of a stop that came meanwhile, or null. */
export function watchStops(): () => number | null {
  unwatch?.();
  asked = null;
  finished = false;
  ending = false;
  const onStop = (signal: NodeJS.Signals): void => {
    if (!(signal in CODES) || finished) return;
    if (endEdit) { if (signal !== 'SIGINT') { asked ??= signal as Stop; endEdit(); } return; }
    if (held.files > 0 || held.change > 0 && !asked) { asked ??= signal as Stop; return; }
    asked ??= signal as Stop;
    ending = true;
    showTyping();
    unwatch?.();
    process.kill(process.pid, signal);
  };
  const onInterrupt = (): void => onStop('SIGINT');
  const unregister = registerSignalOwner('gbrain custody', onStop, ['SIGTERM', 'SIGHUP']);
  process.on('SIGINT', onInterrupt);
  unwatch = () => { unwatch = null; process.off('SIGINT', onInterrupt); unregister(); };
  // Once everything is saved, a stop is ignored until the process is gone. Its exit code would say that the command failed.
  return () => { if (!finished) unwatch?.(); return asked && CODES[asked]; };
}

/** The signal that ends the process can arrive a little later. Nothing new may begin until then, because nobody would clean it up. */
export async function holdStops<T>(part: keyof typeof held, work: () => Promise<T>): Promise<T> {
  if (ending) throw new StoppedError(undefined, true);
  held[part]++;
  try { return await work(); } finally { held[part]--; }
}

/** Runs an editor. `end` is called for a stop, and has to close it. */
export async function whileEditing<T>(end: () => void, work: () => Promise<T>): Promise<T> {
  if (ending) throw new StoppedError(undefined, true);
  endEdit = end;
  try { return await work(); } finally { endEdit = null; }
}

/** What the owner asked for is done and saved. From here on a stop changes nothing: the command only says what it did. */
export const ignoreStops = (): void => { finished = true; };
export const stopAsked = (): boolean => asked !== null;
/** Lets a stop that arrived during synchronous work be seen. */
export const noticeStops = (): Promise<void> => new Promise(resume => { setImmediate(resume); });
export async function throwIfStopped(): Promise<void> {
  await noticeStops();
  if (asked) throw new StoppedError();
}
