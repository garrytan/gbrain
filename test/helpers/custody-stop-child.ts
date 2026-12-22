/**
 * Runs one `gbrain custody` command as the real one would run, and stops it while an output file is half written: by a
 * signal to itself, or with a write error. The first argument says how, and the second which output file, counted from 1,
 * or a part of the name of another step to stop at, with `$` after it for its end.
 * CUSTODY_TEST_REPLACE names a file that another program replaces right before the stop, by one with the same bytes.
 * `named` before them turns off files without a name, as on a disk that has none.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { runCustody } from '../../src/commands/custody.ts';
import { flushThenExit } from '../../src/core/cli-force-exit.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../../src/core/custody/unnamed.ts';
import { installCleanupSignalHandlers } from '../../src/core/serve-invocation.ts';

const words = process.argv.slice(2);
if (words[0] === 'named') { words.shift(); __setUnnamedForTest(false); }
const [how, which, ...args] = words;
installCleanupSignalHandlers(['custody', ...args]);
const seen = new Map<string, number>();
__setChangeStepForTest(step => {
  if (Number.isNaN(Number(which))) { if (which!.endsWith('$') ? step.endsWith(which!.slice(0, -1)) : step.includes(which!)) stop(); return; }
  const path = /^write (.*(?:\.gbrain-custody-[0-9a-f]{16}\.tmp| unnamed))$/.exec(step)?.[1];
  if (!path || path.includes('.key ')) return;
  seen.set(path, (seen.get(path) ?? 0) + 1);
  if (seen.size !== Number(which) || seen.get(path) !== 2) return;
  stop();
});
function stop(): void {
  const other = process.env.CUSTODY_TEST_REPLACE;
  if (other && existsSync(other)) { writeFileSync(`${other}.new`, readFileSync(other), { mode: 0o600 }); renameSync(`${other}.new`, other); }
  if (how!.startsWith('SIG')) process.kill(process.pid, how as NodeJS.Signals);
  else throw Object.assign(new Error('stub'), { code: how });
}
const exit = await runCustody(args, { person: false, target: null, openEngine: null });
await flushThenExit(exit);
