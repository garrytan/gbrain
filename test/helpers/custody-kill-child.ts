/** Runs one `gbrain custody` command and kills this process outright at the step numbered in the first argument. Prints the number of steps when it survives. */
import { runCustody } from '../../src/commands/custody.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';

const [at, ...args] = process.argv.slice(2);
let seen = 0;
__setChangeStepForTest(() => { if (++seen === Number(at)) process.kill(process.pid, 'SIGKILL'); });
const exit = await runCustody(args, { person: false, target: null, openEngine: null, stdout: () => {}, stderr: () => {} });
console.log(JSON.stringify({ seen, exit }));
