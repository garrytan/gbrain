/**
 * #11031: `harness_wiring` must read `$CLAUDE_CONFIG_DIR/.claude.json` when
 * CLAUDE_CONFIG_DIR is set, both for active registration lookup and for
 * bootstrap unreadable-config detection.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { harnessWiringCheck } from '../src/commands/doctor/checks/harness-wiring.ts';
import { withEnv } from './helpers/with-env.ts';

const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });

function makeBox(opts: { homeJson?: unknown; configDirJson?: unknown; bootstrapUserMcp?: boolean }) {
  const root = mkdtempSync(join(tmpdir(), 'gb-hw-11031-'));
  roots.push(root);
  const home = join(root, 'home');
  const cdir = join(root, 'claude');
  const gbrainHome = join(root, 'gbrain-home');
  const ws = join(root, 'workspace');
  for (const d of [home, cdir, gbrainHome, ws]) mkdirSync(d, { recursive: true });
  if (opts.homeJson !== undefined) {
    writeFileSync(join(home, '.claude.json'), JSON.stringify(opts.homeJson));
  }
  if (opts.configDirJson !== undefined) {
    writeFileSync(join(cdir, '.claude.json'), JSON.stringify(opts.configDirJson));
  }
  if (opts.bootstrapUserMcp) {
    mkdirSync(join(gbrainHome, '.gbrain', 'bootstrap'), { recursive: true });
    writeFileSync(join(gbrainHome, '.gbrain', 'bootstrap', 'receipt.json'), JSON.stringify({
      receipt_version: 1,
      workspace_dir: ws,
      source_id: 'source-a',
      agent_name: 'agent',
      created_at: new Date().toISOString(),
      created_by: 'test',
      brain_created_by_bootstrap: false,
      created_paths: [],
      registrations: [{ host: 'claude-code', scope: 'user', detail: 'mcp' }],
    }));
  }
  const env = {
    HOME: home,
    GBRAIN_HOME: gbrainHome,
    CLAUDE_CONFIG_DIR: cdir,
    CODEX_HOME: join(root, 'codex'),
    XDG_CONFIG_HOME: join(root, 'xdg'),
    DATABASE_URL: undefined,
    GBRAIN_DATABASE_URL: undefined,
    CODEX_SANDBOX: undefined,
    CODEX_CI: undefined,
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: undefined,
    OPENCODE: undefined,
    OPENCODE_PID: undefined,
  };
  return { cdir, run: () => withEnv(env, () => harnessWiringCheck({ smoke: false })) };
}

describe('#11031 harness_wiring honors CLAUDE_CONFIG_DIR', () => {
  test('gbrain server only in $CLAUDE_CONFIG_DIR/.claude.json counts as registered', async () => {
    const b = makeBox({
      homeJson: { mcpServers: {} },
      configDirJson: { mcpServers: { gbrain: { command: '/opt/example/bin/gbrain', args: ['serve'] } } },
    });
    const c = await b.run();
    expect(c.message).not.toContain('has no gbrain MCP registration');
    expect(c.message).toContain('/opt/example/bin/gbrain serve');
  });

  test('when $CLAUDE_CONFIG_DIR/.claude.json exists without gbrain, ~/.claude.json is not used as a false registration', async () => {
    const b = makeBox({
      homeJson: { mcpServers: { gbrain: { command: '/opt/example/bin/gbrain', args: ['serve'] } } },
      configDirJson: { mcpServers: {} },
    });
    const c = await b.run();
    expect(c.status).toBe('warn');
    expect(c.message).toContain('has no gbrain MCP registration');
  });

  test('readable $CLAUDE_CONFIG_DIR/.claude.json missing gbrain warns even with bootstrap receipt', async () => {
    const b = makeBox({
      configDirJson: { mcpServers: { other: { command: '/opt/example/bin/other', args: [] } } },
      bootstrapUserMcp: true,
    });
    const c = await b.run();
    expect(c.status).toBe('warn');
    expect(c.message).toContain('has no gbrain MCP registration');
  });

  test('unreadable user config reports $CLAUDE_CONFIG_DIR/.claude.json in recorded registration details', async () => {
    const b = makeBox({ bootstrapUserMcp: true });
    const c = await b.run();
    expect(c.status).toBe('ok');
    expect(c.details).toMatchObject({ reason: 'registration_recorded' });
    const registrations = (c.details as { registrations?: Array<{ config: string }> }).registrations ?? [];
    expect(registrations[0]?.config).toBe(join(b.cdir, '.claude.json'));
  });

  test('when CLAUDE_CONFIG_DIR is set and has no .claude.json yet, ~/.claude.json does not leak into the profile', async () => {
    const b = makeBox({
      homeJson: { mcpServers: { gbrain: { command: '/opt/example/bin/gbrain', args: ['serve'] } } },
    });
    const c = await b.run();
    expect(c.status).toBe('warn');
    expect(c.message).toContain('has no gbrain MCP registration');
  });

  test('when CLAUDE_CONFIG_DIR points to an uncreated directory, ~/.claude.json still does not leak into the profile', async () => {
    const b = makeBox({
      homeJson: { mcpServers: { gbrain: { command: '/opt/example/bin/gbrain', args: ['serve'] } } },
    });
    rmSync(b.cdir, { recursive: true, force: true });
    const c = await b.run();
    expect(c.status).toBe('warn');
    expect(c.message).toContain('has no gbrain MCP registration');
  });
});
