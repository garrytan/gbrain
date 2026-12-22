/**
 * Runs `gbrain custody backup --out <file>` as on a disk that can only replace. Right before this process puts its
 * file at that path, a whole second backup to the same path runs in another process. Prints what both answered.
 */
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { runCustody } from '../../src/commands/custody.ts';
import { __setChangeStepForTest } from '../../src/core/custody/change.ts';
import { __setUnnamedForTest } from '../../src/core/custody/unnamed.ts';

const args = process.argv.slice(2), out = args.at(-1)!;
let second: { exit: number; said: string } | null = null;
__setUnnamedForTest(false);
__setChangeStepForTest(step => {
  if (step !== `replace ${out}`) return;
  const done = spawnSync('bun', [join(import.meta.dir, 'custody-kill-child.ts'), 'named', '0', ...args], { encoding: 'utf8' });
  second = JSON.parse(done.stdout.trim().split('\n').at(-1)!);
});
const said: string[] = [];
const exit = await runCustody(args, { person: false, target: null, openEngine: null, stdout: text => { said.push(text); }, stderr: text => { said.push(text); } });
console.log(JSON.stringify({ first: { exit, said: said.join('\n') }, second }));
