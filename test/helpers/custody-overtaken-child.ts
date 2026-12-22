/**
 * Runs `gbrain custody backup --out <file>` as on a disk that can only replace. Right after this process has seen that no
 * file is at that path, a whole second backup to the same path runs in another process. Prints what both answered.
 */
import { mock } from 'bun:test';
import { spawnSync } from 'node:child_process';
import * as real from 'node:fs';
import { join } from 'node:path';

const fs = { ...real }, args = process.argv.slice(2), out = args.at(-1)!;
let armed = false, second: { exit: number; said: string } | null = null;
const then = <T>(path: unknown, seen: T): T => {
  if (armed && path === out && second === null) {
    armed = false;
    const done = spawnSync('bun', [join(import.meta.dir, 'custody-kill-child.ts'), 'named', '0', ...args], { encoding: 'utf8' });
    second = JSON.parse(done.stdout.trim().split('\n').at(-1)!);
  }
  return seen;
};
mock.module('node:fs', () => ({ ...fs, default: fs, existsSync: (path: string) => then(path, fs.existsSync(path)), lstatSync: (path: string, options?: object) => then(path, fs.lstatSync(path, options as never)) }));
const { runCustody } = await import('../../src/commands/custody.ts');
const { __setChangeStepForTest } = await import('../../src/core/custody/change.ts');
const { __setUnnamedForTest } = await import('../../src/core/custody/unnamed.ts');
__setUnnamedForTest(false);
__setChangeStepForTest(step => { if (step === `place ${out}`) armed = true; });
const said: string[] = [];
const exit = await runCustody(args, { person: false, target: null, openEngine: null, stdout: text => { said.push(text); }, stderr: text => { said.push(text); } });
console.log(JSON.stringify({ first: { exit, said: said.join('\n') }, second }));
