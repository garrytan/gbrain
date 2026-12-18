/**
 * A source can be registered as a subdirectory of its git repository (the
 * `<workspace>/brain` layout). `gbrain sources harden` hardens the repository
 * root for it (CX2-3). Everything that later reads or removes that hardening
 * from the source's own path must land on the same root: the hardened check
 * that gates write-through commits, and `sources unharden` / `sources remove`.
 * Git resolves a relative core.hooksPath against the root of the working tree,
 * never against the directory a command runs in.
 *
 * Real git against a local bare remote; HOME and GBRAIN_HOME in a temp dir; no
 * cron, no push probe.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync } from 'child_process';
import {
  hardenBrainRepo, unhardenBrainRepo, isDurabilityHardened, isDurabilityHardenedAsync,
} from '../src/core/brain-repo-durability.ts';

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8',
  }).trim();
}
function cfg(work: string, key: string): string {
  try { return git(work, 'config', '--local', '--get', key); } catch { return ''; }
}

let root: string;
let work: string;
let brain: string;
let oldHome: string | undefined;
let oldGbrainHome: string | undefined;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'durability-subdir-'));
  oldHome = process.env.HOME; oldGbrainHome = process.env.GBRAIN_HOME;
  process.env.HOME = mkdtempSync(join(root, 'home-'));
  process.env.GBRAIN_HOME = process.env.HOME;
  process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT = '1';
  const bare = mkdtempSync(join(root, 'origin-')) + '.git';
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore' });
  work = mkdtempSync(join(root, 'workspace-'));
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, work], { stdio: 'ignore' });
  git(work, 'config', 'user.email', 'alice@example.invalid');
  git(work, 'config', 'user.name', 'alice-example');
  brain = join(work, 'brain');
  mkdirSync(brain);
  writeFileSync(join(brain, 'note.md'), 'note\n');
  git(work, 'add', '.'); git(work, 'commit', '-qm', 'init'); git(work, 'push', '-q', 'origin', 'main');
});
afterEach(() => {
  if (oldHome === undefined) delete process.env.HOME; else process.env.HOME = oldHome;
  if (oldGbrainHome === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = oldGbrainHome;
  delete process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT;
  rmSync(root, { recursive: true, force: true });
});

const harden = () => hardenBrainRepo({ repoPath: brain, sourceId: 'notes', pat: 'pat-for-tests-only', installCron: false, verify: false });

describe('a source in a subdirectory of its repository', () => {
  test('unharden from the source path removes the hook and the credential wiring harden put at the root', async () => {
    const r = await harden();
    expect(r.repo_path).toBe(git(work, 'rev-parse', '--show-toplevel'));
    const hook = join(work, '.git', 'hooks', 'post-commit');
    expect(existsSync(hook)).toBe(true);
    expect(cfg(work, 'gbrain.durability.managedcredential')).toBe('true');
    expect(isDurabilityHardened(brain)).toBe(true);

    const steps = await unhardenBrainRepo({ repoPath: brain, sourceId: 'notes' });
    expect(steps.find(s => s.step === 'hook')?.status).toBe('fixed');
    expect(steps.find(s => s.step === 'credential')?.status).toBe('fixed');
    expect(existsSync(hook)).toBe(false);
    expect(cfg(work, 'gbrain.durability.managedcredential')).toBe('');
    expect(isDurabilityHardened(brain)).toBe(false);
  });

  test('with a relative core.hooksPath the source path reads as hardened, and unharden removes that hook', async () => {
    git(work, 'config', 'core.hooksPath', '.githooks');
    await harden();
    const hook = join(work, '.githooks', 'post-commit');
    expect(existsSync(hook)).toBe(true);
    expect(isDurabilityHardened(work)).toBe(true);
    expect(isDurabilityHardened(brain)).toBe(true);
    expect(await isDurabilityHardenedAsync(brain)).toBe(true);

    const steps = await unhardenBrainRepo({ repoPath: brain, sourceId: 'notes' });
    expect(steps.find(s => s.step === 'hook')?.status).toBe('fixed');
    expect(existsSync(hook)).toBe(false);
    expect(isDurabilityHardened(brain)).toBe(false);
    expect(await isDurabilityHardenedAsync(brain)).toBe(false);
  });

  test('a source path outside any repository still unhardens to all skipped', async () => {
    const steps = await unhardenBrainRepo({ repoPath: mkdtempSync(join(root, 'not-a-repo-')), sourceId: 'notes' });
    expect(steps.every(s => s.status === 'skipped')).toBe(true);
  });
});
