/**
 * Runs one `gbrain custody` command as the real one would run, and stops it while an output file is half written: by a
 * signal to itself, or with a write error. The first argument says how, and the second which output file, counted from 1,
 * or a part of the name of another step to stop at, with `$` after it for its end.
 * CUSTODY_TEST_REPLACE names a file that another program replaces right before the stop, by one with the same bytes.
 * CUSTODY_TEST_THEN does a second thing later: how, a space, and a part of the name of the step.
 * CUSTODY_TEST_STORAGE names a folder to use as storage, and CUSTODY_TEST_BESIDE the parent of a folder that gets another
 * program's file right before gbrain deletes it.
 * CUSTODY_TEST_AFTER sends a signal when the command has answered and the process is about to end.
 * `named` before them turns off files without a name, as on a disk that has none.
 */
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { runCustody } from '../../src/commands/custody.ts';
import { flushThenExit } from '../../src/core/cli-force-exit.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../../src/core/custody/unnamed.ts';
import { installCleanupSignalHandlers } from '../../src/core/serve-invocation.ts';
import { folderStorage } from './custody-home.ts';

const words = process.argv.slice(2);
if (words[0] === 'named') { words.shift(); __setUnnamedForTest(false); }
const [how, which, ...args] = words;
installCleanupSignalHandlers(['custody', ...args]);
const seen = new Map<string, number>();
const later = /^(\S+) (.+)$/.exec(process.env.CUSTODY_TEST_THEN ?? '');
const { CUSTODY_TEST_BESIDE: beside, CUSTODY_TEST_STORAGE: storage } = process.env;
let stopped = false;
__setChangeStepForTest(step => {
  if (beside && step.startsWith(`delete ${beside}/`) && existsSync(step.slice(7)) && statSync(step.slice(7)).isDirectory() && dirname(step.slice(7)) === beside) writeFileSync(join(step.slice(7), 'mine'), 'not from gbrain');
  if (stopped && later && step.includes(later[2]!)) end(later[1]!);
  if (Number.isNaN(Number(which))) { if (which!.endsWith('$') ? step.endsWith(which!.slice(0, -1)) : step.includes(which!)) stop(); return; }
  const path = /^write (.*(?:\.gbrain-custody-[0-9a-f]{16}\.tmp| unnamed))$/.exec(step)?.[1];
  if (!path || path.includes('.key ')) return;
  seen.set(path, (seen.get(path) ?? 0) + 1);
  if (seen.size !== Number(which) || seen.get(path) !== 2) return;
  stop();
});
function stop(): void {
  stopped = true;
  const other = process.env.CUSTODY_TEST_REPLACE;
  if (other && existsSync(other)) { writeFileSync(`${other}.new`, readFileSync(other), { mode: 0o600 }); renameSync(`${other}.new`, other); }
  end(how!);
}
function end(by: string): void {
  if (by.startsWith('SIG')) process.kill(process.pid, by as NodeJS.Signals);
  else throw Object.assign(new Error('stub'), { code: by });
}
const exit = await runCustody(args, { person: false, target: storage ? folderStorage(storage) : null, openEngine: null });
if (process.env.CUSTODY_TEST_AFTER) { process.kill(process.pid, process.env.CUSTODY_TEST_AFTER as NodeJS.Signals); await Bun.sleep(50); }
await flushThenExit(exit);
