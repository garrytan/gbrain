import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A fractional spelling that Number() rounds to 1 must be refused like any other non-integer.
function invoke(flag: string, raw: string, home: string) {
  const result = Bun.spawnSync([process.execPath, '-e', `
    import { run as scan } from './src/cli/commands/trust.ts';
    import { run as drain } from './src/cli/commands/projections.ts';
    const stop = async () => { throw Error('reached-callback'); };
    const args = ${JSON.stringify([flag, raw, '--json'])};
    try {
      if (args[0] === '--batch-size') await scan({}, ['scan', ...args], { completeStartup: stop });
      else await drain(['drain', ...args], { connectEngine: stop });
    } catch (error) { console.log(error.message); }
    console.log('exit-verdict=' + (process.exitCode ?? 0));
  `], { env: { PATH: process.env.PATH ?? '', GBRAIN_HOME: home } });
  return result.stdout.toString() + result.stderr.toString();
}

for (const flag of ['--limit', '--concurrency', '--batch-size']) {
  test(`${flag} refuses a fraction that rounds to an integer`, () => {
    const home = mkdtempSync(join(tmpdir(), 'work-size-'));
    try {
      const fraction = invoke(flag, '1.0000000000000001', home);
      expect(fraction).toContain('invalid_params');
      expect(fraction).not.toContain('reached-callback');
      expect(invoke(flag, '1', home)).toContain('reached-callback');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
