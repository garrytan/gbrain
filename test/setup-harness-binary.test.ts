/**
 * Truthful reporting in `gbrain setup claude-code` and `gbrain setup codex`
 * when the target harness CLI binary (`claude` / `codex`) is absent vs present
 * (Prompt 1 A6 / GST-4899).
 *
 * Hermetic PATH: every CLI test builds a clean bin directory holding only a
 * symlink to `bun` plus `/usr/bin:/bin`, so host-installed `claude` or `codex`
 * binaries (e.g. in /opt/homebrew/bin or /usr/local/bin) never leak into
 * missing-binary assertions.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  detectHarnessBinary,
  harnessFinishLines,
  harnessUnchangedLine,
  rewriteMissingHarnessNotices,
} from '../src/commands/setup-harness-binary.ts';
import { brainShapeDecision, withBrainShape } from '../src/commands/setup-brain-layout.ts';
import { withHistoryDecision, type HistoryOutcome } from '../src/commands/setup-history.ts';
import { buildInitFirstRunNotices, setupFirstRunNotices } from '../src/commands/init-first-run.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { type Box, claudeJson, codexToml, createSetupFixture, settings, setup } from './helpers/setup-fixture.ts';

const { box, cleanup } = createSetupFixture();
const unitRoots: string[] = [];
afterAll(() => {
  cleanup();
  for (const r of unitRoots.splice(0)) rmSync(r, { recursive: true, force: true });
});

function unitHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-harness-bin-'));
  unitRoots.push(dir);
  return dir;
}

function cleanPathFor(b: Box): string {
  const dir = join(b.root, 'clean-bin');
  mkdirSync(dir, { recursive: true });
  const bunLink = join(dir, 'bun');
  if (!existsSync(bunLink)) symlinkSync(process.execPath, bunLink);
  return `${dir}:/usr/bin:/bin`;
}

function cleanEnvFor(b: Box, extra: Record<string, string> = {}): Record<string, string> {
  return {
    PATH: cleanPathFor(b),
    CLAUDECODE: '',
    CLAUDE_CODE_ENTRYPOINT: '',
    CODEX_SANDBOX: '',
    CODEX_CI: '',
    ...extra,
  };
}

function installFakeBinary(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const binPath = join(dir, name);
  writeFileSync(binPath, '#!/bin/sh\nexit 0\n');
  chmodSync(binPath, 0o755);
  return binPath;
}

describe('detectHarnessBinary (unit)', () => {
  test('returns not_found when PATH is empty and HOME has no binary (even if ~/.claude config dir exists)', () => {
    const home = unitHome();
    mkdirSync(join(home, '.claude'), { recursive: true });
    writeFileSync(join(home, '.claude.json'), '{}');
    writeFileSync(join(home, '.claude', 'settings.json'), '{}');

    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: {}, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: false,
      path: null,
      source: 'not_found',
    });
    expect(detectHarnessBinary('codex', { pathEnv: '', home, env: { CODEX_HOME: join(home, '.codex') }, platform: 'linux' })).toEqual({
      binary: 'codex',
      found: false,
      path: null,
      source: 'not_found',
    });
  });

  test('detects running harness via process markers even when binary is off PATH', () => {
    const home = unitHome();
    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: { CLAUDECODE: '1' }, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: true,
      path: null,
      source: 'running_harness',
    });
    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: { CLAUDE_CODE_ENTRYPOINT: 'cli' }, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: true,
      path: null,
      source: 'running_harness',
    });
    expect(detectHarnessBinary('codex', { pathEnv: '', home, env: { CODEX_SANDBOX: '1' }, platform: 'linux' })).toEqual({
      binary: 'codex',
      found: true,
      path: null,
      source: 'running_harness',
    });
    expect(detectHarnessBinary('codex', { pathEnv: '', home, env: { CODEX_CI: '1' }, platform: 'linux' })).toEqual({
      binary: 'codex',
      found: true,
      path: null,
      source: 'running_harness',
    });
    // Cross-harness marker never counts for the other harness
    expect(detectHarnessBinary('codex', { pathEnv: '', home, env: { CLAUDECODE: '1' }, platform: 'linux' }).found).toBe(false);
    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: { CODEX_SANDBOX: '1' }, platform: 'linux' }).found).toBe(false);
  });

  test('detects claude and codex on PATH first', () => {
    const home = unitHome();
    const binDir = join(home, 'custom-bin');
    const claude = installFakeBinary(binDir, 'claude');
    const codex = installFakeBinary(binDir, 'codex');

    expect(detectHarnessBinary('claude-code', { pathEnv: binDir, home, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: true,
      path: claude,
      source: 'path',
    });
    expect(detectHarnessBinary('codex', { pathEnv: binDir, home, platform: 'linux' })).toEqual({
      binary: 'codex',
      found: true,
      path: codex,
      source: 'path',
    });
  });

  test('detects standard user install locations when absent from PATH', () => {
    for (const rel of [
      ['.local', 'bin', 'claude'],
      ['.claude', 'local', 'claude'],
      ['.claude', 'local', 'node_modules', '.bin', 'claude'],
      ['.bun', 'bin', 'claude'],
      ['.npm-global', 'bin', 'claude'],
    ]) {
      const home = unitHome();
      const target = installFakeBinary(join(home, ...rel.slice(0, -1)), rel.at(-1)!);
      expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: {}, platform: 'linux' })).toEqual({
        binary: 'claude',
        found: true,
        path: target,
        source: 'known_location',
      });
    }

    for (const rel of [
      ['.local', 'bin', 'codex'],
      ['.bun', 'bin', 'codex'],
      ['.npm-global', 'bin', 'codex'],
    ]) {
      const home = unitHome();
      const target = installFakeBinary(join(home, ...rel.slice(0, -1)), rel.at(-1)!);
      expect(detectHarnessBinary('codex', { pathEnv: '', home, env: {}, platform: 'linux' })).toEqual({
        binary: 'codex',
        found: true,
        path: target,
        source: 'known_location',
      });
    }
  });

  test('ignores non-executable files, directories, and broken symlinks in known locations', () => {
    const home = unitHome();
    const localBin = join(home, '.local', 'bin');
    mkdirSync(localBin, { recursive: true });
    // Non-executable file at ~/.local/bin/claude
    writeFileSync(join(localBin, 'claude'), 'not executable');
    chmodSync(join(localBin, 'claude'), 0o644);
    // Directory at ~/.claude/local/claude
    mkdirSync(join(home, '.claude', 'local', 'claude'), { recursive: true });
    // Broken symlink at ~/.bun/bin/claude
    mkdirSync(join(home, '.bun', 'bin'), { recursive: true });
    symlinkSync(join(home, 'does-not-exist'), join(home, '.bun', 'bin', 'claude'));

    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, env: {}, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: false,
      path: null,
      source: 'not_found',
    });
  });

  test('detects Windows .exe/.cmd locations when platform is win32', () => {
    const home = unitHome();
    const exeDir = join(home, '.local', 'bin');
    mkdirSync(exeDir, { recursive: true });
    const claudeExe = join(exeDir, 'claude.exe');
    writeFileSync(claudeExe, 'stub');
    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, platform: 'win32', which: () => null })).toEqual({
      binary: 'claude',
      found: true,
      path: claudeExe,
      source: 'known_location',
    });
  });

  test('harnessFinishLines, harnessUnchangedLine, and rewriteMissingHarnessNotices format missing vs present truthfully', () => {
    const missing = { binary: 'claude' as const, found: false, path: null, source: 'not_found' as const };
    const present = { binary: 'claude' as const, found: true, path: '/usr/local/bin/claude', source: 'path' as const };

    expect(harnessUnchangedLine('claude-code', present)).toBe('Nothing changed: this install is already wired.');
    expect(harnessUnchangedLine('claude-code', missing)).not.toContain('already wired');
    expect(harnessUnchangedLine('claude-code', missing)).toContain('no `claude` binary was found');

    expect(harnessFinishLines('claude-code', missing, { state: false, remove: false, dryRun: true })).toEqual([
      'Harness: Claude Code (`claude`) was not found on PATH or in standard user install locations; previewing config writes only.',
    ]);
    expect(harnessFinishLines('claude-code', missing, { state: false, remove: false, dryRun: false })).toEqual([
      'Harness: Claude Code (`claude`) was not found on PATH or in standard user install locations; Claude Code wiring did not complete.',
    ]);
    const missingWired = harnessFinishLines('claude-code', missing, { state: true, remove: false, dryRun: false, name: 'work' });
    expect(missingWired.join('\n')).not.toContain('not installed yet');
    expect(missingWired.join('\n')).toContain('add `claude` to PATH if it is already installed elsewhere');
    expect(missingWired.join('\n')).toContain('/mcp lists work.');
    const codexMissing = { binary: 'codex' as const, found: false, path: null, source: 'not_found' as const };
    const codexWired = harnessFinishLines('codex', codexMissing, { state: true, remove: false, dryRun: false, name: 'work' });
    expect(codexWired.join('\n')).toContain('add `codex` to PATH if it is already installed elsewhere');
    expect(codexWired.join('\n')).toContain('/mcp lists work.');
    expect(harnessFinishLines('claude-code', missing, { state: true, remove: true, dryRun: false })).toEqual([]);
    expect(harnessFinishLines('claude-code', present, { state: true, remove: false, dryRun: false })).toEqual([
      'Next: open a new Claude Code session (config is read at session start) and check that /mcp lists gbrain.',
    ]);

    const shapeFallback = withBrainShape([], brainShapeDecision('claude-code'));
    const [rewrittenShape] = rewriteMissingHarnessNotices(shapeFallback, 'claude-code', missing, { dryRun: false, wired: true });
    expect(rewrittenShape!.why).not.toContain('Setup is complete and memory works now.');
    expect(rewrittenShape!.user_message).not.toContain('gbrain is set up, so memory works now.');
    expect(rewrittenShape!.user_message).toContain('no `claude` binary was found');
    expect(rewrittenShape!.user_message).toContain('Want a personal or company brain?');
    expect(rewriteMissingHarnessNotices(shapeFallback, 'claude-code', present)).toEqual(shapeFallback);

    const [dryShape] = rewriteMissingHarnessNotices(shapeFallback, 'claude-code', missing, { dryRun: true, wired: false });
    expect(dryShape!.why).not.toContain('config files were written');
    expect(dryShape!.user_message).not.toContain('config files were written');
    expect(dryShape!.user_message).toContain('Dry run only: no files were written');

    const fakeHistory: HistoryOutcome = {
      version: 1,
      status: 'offered',
      stages: [],
      sessions_found: 1,
      sessions_imported: 0,
      no_history: false,
      decision: {
        id: 'hist-1',
        stage: 'latest',
        sessions: 1,
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        accept_argv: ['gbrain', 'setup', 'claude-code', '--history-decision', 'hist-1'],
        decline_argv: ['gbrain', 'setup', 'claude-code', '--history', 'decline'],
      },
      card: null,
      exit: 0,
      lines: [],
    };
    const historyFallback = withHistoryDecision([], fakeHistory);
    const [rewrittenHistory] = rewriteMissingHarnessNotices(historyFallback, 'claude-code', missing, { dryRun: false, wired: true });
    expect(rewrittenHistory!.why).not.toContain('Setup is complete and memory works now.');
    expect(rewrittenHistory!.user_message).not.toContain('gbrain is set up, so memory works now.');
    expect(rewrittenHistory!.user_message).toContain('no `claude` binary was found');

    const initNotices = buildInitFirstRunNotices({ searchMode: { mode: 'conservative', reason: 'keyless' } });
    const setupNotices = setupFirstRunNotices(initNotices, 'Claude Code', { harnessInstalled: false, harnessBinary: 'claude' });
    const [unwiredNotice] = rewriteMissingHarnessNotices(setupNotices, 'claude-code', missing, { dryRun: false, wired: false });
    expect(unwiredNotice!.why).not.toContain('config files were written');
    expect(unwiredNotice!.user_message).not.toContain('config files were written');
    expect(unwiredNotice!.user_message).toContain('wiring did not complete');
  });
});

describe('gbrain setup: harness binary detection (CLI)', () => {
  test('setup claude-code without claude binary writes config, never claims Claude Code is wired now, and reports next install step', async () => {
    const b = box();
    const env = cleanEnvFor(b);

    const dry = await setup(b, ['claude-code', '--dry-run'], env);
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(dry.stdout).toContain('previewing config writes only');
    expect(dry.stdout).not.toContain('config files were written');

    const human = await setup(b, ['claude-code'], env);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(existsSync(claudeJson(b))).toBe(true);
    expect(existsSync(settings(b))).toBe(true);
    expect(human.stdout).not.toContain('Claude Code is wired, so memory works now');
    expect(human.stdout).not.toContain('gbrain is set up and Claude Code is wired');
    expect(human.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(human.stdout).toContain('Next: install Claude Code');
    expect(human.stdout).toContain('no `claude` binary was found');

    const rerun = await setup(b, ['claude-code'], env);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stdout).not.toContain('this install is already wired');
    expect(rerun.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(rerun.stdout).toContain('Next: install Claude Code');

    const removed = await setup(b, ['claude-code', '--remove', '--json'], env);
    expect(removed.exitCode, removed.stderr).toBe(0);
    expect(removed.doc.harness_binary).toBeUndefined();
  }, 120_000);

  test('setup claude-code --json without claude binary reports harness_binary.found=false and truthful first_run_decisions', async () => {
    const b = box();
    const env = cleanEnvFor(b);

    const r = await setup(b, ['claude-code', '--json'], env);
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.doc.harness_binary).toEqual({
      binary: 'claude',
      found: false,
      path: null,
      source: 'not_found',
    });
    const bundle = r.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(bundle).toBeDefined();
    expect(bundle.why).not.toContain('Claude Code is wired, so memory works now');
    expect(bundle.user_message).not.toContain('Claude Code is wired, so memory works now');
    expect(bundle.user_message).toContain('no `claude` binary was found');
    expect(bundle.user_message).toContain('Install Claude Code');
  }, 120_000);

  test('setup claude-code on an existing brain without claude binary still reports missing binary truthfully', async () => {
    const b = box();
    const path = cleanPathFor(b);
    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], {
      home: b.home,
      env: { PATH: path },
    });
    expect(init.exitCode, init.stderr).toBe(0);

    const env = cleanEnvFor(b, { PATH: path });
    const human = await setup(b, ['claude-code'], env);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).not.toContain('Claude Code is wired, so memory works now');
    expect(human.stdout).not.toContain('gbrain is set up, so memory works now');
    expect(human.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(human.stdout).toContain('Next: install Claude Code');

    const jsonRes = await setup(b, ['claude-code', '--json'], env);
    expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
    expect(jsonRes.doc.harness_binary).toEqual({ binary: 'claude', found: false, path: null, source: 'not_found' });
  }, 120_000);

  test('setup claude-code with claude binary on PATH reports wired and open-session next step', async () => {
    const b = box();
    const fakeDir = join(b.root, 'fake-claude-bin');
    installFakeBinary(fakeDir, 'claude');
    const env = { PATH: `${fakeDir}:${cleanPathFor(b)}` };

    const human = await setup(b, ['claude-code'], env);
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).toContain('Claude Code is wired, so memory works now');
    expect(human.stdout).toContain('Next: open a new Claude Code session');
    expect(human.stdout).not.toContain('was not found');
  }, 120_000);

  test('setup claude-code --json with claude binary on PATH reports its path and wired first-run notice', async () => {
    const bJson = box();
    const fakeDir2 = join(bJson.root, 'fake-claude-bin');
    const fakeClaude2 = installFakeBinary(fakeDir2, 'claude');
    const jsonRes = await setup(bJson, ['claude-code', '--json'], { PATH: `${fakeDir2}:${cleanPathFor(bJson)}` });
    expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
    expect(jsonRes.doc.harness_binary).toEqual({
      binary: 'claude',
      found: true,
      path: fakeClaude2,
      source: 'path',
    });
    const bundle = jsonRes.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(bundle.user_message).toContain('Claude Code is wired, so memory works now');
  }, 120_000);

  test('setup claude-code detects claude in standard install location (~/.local/bin/claude) even when absent from PATH', async () => {
    const b = box();
    const localClaude = installFakeBinary(join(b.home, '.local', 'bin'), 'claude');
    const r = await setup(b, ['claude-code', '--json'], cleanEnvFor(b));
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.doc.harness_binary).toEqual({
      binary: 'claude',
      found: true,
      path: localClaude,
      source: 'known_location',
    });
    const bundle = r.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(bundle.user_message).toContain('Claude Code is wired, so memory works now');
  }, 120_000);

  test('setup claude-code invoked inside Claude Code (CLAUDECODE=1) with clean PATH treats harness as present', async () => {
    const b = box();
    const r = await setup(b, ['claude-code', '--json'], cleanEnvFor(b, { CLAUDECODE: '1' }));
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.doc.harness_binary).toEqual({
      binary: 'claude',
      found: true,
      path: null,
      source: 'running_harness',
    });
    const bundle = r.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(bundle.user_message).toContain('Claude Code is wired, so memory works now');
  }, 120_000);

  test('setup codex human output and re-run without codex binary report truthfully', async () => {
    const b = box();
    const env = cleanEnvFor(b);
    const first = await setup(b, ['codex'], env);
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.stdout).toContain('Harness: Codex (`codex`) was not found');
    expect(first.stdout).toContain('Next: install Codex');
    expect(first.stdout).not.toContain('Codex is wired, so memory works now');

    const rerun = await setup(b, ['codex'], env);
    expect(rerun.exitCode, rerun.stderr).toBe(0);
    expect(rerun.stdout).not.toContain('this install is already wired');
    expect(rerun.stdout).toContain('Harness: Codex (`codex`) was not found');
    expect(rerun.stdout).toContain('Next: install Codex');
  }, 120_000);

  test('setup codex without codex binary reports the binary missing truthfully', async () => {
    const bMissing = box();
    const missingRes = await setup(bMissing, ['codex', '--json'], cleanEnvFor(bMissing));
    expect(missingRes.exitCode, missingRes.stderr).toBe(0);
    expect(existsSync(codexToml(bMissing))).toBe(true);
    expect(missingRes.doc.harness_binary).toEqual({
      binary: 'codex',
      found: false,
      path: null,
      source: 'not_found',
    });
    const missingBundle = missingRes.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(missingBundle.why).not.toContain('Codex is wired, so memory works now');
    expect(missingBundle.user_message).not.toContain('Codex is wired, so memory works now');
    expect(missingBundle.user_message).toContain('no `codex` binary was found');
    expect(missingBundle.user_message).toContain('Install Codex');
  }, 120_000);

  test('setup codex with codex binary on PATH reports its path and wired first-run notice', async () => {
    const bPresent = box();
    const fakeDir = join(bPresent.root, 'fake-codex-bin');
    const fakeCodex = installFakeBinary(fakeDir, 'codex');
    const presentRes = await setup(bPresent, ['codex', '--json'], { PATH: `${fakeDir}:${cleanPathFor(bPresent)}` });
    expect(presentRes.exitCode, presentRes.stderr).toBe(0);
    expect(presentRes.doc.harness_binary).toEqual({
      binary: 'codex',
      found: true,
      path: fakeCodex,
      source: 'path',
    });
    const presentBundle = presentRes.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(presentBundle.user_message).toContain('Codex is wired, so memory works now');
  }, 120_000);
});
