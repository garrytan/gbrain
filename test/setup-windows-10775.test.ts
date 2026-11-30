/**
 * #10775: `gbrain setup claude-code` on native Windows.
 *
 * Protects: setup accepts a Windows launcher (C:\\..., UNC, or Git Bash /c/... healed to C:\\... so Bun can spawn it),
 * the stdio MCP entry it writes on Windows starts the #!/bin/sh launcher through Git Bash by its /c/... path, setup's
 * own hook commands name the launcher the way Git Bash's guard wants it, and doctor's launcher lane still sees that
 * entry as starting through the launcher. Every POSIX result is unchanged.
 * Pure and platform-parameterized, so it runs on POSIX CI.
 */
import { describe, expect, test } from 'bun:test';
import { absoluteGbrainBin } from '../src/core/gbrain-bin.ts';
import { gitBashPath, launcherStdioCommand } from '../src/core/setup/hook-launcher.ts';
import { serveEntryLauncher } from '../src/core/setup/launcher-lanes.ts';
import { desiredHookHashes, desiredMcpEntry, type ClaudeSetupPlan } from '../src/core/setup/claude-code.ts';
import { desiredCodexMcpEntry } from '../src/core/setup/codex.ts';
import { buildClaudeHookCommand, hookEntryHash } from '../src/core/bootstrap/hooks.ts';
import { CLAUDE_HOOK_DEFAULT_TIMEOUT_SECS } from '../src/core/bootstrap/host-specs.ts';

const BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

describe('#10775 launcher path', () => {
  test('win32 accepts drive and UNC paths, heals Git Bash /c/... to C:\\..., and refuses relative or root-relative ones', () => {
    expect(absoluteGbrainBin('C:\\Users\\alice-example\\.bun\\bin\\gbrain.exe', 'win32')).toBe('C:\\Users\\alice-example\\.bun\\bin\\gbrain.exe');
    expect(absoluteGbrainBin('/c/Users/alice-example/.bun/bin/gbrain.exe', 'win32')).toBe('C:\\Users\\alice-example\\.bun\\bin\\gbrain.exe');
    expect(absoluteGbrainBin('\\\\server\\share\\gbrain.exe', 'win32')).toBe('\\\\server\\share\\gbrain.exe');
    expect(absoluteGbrainBin('gbrain', 'win32')).toBeNull();
    expect(absoluteGbrainBin('\\bin\\gbrain.exe', 'win32')).toBeNull();
    expect(absoluteGbrainBin(null, 'win32')).toBeNull();
  });

  test('POSIX keeps the leading-slash rule exactly', () => {
    expect(absoluteGbrainBin('/usr/local/bin/gbrain', 'linux')).toBe('/usr/local/bin/gbrain');
    expect(absoluteGbrainBin('/c/Users/x/gbrain', 'darwin')).toBe('/c/Users/x/gbrain');
    expect(absoluteGbrainBin('C:\\Users\\x\\gbrain.exe', 'linux')).toBeNull();
    expect(absoluteGbrainBin('bin/gbrain', 'linux')).toBeNull();
  });
});

describe('#10775 stdio MCP command', () => {
  test('POSIX starts the launcher itself, with no extra arguments', () => {
    expect(launcherStdioCommand('/home/a/.gbrain/hook-launcher/gbrain-hook', 'linux', () => { throw new Error('no bash lookup on POSIX'); }))
      .toEqual({ command: '/home/a/.gbrain/hook-launcher/gbrain-hook', args: [] });
  });

  test('win32 starts Git Bash with the launcher in its /c/... form', () => {
    expect(launcherStdioCommand('C:\\Users\\alice-example\\.gbrain\\hook-launcher\\gbrain-hook', 'win32', () => BASH))
      .toEqual({ command: BASH, args: ['/c/Users/alice-example/.gbrain/hook-launcher/gbrain-hook'] });
  });

  test('win32 with no Git Bash refuses instead of writing an entry that cannot start', () => {
    expect(() => launcherStdioCommand('C:\\x\\hook-launcher\\gbrain-hook', 'win32', () => null)).toThrow(/Git Bash/);
  });

  test('the POSIX Claude Code entry is unchanged', () => {
    const plan = { name: 'gbrain', scope: 'user', launcher: '/usr/local/bin/gbrain', brainHome: '/home/a/.gbrain', sourceId: null, surface: 'starter', advertise: 'verbs', events: [] } as unknown as ClaudeSetupPlan;
    if (process.platform === 'win32') return;
    expect(desiredMcpEntry(plan)).toEqual({ type: 'stdio', command: '/home/a/.gbrain/hook-launcher/gbrain-hook', args: ['/usr/local/bin/gbrain', 'serve', '--surface', 'starter', '--advertise', 'verbs'], env: {} });
  });

  test('the POSIX Codex entry is unchanged', () => {
    if (process.platform === 'win32') return;
    const entry = desiredCodexMcpEntry({ launcher: '/usr/local/bin/gbrain', brainHome: '/home/a/.gbrain', surface: 'starter', advertise: 'verbs', sourceId: null } as Parameters<typeof desiredCodexMcpEntry>[0]);
    expect(entry.command).toBe('/home/a/.gbrain/hook-launcher/gbrain-hook');
    expect(entry.args).toEqual(['/usr/local/bin/gbrain', 'serve', '--surface', 'starter', '--advertise', 'verbs']);
  });
});

describe('#10775 Git Bash lookup', () => {
  const has = (...paths: string[]) => (p: string) => paths.includes(p);
  test('CLAUDE_CODE_GIT_BASH_PATH wins when it exists', () => {
    expect(gitBashPath({ env: { CLAUDE_CODE_GIT_BASH_PATH: 'D:\\Git\\bin\\bash.exe' }, which: () => 'C:\\Program Files\\Git\\cmd\\git.exe', exists: has('D:\\Git\\bin\\bash.exe', BASH) })).toBe('D:\\Git\\bin\\bash.exe');
  });
  test('the Git install whose git is on PATH (cmd, or mingw64\\bin)', () => {
    expect(gitBashPath({ env: {}, which: () => 'E:\\Tools\\Git\\cmd\\git.exe', exists: has('E:\\Tools\\Git\\bin\\bash.exe') })).toBe('E:\\Tools\\Git\\bin\\bash.exe');
    expect(gitBashPath({ env: {}, which: () => 'E:\\Tools\\Git\\mingw64\\bin\\git.exe', exists: has('E:\\Tools\\Git\\bin\\bash.exe') })).toBe('E:\\Tools\\Git\\bin\\bash.exe');
  });
  test('falls back to the default install, and is null when nothing exists', () => {
    expect(gitBashPath({ env: {}, which: () => null, exists: has(BASH) })).toBe(BASH);
    expect(gitBashPath({ env: { ProgramFiles: 'D:\\Apps' }, which: () => null, exists: has('D:\\Apps\\Git\\bin\\bash.exe') })).toBe('D:\\Apps\\Git\\bin\\bash.exe');
    expect(gitBashPath({ env: {}, which: () => null, exists: () => false })).toBeNull();
  });
});

describe('#10775 hook commands', () => {
  test("setup's Claude Code hooks name the launcher and binary as Git Bash paths, which the launcher's /*/gbrain-hook guard accepts", () => {
    const plan = { name: 'gbrain', scope: 'user', launcher: 'C:\\Users\\a\\.bun\\bin\\gbrain.exe', brainHome: 'C:\\Users\\a\\.gbrain', sourceId: null, surface: 'starter', advertise: 'verbs', events: ['UserPromptSubmit'] } as unknown as ClaudeSetupPlan;
    const command = buildClaudeHookCommand('/c/Users/a/.bun/bin/gbrain.exe', 'UserPromptSubmit', { GBRAIN_SEAT: '' }, '/c/Users/a/.gbrain/hook-launcher/gbrain-hook');
    expect(desiredHookHashes(plan).UserPromptSubmit).toBe(hookEntryHash({ type: 'command', command, timeout: CLAUDE_HOOK_DEFAULT_TIMEOUT_SECS.UserPromptSubmit })!);
  });

  test('POSIX hook commands are unchanged', () => {
    const plan = { name: 'gbrain', scope: 'user', launcher: '/usr/local/bin/gbrain', brainHome: '/home/a/.gbrain', sourceId: null, surface: 'starter', advertise: 'verbs', events: ['UserPromptSubmit'] } as unknown as ClaudeSetupPlan;
    const command = buildClaudeHookCommand('/usr/local/bin/gbrain', 'UserPromptSubmit', { GBRAIN_SEAT: '' }, '/home/a/.gbrain/hook-launcher/gbrain-hook');
    expect(desiredHookHashes(plan).UserPromptSubmit).toBe(hookEntryHash({ type: 'command', command, timeout: CLAUDE_HOOK_DEFAULT_TIMEOUT_SECS.UserPromptSubmit })!);
  });
});

describe('#10775 whole Windows entry', () => {
  const winPlan = { name: 'gbrain', scope: 'user', launcher: 'C:\\Users\\a\\.bun\\bin\\gbrain.exe', brainHome: 'C:\\Users\\a\\.gbrain', sourceId: null, surface: 'starter', advertise: 'verbs', events: [] } as unknown as ClaudeSetupPlan;
  test('the Claude Code entry runs Git Bash with the launcher first, and doctor reads the launcher back', () => {
    const entry = desiredMcpEntry(winPlan, 'win32', () => BASH);
    expect(entry).toEqual({ type: 'stdio', command: BASH, args: ['/c/Users/a/.gbrain/hook-launcher/gbrain-hook', 'C:\\Users\\a\\.bun\\bin\\gbrain.exe', 'serve', '--surface', 'starter', '--advertise', 'verbs'], env: {} });
    expect(serveEntryLauncher(entry, 'win32')).toEqual({ launcher: 'C:\\Users\\a\\.gbrain\\hook-launcher\\gbrain-hook' });
  });
  test('the Codex entry does the same', () => {
    const entry = desiredCodexMcpEntry(winPlan as unknown as Parameters<typeof desiredCodexMcpEntry>[0], 'win32', () => BASH);
    expect(entry.command).toBe(BASH);
    expect(entry.args).toEqual(['/c/Users/a/.gbrain/hook-launcher/gbrain-hook', 'C:\\Users\\a\\.bun\\bin\\gbrain.exe', 'serve', '--surface', 'starter', '--advertise', 'verbs']);
  });
});

describe("#10775 doctor's launcher lane", () => {
  test('a win32 entry that runs the launcher through Git Bash starts through the launcher', () => {
    expect(serveEntryLauncher({ type: 'stdio', command: BASH, args: ['/c/Users/a/.gbrain/hook-launcher/gbrain-hook', 'C:\\Users\\a\\.bun\\bin\\gbrain.exe', 'serve'] }, 'win32'))
      .toEqual({ launcher: 'C:\\Users\\a\\.gbrain\\hook-launcher\\gbrain-hook' });
  });
  test('POSIX reads only the command, as before', () => {
    expect(serveEntryLauncher({ command: '/home/a/.gbrain/hook-launcher/gbrain-hook', args: ['/usr/local/bin/gbrain', 'serve'] }, 'linux')).toEqual({ launcher: '/home/a/.gbrain/hook-launcher/gbrain-hook' });
    expect(serveEntryLauncher({ command: '/bin/sh', args: ['/home/a/.gbrain/hook-launcher/gbrain-hook', '/usr/local/bin/gbrain', 'serve'] }, 'linux')).toEqual({ launcher: null });
  });
});
