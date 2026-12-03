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
import type { Notice } from '../src/core/agent-output.ts';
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

    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, platform: 'linux' })).toEqual({
      binary: 'claude',
      found: false,
      path: null,
      source: 'not_found',
    });
    expect(detectHarnessBinary('codex', { pathEnv: '', home, platform: 'linux' })).toEqual({
      binary: 'codex',
      found: false,
      path: null,
      source: 'not_found',
    });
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
    ]) {
      const home = unitHome();
      const target = installFakeBinary(join(home, ...rel.slice(0, -1)), rel.at(-1)!);
      expect(detectHarnessBinary('claude-code', { pathEnv: '', home, platform: 'linux' })).toEqual({
        binary: 'claude',
        found: true,
        path: target,
        source: 'known_location',
      });
    }

    for (const rel of [
      ['.local', 'bin', 'codex'],
      ['.bun', 'bin', 'codex'],
    ]) {
      const home = unitHome();
      const target = installFakeBinary(join(home, ...rel.slice(0, -1)), rel.at(-1)!);
      expect(detectHarnessBinary('codex', { pathEnv: '', home, platform: 'linux' })).toEqual({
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

    expect(detectHarnessBinary('claude-code', { pathEnv: '', home, platform: 'linux' })).toEqual({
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
      'Harness: Claude Code (`claude`) was not found on PATH or in standard install locations; previewing config writes only.',
    ]);
    expect(harnessFinishLines('claude-code', missing, { state: true, remove: true, dryRun: false })).toEqual([]);
    expect(harnessFinishLines('claude-code', present, { state: true, remove: false, dryRun: false })).toEqual([
      'Next: open a new Claude Code session (config is read at session start) and check that /mcp lists gbrain.',
    ]);

    const fallback: Notice = {
      code: 'first_run_decisions',
      kind: 'ask',
      why: 'Setup is complete and memory works now. One optional choice remains; nothing is written until the user answers.',
      user_message: 'gbrain is set up, so memory works now. Want a personal or company brain?',
    };
    const [rewritten] = rewriteMissingHarnessNotices([fallback], 'claude-code', missing);
    expect(rewritten!.why).not.toContain('Setup is complete and memory works now.');
    expect(rewritten!.user_message).not.toContain('gbrain is set up, so memory works now.');
    expect(rewritten!.user_message).toContain('no `claude` binary was found');
    expect(rewritten!.user_message).toContain('Want a personal or company brain?');
    expect(rewriteMissingHarnessNotices([fallback], 'claude-code', present)).toEqual([fallback]);
  });
});

describe('gbrain setup: harness binary detection (CLI)', () => {
  test('setup claude-code without claude binary writes config, never claims Claude Code is wired now, and reports next install step', async () => {
    const b = box();
    const env = { PATH: cleanPathFor(b) };

    const dry = await setup(b, ['claude-code', '--dry-run'], env);
    expect(dry.exitCode, dry.stderr).toBe(0);
    expect(dry.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(dry.stdout).toContain('previewing config writes only');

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
  });

  test('setup claude-code --json without claude binary reports harness_binary.found=false and truthful first_run_decisions', async () => {
    const b = box();
    const env = { PATH: cleanPathFor(b) };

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
  });

  test('setup claude-code on an existing brain without claude binary still reports missing binary truthfully', async () => {
    const b = box();
    const path = cleanPathFor(b);
    const init = await runCli(['init', '--pglite', '--no-embedding', '--json'], {
      home: b.home,
      env: { PATH: path },
    });
    expect(init.exitCode, init.stderr).toBe(0);

    const human = await setup(b, ['claude-code'], { PATH: path });
    expect(human.exitCode, human.stderr).toBe(0);
    expect(human.stdout).not.toContain('Claude Code is wired, so memory works now');
    expect(human.stdout).not.toContain('gbrain is set up, so memory works now');
    expect(human.stdout).toContain('Harness: Claude Code (`claude`) was not found');
    expect(human.stdout).toContain('Next: install Claude Code');

    const jsonRes = await setup(b, ['claude-code', '--json'], { PATH: path });
    expect(jsonRes.exitCode, jsonRes.stderr).toBe(0);
    expect(jsonRes.doc.harness_binary).toEqual({ binary: 'claude', found: false, path: null, source: 'not_found' });
  });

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
  });

  test('setup claude-code detects claude in standard install location (~/.local/bin/claude) even when absent from PATH', async () => {
    const b = box();
    const localClaude = installFakeBinary(join(b.home, '.local', 'bin'), 'claude');
    const r = await setup(b, ['claude-code', '--json'], { PATH: cleanPathFor(b) });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.doc.harness_binary).toEqual({
      binary: 'claude',
      found: true,
      path: localClaude,
      source: 'known_location',
    });
    const bundle = r.doc.notices.find((n: any) => n.code === 'first_run_decisions');
    expect(bundle.user_message).toContain('Claude Code is wired, so memory works now');
  });

  test('setup codex without codex binary vs with codex binary reports truthfully', async () => {
    const bMissing = box();
    const missingRes = await setup(bMissing, ['codex', '--json'], { PATH: cleanPathFor(bMissing) });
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
  });
});
