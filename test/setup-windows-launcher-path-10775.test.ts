import { afterAll, describe, expect, test } from 'bun:test';
import { runCli } from './helpers/cli-spawn.ts';
import { CLEAN, createSetupFixture } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();
afterAll(cleanup);

describe('gbrain setup: Windows launcher paths', () => {
  test('a Windows absolute --gbrain-bin is not refused as unresolvable', async () => {
    const b = box();
    const r = await runCli(['setup', 'claude-code', '--dry-run', '--gbrain-bin', 'C:\\Users\\someone\\.bun\\bin\\gbrain.exe'],
      { env: { ...CLEAN, HOME: b.home, GBRAIN_HOME: b.gbrainHome } });
    expect(r.stderr).not.toContain('cannot resolve an absolute gbrain launcher');
    expect(r.exitCode).not.toBe(2);
  });
});
