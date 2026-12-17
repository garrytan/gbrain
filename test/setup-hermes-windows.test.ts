/**
 * `gbrain setup hermes` on native Windows.
 *
 * Protects: the Hermes home gbrain resolves matches Hermes's own platform default
 * (`hermes_constants._platform_default_hermes_home`: `%LOCALAPPDATA%\hermes` on Windows,
 * `~/.hermes` elsewhere, `$HERMES_HOME` first with `~`/`%VAR%` expansion,
 * `HERMES_DATA_DIR_SUFFIX` appended), and MCP entry sync accepts and keeps the entry
 * shapes Windows Hermes actually holds: the Git Bash form the Claude Code Windows hooks
 * use (bash as the command, the launcher's /c/... path as the first server argument),
 * and a bare `gbrain.exe` command (the Windows shim, .exe suffix stripped). Also
 * pins the per-turn hook lane's Windows contract: skipped with the rule riding
 * the SOUL.md block, on any host (the platform is a parameter).
 * Pure and platform-parameterized, so it runs on POSIX CI.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveHermesHome } from '../src/core/setup/hermes-home.ts';
import { syncHermesMcp } from '../src/commands/setup-hermes-mcp.ts';
import { syncHermesTurnHook } from '../src/core/setup/hermes-turn-hook.ts';

const segs = (p: string) => p.split(/[\\/]+/).filter(Boolean);
const roots: string[] = [];
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }); });
const tempHome = () => { const d = mkdtempSync(join(tmpdir(), 'gb-hermes-win-')); roots.push(d); return d; };

describe('Hermes home resolution mirrors hermes_constants', () => {
  test('win32 defaults to %LOCALAPPDATA%\\hermes', () => {
    const home = resolveHermesHome({ LOCALAPPDATA: 'C:\\Users\\alice-example\\AppData\\Local' }, 'win32');
    expect(segs(home)).toEqual(['C:', 'Users', 'alice-example', 'AppData', 'Local', 'hermes']);
  });

  test('win32 without LOCALAPPDATA falls back to ~/AppData/Local/hermes', () => {
    const s = segs(resolveHermesHome({}, 'win32'));
    expect(s.slice(-3)).toEqual(['AppData', 'Local', 'hermes']);
    expect(s.slice(0, -3)).toEqual(segs(homedir()));
  });

  test('the home fallback parameter bases ~ and the POSIX default', () => {
    expect(segs(resolveHermesHome({ HERMES_HOME: '~/x' }, 'linux', 'D:\\base'))).toEqual(['D:', 'base', 'x']);
    expect(segs(resolveHermesHome({}, 'linux', 'D:\\base'))).toEqual(['D:', 'base', '.hermes']);
  });

  test('HERMES_DATA_DIR_SUFFIX is appended on both platforms', () => {
    expect(segs(resolveHermesHome({ LOCALAPPDATA: 'D:\\Local', HERMES_DATA_DIR_SUFFIX: '-dev' }, 'win32')).at(-1)).toBe('hermes-dev');
    expect(segs(resolveHermesHome({ HERMES_DATA_DIR_SUFFIX: '-dev' }, 'linux')).at(-1)).toBe('.hermes-dev');
  });

  test('$HERMES_HOME wins, with ~ and %VAR% expanded, and blank falls through', () => {
    expect(resolveHermesHome({ HERMES_HOME: '%HERMES_ROOT%\\brain', HERMES_ROOT: 'D:\\hermes' }, 'win32')).toBe('D:\\hermes\\brain');
    expect(resolveHermesHome({ HERMES_HOME: '%HERMES_ROOT%/brain', HERMES_ROOT: 'D:/hermes' }, 'linux')).toBe('D:/hermes/brain');
    const tilde = resolveHermesHome({ HERMES_HOME: '~/hermes-x' }, 'linux');
    expect(segs(tilde).slice(-1)).toEqual(['hermes-x']);
    expect(segs(tilde).slice(0, -1)).toEqual(segs(homedir()));
    expect(resolveHermesHome({ HERMES_HOME: '   ' }, 'linux')).toBe(resolveHermesHome({}, 'linux'));
  });

  test('POSIX keeps ~/.hermes exactly', () => {
    const s = segs(resolveHermesHome({}, 'darwin'));
    expect(s.slice(-1)).toEqual(['.hermes']);
    expect(s.slice(0, -1)).toEqual(segs(homedir()));
  });
});

describe('the per-turn hook lane on Windows', () => {
  const access = { kind: 'mcp', server: 'gbrain' } as const;

  test('syncHermesTurnHook skips the lane on win32 and leaves config.yaml alone, on any host', () => {
    const dir = tempHome();
    const cfg = join(dir, 'config.yaml');
    writeFileSync(cfg, 'model:\n  default: alice-example-model\n');
    const out = syncHermesTurnHook({ hermesHome: dir, access, dryRun: false, platform: 'win32' });
    expect(out.action).toBe('print');
    expect(out.detail).toContain('skipped on Windows');
    expect(readFileSync(cfg, 'utf8')).toBe('model:\n  default: alice-example-model\n');
    expect(existsSync(join(dir, 'shell-hooks-allowlist.json'))).toBe(false);
  });
});

describe('Windows MCP entry shapes', () => {
  const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';
  const LAUNCHER = '/c/Users/alice-example/.gbrain/hook-launcher/gbrain-hook';
  const BIN = 'C:\\Users\\alice-example\\.bun\\bin\\gbrain.exe';
  const GBRAIN_HOME = 'C:\\Users\\alice-example';
  const SURVE = ['serve', '--surface', 'starter', '--advertise', 'verbs'];

  const writeConfig = (dir: string, entry: Record<string, unknown>) => {
    mkdirSync(dir, { recursive: true });
    const body = Object.entries(entry).map(([k, v]) => `    ${k}: ${JSON.stringify(v)}`).join('\n');
    writeFileSync(join(dir, 'config.yaml'), `mcp_servers:\n  gbrain:\n${body}\n`);
  };

  test('the Git Bash entry Windows Hermes holds is gbrain\'s, and a matching request keeps it', () => {
    const dir = tempHome();
    writeConfig(dir, { command: BASH, args: [LAUNCHER, BIN, ...SURVE], env: { GBRAIN_HOME }, enabled: true });
    const outcome = syncHermesMcp({
      hermesHome: dir, name: 'gbrain', command: BASH, gbrainBin: BIN,
      surface: 'starter', advertise: 'verbs', gbrainHome: GBRAIN_HOME,
      commandArgs: [LAUNCHER], dryRun: true,
    });
    expect(outcome.action).toBe('keep');
  });

  test('a bare gbrain.exe command (.exe suffix) is gbrain\'s, not the user\'s', () => {
    const dir = tempHome();
    writeConfig(dir, { command: 'gbrain.exe', args: [BIN, ...SURVE], env: { GBRAIN_HOME }, enabled: true });
    const outcome = syncHermesMcp({
      hermesHome: dir, name: 'gbrain', command: 'gbrain.exe', gbrainBin: BIN,
      surface: 'starter', advertise: 'verbs', gbrainHome: GBRAIN_HOME, dryRun: true,
    });
    expect(outcome.action).toBe('keep');
  });
});
