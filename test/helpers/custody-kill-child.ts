/**
 * Runs one `gbrain custody` command and kills this process outright at the step numbered in the first argument, or at the
 * step whose name contains it. When it survives it prints every step it passed. `named` as the first word turns off files
 * without a name, as on a disk that has none, and `bare` also second names. CUSTODY_TEST_STORAGE names a folder to use as storage.
 * CUSTODY_TEST_THEIRS names a step at which another program puts its own file at the path in that step, and
 * CUSTODY_TEST_FAIL one at which the disk fails.
 */
import { renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { runCustody } from '../../src/commands/custody.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';
import { __trustFoldersAboveForTest } from '../../src/core/custody/native.ts';
import { __setUnnamedForTest } from '../../src/core/custody/unnamed.ts';
import { folderStorage } from './custody-home.ts';

const words = process.argv.slice(2);
if (words[0] === 'named' || words[0] === 'bare') __setUnnamedForTest(false, words.shift() === 'named');
const { CUSTODY_TEST_THEIRS: theirs, CUSTODY_TEST_FAIL: fail } = process.env;
const [at, ...args] = words;
const steps: string[] = [];
// The home of a test is in the system's temporary folder, which everybody may write to.
__trustFoldersAboveForTest(dirname(process.env.HOME!));
__setChangeStepForTest(step => {
  steps.push(step);
  if (step === fail) throw Object.assign(new Error('stub'), { code: 'EIO' });
  if (step === theirs) { const path = step.slice(step.indexOf(' ') + 1); writeFileSync(`${path}.theirs`, 'another program wrote this', { mode: 0o600 }); renameSync(`${path}.theirs`, path); }
  if (/^\d+$/.test(at!) ? steps.length === Number(at) : step.includes(at!)) process.kill(process.pid, 'SIGKILL');
});
const said: string[] = [];
const exit = await runCustody(args, { person: args[0] === 'accept', ask: async () => 'yes', target: process.env.CUSTODY_TEST_STORAGE ? folderStorage(process.env.CUSTODY_TEST_STORAGE) : null, openEngine: null, stdout: text => { said.push(text); }, stderr: text => { said.push(text); } });
console.log(JSON.stringify({ seen: steps.length, exit, steps, said: said.join('\n') }));
