import { test } from 'bun:test';
import { mkdtempSync } from 'fs'; import { tmpdir } from 'os'; import { join } from 'path';
import { runCli } from '/code/garrytan/gbrain/test/helpers/cli-spawn.ts';
test('probe', async () => {
  const h = mkdtempSync(join(tmpdir(), 'probe-'));
  for (const a of [['doctor','--json'],['value','--json'],['setup','codex','--json']]) {
    const r = await runCli(a, { home: h, cwd: h, timeoutMs: 120_000 });
    console.log(a.join(' '), 'exit', r.exitCode, r.stdout.slice(0,300), '|ERR|', r.stderr.slice(-300));
  }
}, 300000);
