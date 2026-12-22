/**
 * Runs one `gbrain custody` command and kills this process outright at the step numbered in the first argument, or at the
 * step whose name contains it. When it survives it prints every step it passed. `named` as the first word turns off files
 * without a name, as on a disk that has none. CUSTODY_TEST_STORAGE names a folder to use as storage.
 */
import { runCustody } from '../../src/commands/custody.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../../src/core/custody/unnamed.ts';
import { folderStorage } from './custody-home.ts';

const words = process.argv.slice(2);
if (words[0] === 'named') { words.shift(); __setUnnamedForTest(false); }
const [at, ...args] = words;
const steps: string[] = [];
__setChangeStepForTest(step => { steps.push(step); if (/^\d+$/.test(at!) ? steps.length === Number(at) : step.includes(at!)) process.kill(process.pid, 'SIGKILL'); });
const said: string[] = [];
const exit = await runCustody(args, { person: args[0] === 'accept', ask: async () => 'yes', target: process.env.CUSTODY_TEST_STORAGE ? folderStorage(process.env.CUSTODY_TEST_STORAGE) : null, openEngine: null, stdout: text => { said.push(text); }, stderr: text => { said.push(text); } });
console.log(JSON.stringify({ seen: steps.length, exit, steps, said: said.join('\n') }));
