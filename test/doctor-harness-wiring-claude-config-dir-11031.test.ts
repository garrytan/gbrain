/**
 * #11031: `harness_wiring` read only `$HOME/.claude.json`, so a gbrain server
 * registered in `$CLAUDE_CONFIG_DIR/.claude.json` was reported as missing.
 * Hermetic temp HOME, GBRAIN_HOME, CLAUDE_CONFIG_DIR; registration read only.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessWiringCheck } from '../src/commands/doctor/checks/harness-wiring.ts';
import { withEnv } from './helpers/with-env.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function box(configDirJson: unknown) {
  const root = mkdtempSync(join(tmpdir(), 'gb-hw-11031-'));
  roots.push(root);
  const home = join(root, 'home'), cdir = join(root, 'claude'), gbrainHome = join(root, 'gbrain-home');
  for (const d of [home, cdir, gbrainHome]) mkdirSync(d, { recursive: true });
  writeFileSync(join(home, '.claude.json'), JSON.stringify({ mcpServers: {} }));
  writeFileSync(join(cdir, '.claude.json'), JSON.stringify(configDirJson));
  const env = {
    HOME: home, GBRAIN_HOME: gbrainHome, CLAUDE_CONFIG_DIR: cdir, CODEX_HOME: join(root, 'codex'), XDG_CONFIG_HOME: join(root, 'xdg'),
    DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined,
    CODEX_SANDBOX: undefined, CODEX_CI: undefined, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: undefined, OPENCODE: undefined, OPENCODE_PID: undefined,
  };
  return () => withEnv(env, () => harnessWiringCheck({ smoke: false }));
}

describe('#11031 harness_wiring honors CLAUDE_CONFIG_DIR', () => {
  test('a gbrain server only in $CLAUDE_CONFIG_DIR/.claude.json counts as registered', async () => {
    const c = await box({ mcpServers: { gbrain: { command: '/opt/example/bin/gbrain', args: ['serve'] } } })();
    expect(c.message).not.toContain('has no gbrain MCP registration');
    expect(c.message).toContain('/opt/example/bin/gbrain serve');
  });

  test('negative control: no gbrain server in either file still warns', async () => {
    const c = await box({ mcpServers: {} })();
    expect(c.status).toBe('warn');
    expect(c.message).toContain('has no gbrain MCP registration');
  });
});
