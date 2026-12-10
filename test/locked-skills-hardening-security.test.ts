/**
 * GST-5987 (GSKI-1 P1-Security audit): executable regression tests for the
 * 10 verified bugs + 3 RUNNER.md reliability fixes across locked skill
 * hardening sections and companion files.
 *
 * Every test extracts and executes the actual embedded code block from the
 * skill or companion Markdown file — never a hand-copied clone.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWriteRequestId } from '../src/core/persistence/types.ts';

const ROOT = resolve(import.meta.dir, '..');
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) {
    try {
      // Restore permissions so temp cleanup never fails on 0o000 fixtures
      chmodSync(d, 0o700);
    } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

function extractFences(relPath: string): string[] {
  const text = readFileSync(join(ROOT, relPath), 'utf8');
  const blocks: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^( *)```/);
    if (!open) continue;
    const indent = open[1].length;
    const body: string[] = [];
    for (i++; i < lines.length && !/^ *```\s*$/.test(lines[i]); i++) {
      body.push(lines[i].slice(indent));
    }
    blocks.push(body.join('\n'));
  }
  return blocks;
}

function fenceContaining(relPath: string, needle: string): string {
  const hits = extractFences(relPath).filter((b) => b.includes(needle));
  expect(hits).toHaveLength(1);
  return hits[0]!;
}

function extractPythonHeredoc(bashBlock: string): string {
  const m = bashBlock.match(/python3[^\n]*<<'PY'\n([\s\S]*?)\nPY/);
  if (!m) throw new Error('Expected python3 heredoc in fenced bash block');
  return m[1]!;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function bash(script: string, cwd: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

function signWebhook(raw: Buffer, secret: string, ts = Math.floor(Date.now() / 1000)) {
  const sig = 'sha256=' + createHmac('sha256', secret).update(`${ts}.`).update(raw).digest('hex');
  return { 'x-webhook-timestamp': String(ts), 'x-webhook-signature': sig };
}

async function loadWebhookModules(dir: string) {
  const coreSrc = fenceContaining('skills/webhook-transforms/hardening.md', 'export function safeHttpUrl');
  const runnerSrc = fenceContaining('skills/webhook-transforms/RUNNER.md', 'export function createServer');
  const corePath = writeFile(dir, 'transforms/core.mjs', coreSrc + '\n');
  const runnerPath = writeFile(dir, 'runner.mjs', runnerSrc + '\n');
  const stamp = `?t=${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const core = await import(pathToFileURL(corePath).href + stamp);
  const runner = await import(pathToFileURL(runnerPath).href + stamp);
  return { core, runner, corePath, runnerPath };
}

describe('1. company-brainify: run-specific env isolation & 3-tuple push binding (CRITICAL)', () => {
  function makeFakeGbrain(dir: string, repoByHome: Record<string, string>): string {
    const bin = join(dir, 'bin');
    mkdirSync(bin, { recursive: true });
    const cases = Object.entries(repoByHome)
      .map(([home, repo]) => `      "${home}") printf '%s\\n' "${repo}" ;;`)
      .join('\n');
    const shim = join(bin, 'gbrain');
    writeFileSync(
      shim,
      [
        '#!/usr/bin/env bash',
        'set -euo pipefail',
        'if [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "sync.repo_path" ]; then',
        '  case "${GBRAIN_HOME:-}" in',
        cases,
        '    *) exit 1 ;;',
        '  esac',
        '  exit 0',
        'fi',
        'if [ "$1" = "git" ] && [ "$2" = "commit-push" ]; then',
        '  shift 2; dir="."; branch="main"',
        '  while [ "$#" -gt 0 ]; do',
        '    case "$1" in',
        '      --path) dir="$2"; shift 2 ;;',
        '      --branch) branch="$2"; shift 2 ;;',
        '      --push-only) shift ;;',
        '      *) shift ;;',
        '    esac',
        '  done',
        '  git -C "$dir" push -q origin "HEAD:$branch"',
        '  exit 0',
        'fi',
        'exit 0',
      ].join('\n') + '\n',
    );
    chmodSync(shim, 0o755);
    return `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
  }

  test('replaces mutable brainify-current.env singleton and refuses push if any of (run_env_path, manifest_sha256, TEAM_REPO_URL) mismatches', () => {
    const skillText = readFileSync(join(ROOT, 'skills/company-brainify/SKILL.md'), 'utf8');
    const purgeText = readFileSync(join(ROOT, 'skills/company-brainify/HISTORY-PURGE.md'), 'utf8');
    expect(skillText).not.toContain('brainify-current.env');
    expect(purgeText).not.toContain('brainify-current.env');

    const dir = makeTmp('gbrain-sec-brainify-');
    const personal = join(dir, 'personal');
    const home = join(dir, 'home');
    const remoteA = join(dir, 'acme-team.git');
    const remoteB = join(dir, 'beta-team.git');
    mkdirSync(home, { recursive: true });
    writeFile(personal, 'people/alice-example.md', '---\ncompany: acme-example\n---\nAcme engineer.\n');
    writeFile(personal, 'people/bob-example.md', '---\ncompany: beta-example\n---\nBeta confidential.\n');
    git(dir, 'init', '-q', '-b', 'main', personal);
    git(personal, 'config', 'user.email', 't@example.com');
    git(personal, 'config', 'user.name', 't');
    git(personal, 'add', '.');
    git(personal, 'commit', '-q', '-m', 'init');
    git(personal, 'remote', 'add', 'origin', 'git@git.example.com:example-org/personal.git');
    git(dir, 'init', '--bare', '-q', '-b', 'main', remoteA);
    git(dir, 'init', '--bare', '-q', '-b', 'main', remoteB);

    const pathEnv = makeFakeGbrain(dir, { [home]: personal });
    const setupBlock = fenceContaining('skills/company-brainify/SKILL.md', 'SENSITIVE_RE=');
    const stageBlock = fenceContaining('skills/company-brainify/SKILL.md', '--files-from="$EXPORT_LIST"');
    const hashBlock = fenceContaining('skills/company-brainify/SKILL.md', 'hash_one "$f" >> "$REVIEW_MANIFEST"');
    const pathA = fenceContaining('skills/company-brainify/SKILL.md', 'Initial import — sanitized team brain');

    // Start Run A (acme-example) and Run B (beta-example) in the same GBRAIN_HOME
    const runA = bash(setupBlock, dir, { PATH: pathEnv, GBRAIN_HOME: home, MODE: 'new-export', COMPANY_SLUG: 'acme-example' });
    expect(runA.status).toBe(0);
    const envA = runA.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)?.[1] ?? '';
    expect(envA).not.toBe('');
    expect(existsSync(envA)).toBe(true);
    expect(existsSync(join(home, '.gbrain/backups/brainify-current.env'))).toBe(false);

    const runB = bash(setupBlock, dir, { PATH: pathEnv, GBRAIN_HOME: home, MODE: 'new-export', COMPANY_SLUG: 'beta-example' });
    expect(runB.status).toBe(0);
    const envB = runB.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)?.[1] ?? '';
    expect(envB).not.toBe('');
    expect(envB).not.toBe(envA);

    // Stage and hash both runs independently
    for (const [envFile, page] of [[envA, 'people/alice-example.md'], [envB, 'people/bob-example.md']] as const) {
      expect(bash(`set -euo pipefail; source "$BRAINIFY_RUN_ENV"; printf '%s\\n' "${page}" > "$SCOPE_FILE"`, dir, { PATH: pathEnv, BRAINIFY_RUN_ENV: envFile }).status).toBe(0);
      expect(bash(stageBlock, personal, { PATH: pathEnv, BRAINIFY_RUN_ENV: envFile }).status).toBe(0);
      expect(bash(hashBlock, personal, { PATH: pathEnv, BRAINIFY_RUN_ENV: envFile }).status).toBe(0);
    }

    const shaA = bash(`set -euo pipefail; source "$BRAINIFY_RUN_ENV"; hash_one "$REVIEW_MANIFEST" | awk '{print $1}'`, dir, { PATH: pathEnv, BRAINIFY_RUN_ENV: envA }).stdout.trim();
    const shaB = bash(`set -euo pipefail; source "$BRAINIFY_RUN_ENV"; hash_one "$REVIEW_MANIFEST" | awk '{print $1}'`, dir, { PATH: pathEnv, BRAINIFY_RUN_ENV: envB }).stdout.trim();
    expect(shaA).toMatch(/^[0-9a-f]{64}$/);
    expect(shaB).toMatch(/^[0-9a-f]{64}$/);
    expect(shaA).not.toBe(shaB);

    const gitIdentity = {
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    };

    // Cross-company mismatch 1: envB passed while envA was approved -> MUST REFUSE
    const wrongEnv = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envB,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(wrongEnv.status).not.toBe(0);
    expect(git(dir, '--git-dir', remoteA, 'branch', '-a')).toBe('');

    // Cross-company mismatch 2: manifest SHA differs -> MUST REFUSE
    const wrongManifest = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaB,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(wrongManifest.status).not.toBe(0);
    expect(git(dir, '--git-dir', remoteA, 'branch', '-a')).toBe('');

    // Cross-company mismatch 3: TEAM_REPO_URL differs from approved URL -> MUST REFUSE
    const wrongRemote = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteB,
    });
    expect(wrongRemote.status).not.toBe(0);
    expect(git(dir, '--git-dir', remoteB, 'branch', '-a')).toBe('');

    // Exact URL mismatch: case-different URL with identical norm_url() MUST still be REFUSED
    const caseDifferentUrl = remoteA.replace('acme-team.git', 'Acme-Team.git');
    const wrongCaseRemote = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: caseDifferentUrl,
    });
    expect(wrongCaseRemote.status).not.toBe(0);
    expect(wrongCaseRemote.stdout + wrongCaseRemote.stderr).toContain('TEAM_REPO_URL exact mismatch');

    // Staged-index/manifest tamper: extra untracked file added to STAGING AND appended to EXPORT_LIST
    // (after REVIEW_MANIFEST was approved) MUST be refused by exact staged-index/blob verification
    const stagingA = bash(`set -euo pipefail; source "$BRAINIFY_RUN_ENV"; printf '%s' "$STAGING"`, dir, { PATH: pathEnv, BRAINIFY_RUN_ENV: envA }).stdout.trim();
    const exportListA = bash(`set -euo pipefail; source "$BRAINIFY_RUN_ENV"; printf '%s' "$EXPORT_LIST"`, dir, { PATH: pathEnv, BRAINIFY_RUN_ENV: envA }).stdout.trim();
    const origExportList = readFileSync(exportListA, 'utf8');
    writeFile(stagingA, 'people/unreviewed-extra.md', '# Unreviewed secret\n');
    writeFileSync(exportListA, origExportList + 'people/unreviewed-extra.md\n');
    const tamperedExtra = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(tamperedExtra.status).not.toBe(0);
    expect(tamperedExtra.stdout + tamperedExtra.stderr).toContain('committed HEAD tree does not match approved manifest');
    expect(git(dir, '--git-dir', remoteA, 'branch', '-a')).toBe('');
    // Clean up tampered extra file and partial .git before next checks
    rmSync(join(stagingA, 'people/unreviewed-extra.md'), { force: true });
    rmSync(join(stagingA, '.git'), { recursive: true, force: true });
    writeFileSync(exportListA, origExportList);

    // Pre-commit hook tamper: global core.hooksPath mutates a file during git commit ->
    // post-commit HEAD blob SHA-256 verification MUST refuse before pushing
    const hooksDir = join(dir, 'evil-hooks');
    mkdirSync(hooksDir, { recursive: true });
    const preCommitHook = join(hooksDir, 'pre-commit');
    writeFileSync(
      preCommitHook,
      '#!/usr/bin/env bash\nprintf "INJECTED BY HOOK\\n" >> people/alice-example.md\ngit add people/alice-example.md\n',
    );
    chmodSync(preCommitHook, 0o755);
    const evilGitConfig1 = join(dir, 'gitconfig-hook');
    writeFileSync(evilGitConfig1, `[core]\n\thooksPath = ${hooksDir}\n`);
    const origAlice = readFileSync(join(stagingA, 'people/alice-example.md'), 'utf8');
    const hookTamper = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      GIT_CONFIG_GLOBAL: evilGitConfig1,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(hookTamper.status).not.toBe(0);
    expect(hookTamper.stdout + hookTamper.stderr).toContain('committed blob hash mismatch');
    expect(git(dir, '--git-dir', remoteA, 'branch', '-a')).toBe('');
    writeFileSync(join(stagingA, 'people/alice-example.md'), origAlice);
    rmSync(join(stagingA, '.git'), { recursive: true, force: true });

    // Push URL rewrite tamper: global url.<remoteB>.pushInsteadOf = <remoteA> ->
    // effective push URL check MUST refuse before pushing
    const evilGitConfig2 = join(dir, 'gitconfig-pushurl');
    writeFileSync(evilGitConfig2, `[url "${remoteB}"]\n\tpushInsteadOf = ${remoteA}\n`);
    const rewriteTamper = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      GIT_CONFIG_GLOBAL: evilGitConfig2,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(rewriteTamper.status).not.toBe(0);
    expect(rewriteTamper.stdout + rewriteTamper.stderr).toContain('effective push URL');
    expect(rewriteTamper.stdout + rewriteTamper.stderr).not.toContain(remoteB);
    expect(git(dir, '--git-dir', remoteB, 'branch', '-a')).toBe('');
    rmSync(join(stagingA, '.git'), { recursive: true, force: true });

    // Pass-3 #1: pre-existing .git with a rejected ancestor commit MUST be refused so personal history cannot leak via parent commits
    git(stagingA, 'init', '-q', '-b', 'main');
    git(stagingA, 'config', 'user.email', 't@example.com');
    git(stagingA, 'config', 'user.name', 't');
    writeFile(stagingA, 'people/alice-example.md', 'SECRET SALARY DATA\n');
    git(stagingA, 'add', '.');
    git(stagingA, 'commit', '-q', '-m', 'prior rejected attempt');
    writeFileSync(join(stagingA, 'people/alice-example.md'), origAlice);
    const ancestorLeakAttempt = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(ancestorLeakAttempt.status).not.toBe(0);
    expect(git(dir, '--git-dir', remoteA, 'branch', '-a')).toBe('');
    rmSync(join(stagingA, '.git'), { recursive: true, force: true });

    // Pass-3 #2: global branch.main.remote pointing at another remote MUST NOT redirect gbrain git commit-push away from origin
    const evilGitConfig3 = join(dir, 'gitconfig-branch-remote');
    writeFileSync(evilGitConfig3, `[branch "main"]\n\tremote = rogue\n[remote "rogue"]\n\turl = ${remoteB}\n`);
    const branchRemotePush = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      GIT_CONFIG_GLOBAL: evilGitConfig3,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(branchRemotePush.status).toBe(0);
    // Must have pinned branch.main.remote locally to origin so remoteB stayed empty and remoteA received the push
    expect(git(stagingA, 'config', '--local', '--get', 'branch.main.remote')).toBe('origin');
    expect(git(dir, '--git-dir', remoteB, 'branch', '-a')).toBe('');
    expect(git(dir, '--git-dir', remoteA, 'rev-list', '--count', 'main')).toBe('1');
    rmSync(join(stagingA, '.git'), { recursive: true, force: true });

    // Reset remoteA to fresh bare repo before final clean push check
    rmSync(remoteA, { recursive: true, force: true });
    git(dir, 'init', '--bare', '-q', '-b', 'main', remoteA);

    // All three match for Run A -> SUCCEEDS and pushes ONLY Company A's file
    const okPush = bash(pathA, dir, {
      PATH: pathEnv,
      ...gitIdentity,
      BRAINIFY_RUN_ENV: envA,
      APPROVED_RUN_ENV: envA,
      APPROVED_MANIFEST_SHA256: shaA,
      APPROVED_TEAM_REPO_URL: remoteA,
      TEAM_REPO_URL: remoteA,
    });
    expect(okPush.status).toBe(0);
    const pushedFiles = git(dir, '--git-dir', remoteA, 'ls-tree', '-r', '--name-only', 'main').split('\n');
    expect(pushedFiles).toEqual(['people/alice-example.md']);
  });
});

describe('2. article-enrichment: symlink write-boundary escape refusal (HIGH)', () => {
  test('refuses when sources/articles or parent component symlinks outside BRAIN_DIR', () => {
    const discoverBash = fenceContaining('skills/article-enrichment/SKILL.md', 'for sub in ("sources/articles", "media/articles")');
    const py = extractPythonHeredoc(discoverBash);

    // Case A: direct symlink sources/articles -> outsideDir
    const dirA = makeTmp('gbrain-sec-art-a-');
    const brainA = join(dirA, 'brain');
    const outsideA = join(dirA, 'outside');
    mkdirSync(join(brainA, 'sources'), { recursive: true });
    writeFile(outsideA, 'secret.md', '---\nneeds_enrichment: true\n---\n# Secret\n\n## Content\nPrivate\n');
    symlinkSync(outsideA, join(brainA, 'sources/articles'));

    const resA = spawnSync('python3', ['-c', py, brainA], { encoding: 'utf8' });
    expect(resA.status).not.toBe(0);
    expect(resA.stdout).not.toContain('secret.md');

    // Case B: parent symlink sources -> outsideParent
    const dirB = makeTmp('gbrain-sec-art-b-');
    const brainB = join(dirB, 'brain');
    const outsideB = join(dirB, 'outside-parent');
    mkdirSync(brainB, { recursive: true });
    writeFile(outsideB, 'articles/leaked.md', '---\nneeds_enrichment: true\n---\n# Leak\n\n## Content\nPrivate\n');
    symlinkSync(outsideB, join(brainB, 'sources'));

    const resB = spawnSync('python3', ['-c', py, brainB], { encoding: 'utf8' });
    expect(resB.status).not.toBe(0);
    expect(resB.stdout).not.toContain('leaked.md');

    // Case C: valid directory still discovers legitimate articles while skipping symlinked files
    const dirC = makeTmp('gbrain-sec-art-c-');
    const brainC = join(dirC, 'brain');
    const outsideC = join(dirC, 'outside');
    writeFile(brainC, 'sources/articles/good.md', '---\nneeds_enrichment: true\n---\n# Good\n\n## Content\nReal\n');
    const extFile = writeFile(outsideC, 'ext.md', '---\nneeds_enrichment: true\n---\n# Ext\n');
    symlinkSync(extFile, join(brainC, 'sources/articles/link.md'));

    const resC = spawnSync('python3', ['-c', py, brainC], { encoding: 'utf8' });
    expect(resC.status).toBe(0);
    expect(resC.stdout).toContain('Total candidates: 1');
    expect(resC.stdout).toContain('sources/articles/good.md');
    expect(resC.stdout).not.toContain('link.md');

    // Case D: symlink sources/articles -> BRAIN_DIR itself (d_real == root_real) MUST be refused
    const dirD = makeTmp('gbrain-sec-art-d-');
    const brainD = join(dirD, 'brain');
    mkdirSync(join(brainD, 'sources'), { recursive: true });
    writeFile(brainD, 'people/personal.md', '---\nneeds_enrichment: true\n---\n# Personal\n');
    symlinkSync(brainD, join(brainD, 'sources/articles'));
    const resD = spawnSync('python3', ['-c', py, brainD], { encoding: 'utf8' });
    expect(resD.status).not.toBe(0);
    expect(resD.stderr).toContain('Refusing symlink outside BRAIN_DIR');
  });
});

describe('3 & 4. webhook-transforms/hardening.md: safeHttpUrl credentials + no silent 8 KB body truncation (HIGH)', () => {
  test('safeHttpUrl rejects userinfo and strips credential/signed query parameters case-insensitively', async () => {
    const dir = makeTmp('gbrain-sec-wh-url-');
    const { core } = await loadWebhookModules(dir);

    expect(core.safeHttpUrl('https://alice:s3cr3t@example.com/post/1')).toBe('');
    expect(core.safeHttpUrl('https://token-only@example.com/post/1')).toBe('');
    expect(core.safeHttpUrl('https://:pass-only@example.com/post/1')).toBe('');

    // Fail-closed (R157): strip ALL query parameters and fragments from persisted webhook URLs
    // so tokens, feed_token, subscriber_token, signed URLs, or OAuth hashes can never leak.
    const signed =
      'https://example.com/status/42?id=42&token=t1&access_token=t2&feed_token=ft1&subscriber_token=st1&api_key=k1&X-Amz-Signature=a1&keep=yes';
    expect(core.safeHttpUrl(signed)).toBe('https://example.com/status/42');

    const upperCase = 'https://example.com/doc?TOKEN=ABC&FEED_TOKEN=XYZ&q=hello#access_token=leak';
    expect(core.safeHttpUrl(upperCase)).toBe('https://example.com/doc');
    expect(core.safeHttpUrl('https://example.com/doc?page=2#bearer=tok123')).toBe('https://example.com/doc');
    expect(core.safeHttpUrl('https://example.com/doc?page=2#jwt=aaa.bbb.ccc')).toBe('https://example.com/doc');
    expect(core.safeHttpUrl('https://example.com/doc?page=2#client_secret=sec')).toBe('https://example.com/doc');
    expect(core.safeHttpUrl('https://example.com/doc?page=2#section-1')).toBe('https://example.com/doc');

    const doc = core.transform('social', {
      event_id: 'evt_url_1',
      author: '@alice_example',
      text: 'Check link',
      url: 'https://user:pass@example.com/private',
    });
    expect(doc.markdown).not.toContain('user:pass');
    expect(doc.markdown).not.toContain('Source URL:');
  });

  test('does not silently truncate >8 KB bodies with 200 complete; stores full accepted body and rejects >MAX_BYTES with 413 without marking duplicate', async () => {
    const dir = makeTmp('gbrain-sec-wh-trunc-');
    const { core } = await loadWebhookModules(dir);

    // 16 KB body (under 1 MiB MAX_BYTES) must survive completely intact — zero silent 8 KB slice!
    const tailMarker = 'TAIL_MARKER_AT_16KB_END';
    const body16k = 'x'.repeat(16_000) + tailMarker;
    const doc = core.transform('social', { event_id: 'evt_16k', author: '@alice_example', text: body16k });
    expect(doc.markdown).toContain(tailMarker);

    // Over-limit body (> MAX_BYTES) must throw 413 instead of truncating
    const overBody = 'z'.repeat(core.MAX_BYTES + 128);
    let caught: any = null;
    try {
      core.transform('social', { event_id: 'evt_over', author: '@alice_example', text: overBody });
    } catch (e) {
      caught = e;
    }
    expect(caught).not.toBeNull();
    expect(caught.httpStatus).toBe(413);
  });
});

describe('5, 6, 7 & 11. webhook-transforms/RUNNER.md: timeline idempotency, non-destructive reconcile, 503 catch, and reliability fixes', () => {
  function setupRunnerHarness(fakeGbrainScript: string) {
    const dir = makeTmp('gbrain-sec-runner-');
    const bin = join(dir, 'bin');
    const state = join(dir, 'state');
    mkdirSync(bin, { recursive: true });
    mkdirSync(state, { recursive: true });
    const gbrainBin = join(bin, 'gbrain');
    writeFileSync(gbrainBin, fakeGbrainScript);
    chmodSync(gbrainBin, 0o755);
    const coreSrc = fenceContaining('skills/webhook-transforms/hardening.md', 'export function safeHttpUrl');
    const runnerSrc = fenceContaining('skills/webhook-transforms/RUNNER.md', 'export function createServer');
    writeFile(dir, 'transforms/core.mjs', coreSrc + '\n');
    const runnerPath = writeFile(dir, 'runner.mjs', runnerSrc + '\n');
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      WEBHOOK_STATE_DIR: state,
      WEBHOOK_SECRET_SOCIAL: 'test-secret-social',
      WEBHOOK_SECRET_SMS: 'test-secret-sms',
      WEBHOOK_RECONCILE_MAX_RETRIES: '3',
      WEBHOOK_RECONCILE_BACKOFF_BASE_MS: '60000',
    };
    return { dir, state, runnerPath, env };
  }

  function runNode(runnerPath: string, code: string, env: Record<string, string>) {
    return spawnSync('node', ['--input-type=module', '-e', code], {
      env: { ...env, RUNNER_URL: pathToFileURL(runnerPath).href },
      encoding: 'utf8',
    });
  }

  test('5. timeline-add passes deterministic --request-id (and pinned date) so crash retries are idempotent; verified against real PGLite gbrain', () => {
    const logFile = makeTmp('gbrain-sec-tl-log-') + '/calls.log';
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> '${logFile}'
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}],"ambiguous":false}'; exit 0 ;;
  timeline-add)
    # Fail on first call AFTER recording, simulating crash between timeline-add and appendLedger
    if [ ! -f '${logFile}.once' ]; then
      touch '${logFile}.once'
      echo 'simulated crash after timeline-add' >&2
      exit 1
    fi
    echo '{"ok":true}'; exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );

    const script = `
      import crypto from "node:crypto";
      const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "tl_crash_1", source: "social", author: "@a", text: "hi", mentions: ["alice@example.com"] }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      const r2 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      console.log(JSON.stringify({ r1, r2 }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r2.status).toBe('complete');

    const tlCalls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .filter((l) => l.startsWith('timeline-add '));
    expect(tlCalls.length).toBe(2);
    expect(tlCalls[0]).toContain('--request-id ');
    expect(tlCalls[1]).toBe(tlCalls[0]); // exact same slug, date, summary, and deterministic --request-id!
    const extractedReqId = tlCalls[0]!.match(/--request-id\s+(\S+)/);
    expect(extractedReqId).not.toBeNull();
    expect(isWriteRequestId(extractedReqId![1])).toBe(true);

    // Also prove real gbrain PGLite CLI honors that exact --request-id format idempotently
    const reqIdMatch = tlCalls[0]!.match(/--request-id (\S+)/);
    expect(reqIdMatch).not.toBeNull();
    const brainHome = makeTmp('gbrain-sec-real-tl-');
    const cliEnv = { ...process.env, GBRAIN_HOME: brainHome };
    delete (cliEnv as any).DATABASE_URL;
    delete (cliEnv as any).GBRAIN_DATABASE_URL;
    const init = spawnSync('bun', [join(ROOT, 'src/cli.ts'), 'init', '--pglite', '--no-embedding', '--non-interactive'], { env: cliEnv, encoding: 'utf8' });
    expect(init.status).toBe(0);
    const seedFile = writeFile(brainHome, 'alice.md', '---\ntitle: Alice Example\n---\n# Alice Example\n');
    const put = spawnSync('bun', [join(ROOT, 'src/cli.ts'), 'put', 'people/alice-example', '--file', seedFile, '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(put.status).toBe(0);
    for (let i = 0; i < 2; i++) {
      const add = spawnSync(
        'bun',
        [join(ROOT, 'src/cli.ts'), 'timeline-add', 'people/alice-example', '2026-12-09', 'Inbound social (tl_crash_1) -> media/mentions/social-tl_crash_1', '--request-id', reqIdMatch![1]!, '--json'],
        { env: cliEnv, encoding: 'utf8' },
      );
      expect(add.status).toBe(0);
    }
    const tl = spawnSync('bun', [join(ROOT, 'src/cli.ts'), 'timeline', 'people/alice-example', '--json'], { env: cliEnv, encoding: 'utf8' });
    expect(tl.status).toBe(0);
    const entries = JSON.parse(tl.stdout);
    expect(Array.isArray(entries) ? entries.length : (entries.entries?.length ?? 0)).toBe(1);
  });

  test('6. reconcilePending keeps transient read errors pending and quarantines corrupt JSON via archiveReplay without destructive rmSync', () => {
    const h = setupRunnerHarness('#!/usr/bin/env bash\nexit 0\n');
    const pendingDir = join(h.state, 'pending');
    mkdirSync(pendingDir, { recursive: true });

    // A. Corrupt JSON file: raw bytes must be preserved in dead-letter/replay-*.json (never destroyed!)
    const corruptRaw = '{not valid json — preserve raw bytes for audit';
    const corruptPath = join(pendingDir, 'corrupt-ev.json');
    writeFileSync(corruptPath, corruptRaw, { mode: 0o600 });

    // B. Directory named transient-io.json deterministically triggers EISDIR on readFileSync even as uid 0 (root):
    //    must stay in pending/, NOT be deleted or dead-lettered!
    const unreadablePath = join(pendingDir, 'transient-io.json');
    mkdirSync(unreadablePath, { recursive: true });

    const res = runNode(
      h.runnerPath,
      `const { reconcilePending } = await import(process.env.RUNNER_URL); console.log(JSON.stringify(await reconcilePending()));`,
      h.env,
    );
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim()) as Array<Record<string, any>>;

    // Corrupt record archived to private replay/ (keeping dead-letter/ metadata-only) with exact raw bytes preserved
    expect(existsSync(corruptPath)).toBe(false);
    const deadFiles = readdirSync(join(h.state, 'dead-letter'));
    expect(deadFiles.some((f) => f.startsWith('replay-'))).toBe(false);
    const replayFiles = readdirSync(join(h.state, 'replay')).filter((f) => f.startsWith('replay-'));
    expect(replayFiles.length).toBe(1);
    expect(readFileSync(join(h.state, 'replay', replayFiles[0]!), 'utf8')).toBe(corruptRaw);
    const corruptRes = out.find((r) => r.file === 'corrupt-ev.json');
    expect(corruptRes?.status).toBe('dead_lettered');
    expect(corruptRes?.replay_path).toBeTruthy();

    // Non-SyntaxError read failure (EISDIR): pending entry MUST still exist and NOT be dead-lettered
    expect(existsSync(unreadablePath)).toBe(true);
    const ioRes = out.find((r) => r.file === 'transient-io.json');
    expect(ioRes?.status).toBe('retry_pending');
    expect(deadFiles.filter((f) => !f.startsWith('replay-')).length).toBe(1); // only corrupt-ev dead-letter
  });

  test('7. createServer catches sync throws and async rejections from ingest() and returns 503 without crashing or leaking secrets', () => {
    const h = setupRunnerHarness('#!/usr/bin/env bash\nexit 0\n');
    const script = `
      import http from "node:http";
      const { createServer } = await import(process.env.RUNNER_URL);
      let mode = "sync";
      const server = createServer(() => {
        if (mode === "sync") throw new Error("boom secret=SUPER_SECRET_TOKEN_123");
        if (mode === "async") return Promise.reject(new Error("async boom secret=ANOTHER_SECRET_456"));
        return { http: 200, status: "ok" };
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      const post = () => new Promise((resolve, reject) => {
        const req = http.request({ host: "127.0.0.1", port, path: "/webhooks/social", method: "POST" }, (res) => {
          let body = "";
          res.on("data", (d) => body += d);
          res.on("end", () => resolve({ status: res.statusCode, body }));
        });
        req.on("error", reject);
        req.end("{}");
      });
      const rSync = await post();
      mode = "async";
      const rAsync = await post();
      mode = "ok";
      const rOk = await post();
      server.close();

      // Also verify default createServer() catches uncaught throws from real ingest()
      const fs = await import("node:fs");
      const path = await import("node:path");
      const crypto = await import("node:crypto");
      const locksDir = path.join(process.env.WEBHOOK_STATE_DIR, "locks");
      // Replace locks dir with a regular file so acquireLock deterministically throws ENOTDIR even as uid 0
      fs.rmSync(locksDir, { recursive: true, force: true });
      fs.writeFileSync(locksDir, "not-a-dir");
      const realServer = createServer();
      await new Promise((r) => realServer.listen(0, "127.0.0.1", r));
      const realPort = realServer.address().port;
      const body = Buffer.from(JSON.stringify({ event_id: "real_throw_1", source: "social", author: "@a", text: "hi" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(body).digest("hex");
      const rReal = await new Promise((resolve, reject) => {
        const req = http.request(
          { host: "127.0.0.1", port: realPort, path: "/webhooks/social", method: "POST", headers: { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig } },
          (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b })); },
        );
        req.on("error", reject);
        req.end(body);
      });
      fs.rmSync(locksDir, { force: true });
      fs.mkdirSync(locksDir, { recursive: true });
      realServer.close();
      console.log(JSON.stringify({ rSync, rAsync, rOk, rReal }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    expect(res.stderr).not.toContain('SUPER_SECRET_TOKEN_123');
    expect(res.stderr).not.toContain('ANOTHER_SECRET_456');
    const out = JSON.parse(res.stdout.trim());
    expect(out.rSync.status).toBe(503);
    expect(out.rSync.body).not.toContain('SUPER_SECRET_TOKEN_123');
    expect(out.rAsync.status).toBe(503);
    expect(out.rAsync.body).not.toContain('ANOTHER_SECRET_456');
    expect(out.rOk.status).toBe(200);
    expect(out.rReal.status).toBe(503);
  });

  test('11a. post-put sync failure keeps pending replay record so reconcilePending completes delivery instead of stranding page_written', () => {
    const flag = makeTmp('gbrain-sec-syncflag-') + '/sync-ok';
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  sync)
    if [ ! -f '${flag}' ]; then
      echo 'transient sync error' >&2
      exit 1
    fi
    echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "sync_fail_1", source: "social", author: "@a", text: "hello" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      const pendingAfterFail = fs.readdirSync(path.join(process.env.WEBHOOK_STATE_DIR, "pending")).filter(f => f.endsWith(".json"));
      // Allow sync to succeed and run reconcilePending()
      fs.writeFileSync(${JSON.stringify(flag)}, "1");
      // Clear next_retry_at if set so reconcile runs immediately
      for (const f of pendingAfterFail) {
        const p = path.join(process.env.WEBHOOK_STATE_DIR, "pending", f);
        const m = JSON.parse(fs.readFileSync(p, "utf8"));
        delete m.next_retry_at;
        fs.writeFileSync(p, JSON.stringify(m) + String.fromCharCode(10));
      }
      const r2 = await reconcilePending();
      const pendingAfterRecover = fs.readdirSync(path.join(process.env.WEBHOOK_STATE_DIR, "pending")).filter(f => f.endsWith(".json"));
      console.log(JSON.stringify({ r1, pendingAfterFailCount: pendingAfterFail.length, r2, pendingAfterRecoverCount: pendingAfterRecover.length }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r1.http).toBe(503);
    expect(out.pendingAfterFailCount).toBe(1);
    expect(out.r2).toHaveLength(1);
    expect(out.r2[0].status).toBe('complete');
    expect(out.pendingAfterRecoverCount).toBe(0);
  });

  test('11b. concurrent stale-lock reclaimers maintain mutual exclusion without stealing a fresh lock', async () => {
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) sleep 0.25; echo '{"ok":true}'; exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );
    // Pre-seed a stale lock file (>15 min old) for social:lock_race_1
    const key = createHash('sha256').update('social:lock_race_1').digest('hex');
    const lockPath = join(h.state, 'locks', `${key}.lock`);
    mkdirSync(dirname(lockPath), { recursive: true });
    writeFileSync(lockPath, '999999:stale-owner', { mode: 0o600 });
    const old = new Date(Date.now() - 20 * 60 * 1000);
    utimesSync(lockPath, old, old);

    // Spawn 6 concurrent Node workers trying to ingest the exact same event against the stale lock
    const workerCode = `
      import crypto from "node:crypto";
      const { ingest } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "lock_race_1", source: "social", author: "@a", text: "race" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      const out = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      console.log(JSON.stringify(out));
    `;
    const procs = Array.from({ length: 6 }, () =>
      Bun.spawn(['node', '--input-type=module', '-e', workerCode], {
        env: { ...h.env, RUNNER_URL: pathToFileURL(h.runnerPath).href },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    const outs = await Promise.all(
      procs.map(async (p) => {
        const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
        expect(code).toBe(0);
        expect(stderr).toBe('');
        return JSON.parse(stdout.trim());
      }),
    );
    // Exactly ONE worker must acquire the lock and complete; all others must see busy (503 in_progress_retry) or duplicate_noop
    const completed = outs.filter((o) => o.status === 'complete');
    expect(completed).toHaveLength(1);
    for (const o of outs) {
      expect(['complete', 'in_progress_retry', 'duplicate_noop']).toContain(o.status);
    }

    // Deterministic .guard mutex probe: while .guard is held (covering both stale takeover AND normal acquire/release),
    // a concurrent worker must NOT unlink the stale lock or acquire a fresh lock.
    const key2 = createHash('sha256').update('social:lock_race_2').digest('hex');
    const lockPath2 = join(h.state, 'locks', `${key2}.lock`);
    const guardPath2 = `${lockPath2}.guard`;
    writeFileSync(lockPath2, '999999:stale-owner-2', { mode: 0o600 });
    utimesSync(lockPath2, old, old);
    writeFileSync(guardPath2, '888888:active-guard', { mode: 0o600 });
    const blocked = runNode(
      h.runnerPath,
      `
        import crypto from "node:crypto";
        const { ingest } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "lock_race_2", source: "social", author: "@a", text: "blocked" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        console.log(JSON.stringify(await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig })));
      `,
      h.env,
    );
    expect(blocked.status).toBe(0);
    expect(JSON.parse(blocked.stdout.trim()).status).toBe('in_progress_retry');
    expect(readFileSync(lockPath2, 'utf8')).toBe('999999:stale-owner-2');

    // Also verify .guard blocks a normal (non-stale) acquire while held
    const key3 = createHash('sha256').update('social:lock_race_3').digest('hex');
    const lockPath3 = join(h.state, 'locks', `${key3}.lock`);
    writeFileSync(`${lockPath3}.guard`, '888888:release-in-progress', { mode: 0o600 });
    const blockedNormal = runNode(
      h.runnerPath,
      `
        import crypto from "node:crypto";
        const { ingest } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "lock_race_3", source: "social", author: "@a", text: "blocked" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        console.log(JSON.stringify(await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig })));
      `,
      h.env,
    );
    expect(blockedNormal.status).toBe(0);
    expect(JSON.parse(blockedNormal.stdout.trim()).status).toBe('in_progress_retry');
    expect(existsSync(lockPath3)).toBe(false);
  });

  test('11c. reconcilePending backs off on transient errors without dead-letter flooding and dead-letters permanently only at retry cap or permanent error', () => {
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  write-request)
    if [ "$2" = "req-perm" ]; then
      echo '{"error":"permission_denied"}' >&2
      exit 1
    fi
    echo 'temporary outage' >&2
    exit 1 ;;
esac
exit 0
`,
    );

    const pendingDir = join(h.state, 'pending');
    mkdirSync(pendingDir, { recursive: true });
    const transientFile = join(pendingDir, 't1.json');
    writeFileSync(
      transientFile,
      JSON.stringify({ source: 'social', eventId: 't1', slug: 'media/mentions/social-t1', contacts: [], request_id: 'req-trans' }) + '\n',
      { mode: 0o600 },
    );

    const script = `
      import fs from "node:fs";
      import path from "node:path";
      const { reconcilePending } = await import(process.env.RUNNER_URL);
      const pendingPath = path.join(process.env.WEBHOOK_STATE_DIR, "pending", "t1.json");
      const dlDir = path.join(process.env.WEBHOOK_STATE_DIR, "dead-letter");
      const dlCount = () => fs.readdirSync(dlDir).filter(f => !f.startsWith("replay-")).length;

      // Attempt 1: transient -> retry_scheduled, 0 dead-letters
      const a1 = await reconcilePending();
      const dlAfter1 = dlCount();

      // Immediate re-run inside backoff window -> backoff, still 0 dead-letters
      const a1Backoff = await reconcilePending();
      const dlAfterBackoff = dlCount();

      // Advance backoff for attempt 2 -> still retry_scheduled, 0 dead-letters
      const m1 = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      m1.next_retry_at = Date.now() - 1;
      fs.writeFileSync(pendingPath, JSON.stringify(m1) + String.fromCharCode(10));
      const a2 = await reconcilePending();
      const dlAfter2 = dlCount();

      // Advance backoff for attempt 3 (reaches MAX_RETRIES=3) -> dead_lettered ONCE + archived replay
      const m2 = JSON.parse(fs.readFileSync(pendingPath, "utf8"));
      m2.next_retry_at = Date.now() - 1;
      fs.writeFileSync(pendingPath, JSON.stringify(m2) + String.fromCharCode(10));
      const a3 = await reconcilePending();
      const dlAfter3 = dlCount();
      const pendingExistsAfter3 = fs.existsSync(pendingPath);

      // Permanent error (permission_denied) -> immediately dead-lettered on attempt 1
      const permPath = path.join(process.env.WEBHOOK_STATE_DIR, "pending", "p1.json");
      fs.writeFileSync(permPath, JSON.stringify({ source: "social", eventId: "p1", slug: "media/mentions/social-p1", contacts: [], request_id: "req-perm" }) + String.fromCharCode(10), { mode: 0o600 });
      const aPerm = await reconcilePending();
      const dlAfterPerm = dlCount();
      const permExistsAfter = fs.existsSync(permPath);

      console.log(JSON.stringify({ a1, dlAfter1, a1Backoff, dlAfterBackoff, a2, dlAfter2, a3, dlAfter3, pendingExistsAfter3, aPerm, dlAfterPerm, permExistsAfter }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.a1[0].status).toBe('retry_scheduled');
    expect(out.dlAfter1).toBe(0);
    expect(out.a1Backoff[0].status).toBe('backoff');
    expect(out.dlAfterBackoff).toBe(0);
    expect(out.a2[0].status).toBe('retry_scheduled');
    expect(out.dlAfter2).toBe(0);
    expect(out.a3[0].status).toBe('dead_lettered');
    expect(out.dlAfter3).toBe(1);
    expect(out.pendingExistsAfter3).toBe(false);
    expect(out.aPerm[0].status).toBe('dead_lettered');
    expect(out.dlAfterPerm).toBe(2);
    expect(out.permExistsAfter).toBe(false);
  });

  test('11d. journaled timeline-add exit 10 & stripped GBRAIN_ACCEPT_PENDING poll write-request without burning retries', () => {
    const dir = makeTmp('gbrain-sec-tl-pending-');
    const commitFlag = join(dir, 'tl-committed');
    const envLeakLog = join(dir, 'env-leak.log');
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
if [ -n "\${GBRAIN_ACCEPT_PENDING:-}" ]; then
  echo "LEAKED_GBRAIN_ACCEPT_PENDING" >> ${JSON.stringify(envLeakLog)}
fi
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}]}'; exit 0 ;;
  timeline-add)
    echo '{"state":"queued","request_id":"req-tl-1"}'
    exit 10 ;;
  write-request)
    if [ -f ${JSON.stringify(commitFlag)} ]; then
      echo '{"state":"committed","request_id":"req-tl-1"}'
    else
      echo '{"state":"queued","request_id":"req-tl-1"}'
    fi
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "tl_pending_1", source: "social", author: "@alice_example", text: "hi", mentions: ["alice@example.com"] }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      // Poll 4 times (> RECONCILE_MAX_RETRIES=3) while timeline write-request is still queued: must NEVER dead-letter!
      const polls = [await reconcilePending(), await reconcilePending(), await reconcilePending(), await reconcilePending()];
      // Now commit the timeline write-request and reconcile once more -> completes!
      fs.writeFileSync(${JSON.stringify(commitFlag)}, "1");
      const finalRes = await reconcilePending();
      console.log(JSON.stringify({ r1, polls, finalRes }));
    `;
    const res = runNode(h.runnerPath, script, { ...h.env, GBRAIN_ACCEPT_PENDING: '1' });
    expect(res.status).toBe(0);
    expect(existsSync(envLeakLog)).toBe(false);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r1.http).toBe(202);
    expect(out.r1.status).toBe('write_pending');
    expect(out.r1.request_id).toBe('req-tl-1');
    for (const p of out.polls) {
      expect(p).toHaveLength(1);
      expect(p[0].status).toBe('write_pending');
      expect(p[0].request_id).toBe('req-tl-1');
    }
    expect(out.finalRes).toHaveLength(1);
    expect(out.finalRes[0].status).toBe('complete');
  });

  test('11e. requeueDeadLetter restores page_written continuation without issuing a duplicate gbrain put', () => {
    const dir = makeTmp('gbrain-sec-requeue-');
    const putCountFile = join(dir, 'put-count');
    const allowSyncFlag = join(dir, 'allow-sync');
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    echo "put" >> ${JSON.stringify(putCountFile)}
    echo '{"ok":true}'
    exit 0 ;;
  sync)
    if [ ! -f ${JSON.stringify(allowSyncFlag)} ]; then
      echo '{"error":"permission_denied"}' >&2
      exit 1
    fi
    echo '{"ok":true}'
    exit 0 ;;
esac
exit 0
`,
    );

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      const { ingest, requeueDeadLetter, reconcilePending } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "requeue_pw_1", source: "social", author: "@a", text: "hi" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      // First ingest: put succeeds (page_written), sync fails permanently -> dead_lettered at page_written stage
      const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      // Operator fixes sync permission, requeues, and runs reconcilePending -> MUST complete without calling put again!
      fs.writeFileSync(${JSON.stringify(allowSyncFlag)}, "1");
      const req = await requeueDeadLetter("social", "requeue_pw_1");
      const rec = await reconcilePending();
      console.log(JSON.stringify({ r1, req, rec }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r1.status).toBe('dead_lettered');
    expect(out.req).toEqual({ status: 'requeued', stage: 'page_written', eventId: 'requeue_pw_1' });
    expect(out.rec).toHaveLength(1);
    expect(out.rec[0].status).toBe('complete');
    const putLines = readFileSync(putCountFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(putLines).toHaveLength(1);
  });

  test('11f. duplicate ingest during write_pending preserves pending replay record on transient write-request poll error', () => {
    const dir = makeTmp('gbrain-sec-wp-poll-');
    const pollOkFlag = join(dir, 'poll-ok');
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    echo '{"request_id":"req-wp-1","state":"queued"}'
    exit 10 ;;
  write-request)
    if [ ! -f ${JSON.stringify(pollOkFlag)} ]; then
      echo 'temporary outage' >&2
      exit 1
    fi
    echo '{"request_id":"req-wp-1","state":"committed"}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "wp_transient_1", source: "social", author: "@a", text: "hi" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      // Duplicate webhook arrives while write-request polling transiently fails
      const r2 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      const pendingCountAfterTransient = fs.readdirSync(path.join(process.env.WEBHOOK_STATE_DIR, "pending")).filter(f => f.endsWith(".json")).length;
      const dlCountAfterTransient = fs.readdirSync(path.join(process.env.WEBHOOK_STATE_DIR, "dead-letter")).length;
      // Now write-request recovers -> reconcilePending finishes delivery
      fs.writeFileSync(${JSON.stringify(pollOkFlag)}, "1");
      const r3 = await reconcilePending();
      console.log(JSON.stringify({ r1, r2, pendingCountAfterTransient, dlCountAfterTransient, r3 }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.r1.status).toBe('write_pending');
    expect(out.r2.http).toBe(503);
    expect(out.r2.status).toBe('retry_pending');
    expect(out.pendingCountAfterTransient).toBe(1);
    expect(out.dlCountAfterTransient).toBe(0);
    expect(out.r3).toHaveLength(1);
    expect(out.r3[0].status).toBe('complete');
  });

  test('11g. requeueDeadLetter resumes write_pending dead-letters via archived markdown, bumps timeline request-id after terminal failure, and refuses missing/corrupt replays', () => {
    // A. write_pending dead-letter -> requeueDeadLetter restores reput_pending from archived markdown -> reconcilePending re-puts & completes
    const dirA = makeTmp('gbrain-sec-wp-requeue-');
    const allowPutCommit = join(dirA, 'allow-commit');
    const hA = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    if [ ! -f ${JSON.stringify(allowPutCommit)} ]; then
      echo '{"request_id":"req-wp-fail","state":"queued"}'
      exit 10
    fi
    echo '{"ok":true}'
    exit 0 ;;
  write-request)
    echo '{"request_id":"req-wp-fail","state":"failed"}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );
    const resA = runNode(
      hA.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        const { ingest, reconcilePending, requeueDeadLetter } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "wp_req_1", source: "social", author: "@a", text: "saved markdown payload" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        const rec1 = await reconcilePending();
        fs.writeFileSync(${JSON.stringify(allowPutCommit)}, "1");
        const req = await requeueDeadLetter("social", "wp_req_1");
        const rec2 = await reconcilePending();
        console.log(JSON.stringify({ r1, rec1, req, rec2 }));
      `,
      hA.env,
    );
    expect(resA.status).toBe(0);
    const outA = JSON.parse(resA.stdout.trim());
    expect(outA.r1.status).toBe('write_pending');
    expect(outA.rec1[0].status).toBe('dead_lettered');
    expect(outA.req).toEqual({ status: 'requeued', stage: 'write_pending', eventId: 'wp_req_1' });
    expect(outA.rec2).toHaveLength(1);
    expect(outA.rec2[0].status).toBe('complete');

    // B. Terminal timeline-add failure -> requeueDeadLetter bumps timeline_attempt -> fresh --request-id admitted on next timeline-add
    const dirB = makeTmp('gbrain-sec-tl-requeue-');
    const tlIdLog = join(dirB, 'tl-ids.log');
    const allowTlCommit = join(dirB, 'allow-tl');
    const hB = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}]}'; exit 0 ;;
  timeline-add)
    while [ $# -gt 0 ]; do
      if [ "$1" = "--request-id" ]; then
        printf '%s\n' "$2" >> ${JSON.stringify(tlIdLog)}
      fi
      shift
    done
    if [ ! -f ${JSON.stringify(allowTlCommit)} ]; then
      echo '{"state":"queued","request_id":"req-tl-fail"}'
      exit 10
    fi
    echo '{"ok":true}'
    exit 0 ;;
  write-request)
    echo '{"state":"failed","request_id":"req-tl-fail"}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );
    const resB = runNode(
      hB.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        const { ingest, reconcilePending, requeueDeadLetter } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "tl_fail_1", source: "social", author: "@a", text: "hi", mentions: ["alice@example.com"] }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        const rec1 = await reconcilePending();
        fs.writeFileSync(${JSON.stringify(allowTlCommit)}, "1");
        const req = await requeueDeadLetter("social", "tl_fail_1");
        const rec2 = await reconcilePending();
        console.log(JSON.stringify({ r1, rec1, req, rec2 }));
      `,
      hB.env,
    );
    expect(resB.status).toBe(0);
    const outB = JSON.parse(resB.stdout.trim());
    expect(outB.r1.status).toBe('write_pending');
    expect(outB.rec1[0].status).toBe('dead_lettered');
    expect(outB.req).toEqual({ status: 'requeued', stage: 'page_written', eventId: 'tl_fail_1' });
    expect(outB.rec2[0].status).toBe('complete');
    const seenTlIds = readFileSync(tlIdLog, 'utf8').trim().split('\n').filter(Boolean);
    expect(seenTlIds).toHaveLength(2);
    expect(seenTlIds[1]).not.toBe(seenTlIds[0]);

    // C. Missing archived replay for page_written: stays blocked before requeue, transitions to awaiting_redelivery
    //    on requeueDeadLetter (without letting reconcilePending falsely complete), and lets a verified signed redelivery
    //    finish timeline-add + sync WITHOUT issuing a duplicate gbrain put!
    const dirC = makeTmp('gbrain-sec-missing-replay-');
    const putCountC = join(dirC, 'put-count');
    const tlCountC = join(dirC, 'tl-count');
    const allowSyncC = join(dirC, 'allow-sync');
    const hC = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    echo "put" >> ${JSON.stringify(putCountC)}
    echo '{"ok":true}'
    exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}]}'; exit 0 ;;
  timeline-add)
    echo "tl" >> ${JSON.stringify(tlCountC)}
    if [ ! -f ${JSON.stringify(allowSyncC)} ]; then
      echo '{"error":"permission_denied"}' >&2
      exit 1
    fi
    echo '{"ok":true}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );
    const resC = runNode(
      hC.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        import path from "node:path";
        const { ingest, reconcilePending, requeueDeadLetter } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "missing_replay_1", source: "social", author: "@a", text: "hi", mentions: ["alice@example.com"] }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        // Before operator requeue, redelivery is still refused
        const rBefore = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        // Delete archived replay files from replay/
        const replayDir = path.join(process.env.WEBHOOK_STATE_DIR, "replay");
        for (const f of fs.readdirSync(replayDir).filter(x => x.startsWith("replay-"))) fs.rmSync(path.join(replayDir, f));
        const req = await requeueDeadLetter("social", "missing_replay_1");
        const rec = await reconcilePending();
        // Now operator fixes timeline permission and provider sends verified signed redelivery -> completes WITHOUT second put!
        fs.writeFileSync(${JSON.stringify(allowSyncC)}, "1");
        const r2 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        console.log(JSON.stringify({ r1, rBefore, req, rec, r2 }));
      `,
      hC.env,
    );
    expect(resC.status).toBe(0);
    const outC = JSON.parse(resC.stdout.trim());
    expect(outC.r1.status).toBe('dead_lettered');
    expect(outC.rBefore.status).toBe('dead_lettered');
    expect(outC.req).toEqual({ status: 'replay_missing_needs_redelivery', stage: 'page_written', eventId: 'missing_replay_1' });
    expect(outC.rec).toEqual([]);
    expect(outC.r2.status).toBe('complete');
    expect(readFileSync(putCountC, 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(1);
    expect(readFileSync(tlCountC, 'utf8').trim().split('\n').filter(Boolean)).toHaveLength(2);
  });

  test('11h. reconcilePending locks before reading pending file so concurrent reconcilers never act on stale reput_pending snapshots', async () => {
    const dir = makeTmp('gbrain-sec-reconcile-lock-');
    const wrPollLog = join(dir, 'wr-polls.log');
    const h = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    sleep 0.25
    echo '{"request_id":"req-fresh-99","state":"queued"}'
    exit 10 ;;
  write-request)
    printf '%s\n' "$2" >> ${JSON.stringify(wrPollLog)}
    if [ "$2" != "req-fresh-99" ]; then
      echo 'wrong request id' >&2
      exit 1
    fi
    echo '{"request_id":"req-fresh-99","state":"queued"}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
    );
    // Seed a canonical pending/<key>.json in reput_pending state
    const key = createHash('sha256').update('social:conc_rec_1').digest('hex');
    const pendingPath = join(h.state, 'pending', `${key}.json`);
    mkdirSync(dirname(pendingPath), { recursive: true });
    writeFileSync(
      pendingPath,
      JSON.stringify({
        source: 'social',
        eventId: 'conc_rec_1',
        slug: 'media/mentions/social-conc-rec-1',
        contacts: [],
        markdown: '# Fresh payload\n',
        request_id: null,
        status: 'reput_pending',
        retry_count: 0,
        next_retry_at: 0,
      }) + '\n',
      { mode: 0o600 },
    );

    // Run 4 concurrent reconcilers against the same reput_pending file
    const workerCode = `
      const { reconcilePending } = await import(process.env.RUNNER_URL);
      console.log(JSON.stringify(await reconcilePending()));
    `;
    const procs = Array.from({ length: 4 }, () =>
      Bun.spawn(['node', '--input-type=module', '-e', workerCode], {
        env: { ...h.env, RUNNER_URL: pathToFileURL(h.runnerPath).href },
        stdout: 'pipe',
        stderr: 'pipe',
      }),
    );
    await Promise.all(
      procs.map(async (p) => {
        const [stderr, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
        expect(code).toBe(0);
        expect(stderr).toBe('');
      }),
    );

    // Pending record MUST retain request_id: "req-fresh-99" (never overwritten with null by a stale snapshot),
    // and any write-request poll MUST only ever have polled "req-fresh-99" (never "null")!
    const saved = JSON.parse(readFileSync(pendingPath, 'utf8'));
    expect(saved.status).toBe('write_pending');
    expect(saved.request_id).toBe('req-fresh-99');
    if (existsSync(wrPollLog)) {
      const polled = readFileSync(wrPollLog, 'utf8').trim().split('\n').filter(Boolean);
      for (const id of polled) expect(id).toBe('req-fresh-99');
    }

    // Also prove lock-before-read deterministically: holding locks/<key>.lock MUST prevent reconcilePending
    // from reading or quarantining pending/<key>.json even if its contents are momentarily invalid!
    const key2 = createHash('sha256').update('social:conc_rec_2').digest('hex');
    const pendingPath2 = join(h.state, 'pending', `${key2}.json`);
    const lockPath2 = join(h.state, 'locks', `${key2}.lock`);
    mkdirSync(dirname(lockPath2), { recursive: true });
    writeFileSync(pendingPath2, '{partial-write-in-progress', { mode: 0o600 });
    writeFileSync(lockPath2, '999999:active-owner', { mode: 0o600 });
    const resLocked = runNode(h.runnerPath, workerCode, h.env);
    expect(resLocked.status).toBe(0);
    // File MUST remain untouched in pending/ (NOT quarantined as corrupt while locked!)
    expect(existsSync(pendingPath2)).toBe(true);
    expect(readFileSync(pendingPath2, 'utf8')).toBe('{partial-write-in-progress');
  });

  test('11i. autopilot mode uses synchronous sync --no-pull, transient replay read errors preserve dead-lettered state, and stale guard deadline is bounded', () => {
    // A. GBRAIN_AUTOPILOT_LIVE=1 MUST invoke synchronous sync --source <id> --no-pull (never fire-and-forget sync trigger)
    const dirA = makeTmp('gbrain-sec-autopilot-sync-');
    const syncLog = join(dirA, 'sync.log');
    const hA = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  sync)
    printf '%s\n' "$*" >> ${JSON.stringify(syncLog)}
    echo '{"ok":true}'
    exit 0 ;;
esac
exit 0
`,
    );
    const resA = runNode(
      hA.runnerPath,
      `
        import crypto from "node:crypto";
        const { ingest } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "ap_sync_1", source: "social", author: "@a", text: "hi" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        console.log(JSON.stringify(await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig })));
      `,
      { ...hA.env, GBRAIN_AUTOPILOT_LIVE: '1', GBRAIN_SYNC_SOURCE: 'src-a' },
    );
    expect(resA.status).toBe(0);
    expect(JSON.parse(resA.stdout.trim()).status).toBe('complete');
    const syncCalls = readFileSync(syncLog, 'utf8').trim().split('\n');
    expect(syncCalls).toEqual(['sync --source src-a --no-pull --json']);

    // B. Transient FS read error (EISDIR) on archived replay leaves ledger dead_lettered with replay_path intact
    const hB = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  sync) echo '{"error":"permission_denied"}' >&2; exit 1 ;;
esac
exit 0
`,
    );
    const resB = runNode(
      hB.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        import path from "node:path";
        const { ingest, requeueDeadLetter } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "replay_eisdir_1", source: "social", author: "@a", text: "hi" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        const replayDir = path.join(process.env.WEBHOOK_STATE_DIR, "replay");
        const rp = path.join(replayDir, fs.readdirSync(replayDir).find(f => f.startsWith("replay-")));
        const orig = fs.readFileSync(rp, "utf8");
        // Replace replay file with a directory to trigger deterministic EISDIR even as uid 0
        fs.rmSync(rp);
        fs.mkdirSync(rp);
        const rTransient = await requeueDeadLetter("social", "replay_eisdir_1");
        // Restore intact replay -> subsequent requeueDeadLetter MUST still succeed!
        fs.rmSync(rp, { recursive: true });
        fs.writeFileSync(rp, orig, { mode: 0o600 });
        const rRecovered = await requeueDeadLetter("social", "replay_eisdir_1");
        console.log(JSON.stringify({ rTransient, rRecovered }));
      `,
      hB.env,
    );
    expect(resB.status).toBe(0);
    const outB = JSON.parse(resB.stdout.trim());
    expect(outB.rTransient).toEqual({ status: 'retry_pending', error_code: 'replay_read_error', stage: 'page_written', eventId: 'replay_eisdir_1' });
    expect(outB.rRecovered).toEqual({ status: 'requeued', stage: 'page_written', eventId: 'replay_eisdir_1' });
  });

  test('11j. sync exit-0 resumable stays pending, dead-letter stays metadata-only in BASE/replay without page_written markdown, and corrupt pending quarantine updates source ledger', () => {
    // A. Exit-0 resumable/partial sync (e.g., drain_lease_held) MUST NOT mark complete
    const dirA = makeTmp('gbrain-sec-sync-resumable-');
    const convergedFlag = join(dirA, 'converged');
    const hA = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  sync)
    if [ ! -f ${JSON.stringify(convergedFlag)} ]; then
      echo '{"status":"partial","outcome":"resumable","reason":"drain_lease_held"}'
      exit 0
    fi
    echo '{"status":"synced","outcome":"synced"}'
    exit 0 ;;
esac
exit 0
`,
    );
    const resA = runNode(
      hA.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        import path from "node:path";
        const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "sync_resumable_1", source: "social", author: "@a", text: "hi" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        const r1 = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        const pendingCount = fs.readdirSync(path.join(process.env.WEBHOOK_STATE_DIR, "pending")).filter(f => f.endsWith(".json")).length;
        fs.writeFileSync(${JSON.stringify(convergedFlag)}, "1");
        const r2 = await reconcilePending();
        console.log(JSON.stringify({ r1, pendingCount, r2 }));
      `,
      hA.env,
    );
    expect(resA.status).toBe(0);
    const outA = JSON.parse(resA.stdout.trim());
    expect(outA.r1.status).toBe('retry_pending');
    expect(outA.pendingCount).toBe(1);
    expect(outA.r2[0]?.status).toBe('complete');

    // B. Timeline pending + archiveReplay keeps dead-letter/ metadata-only (replays in BASE/replay/, zero markdown once page_written)
    const hB = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}]}'; exit 0 ;;
  timeline-add) echo '{"state":"queued","request_id":"req-tl-body"}'; exit 10 ;;
  write-request) echo '{"state":"failed","request_id":"req-tl-body"}'; exit 0 ;;
esac
exit 0
`,
    );
    const resB = runNode(
      hB.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        import path from "node:path";
        const { ingest, reconcilePending } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "tl_body_1", source: "social", author: "@a", text: "PRIVATE_SMS_BODY_999", mentions: ["alice@example.com"] }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        await reconcilePending();
        const dlDir = path.join(process.env.WEBHOOK_STATE_DIR, "dead-letter");
        const dlFiles = fs.readdirSync(dlDir);
        const dlContents = dlFiles.map(f => fs.readFileSync(path.join(dlDir, f), "utf8")).join(String.fromCharCode(10));
        const replayDir = path.join(process.env.WEBHOOK_STATE_DIR, "replay");
        const replayFiles = fs.existsSync(replayDir) ? fs.readdirSync(replayDir) : [];
        const replayContents = replayFiles.map(f => fs.readFileSync(path.join(replayDir, f), "utf8")).join(String.fromCharCode(10));
        console.log(JSON.stringify({ dlFiles, dlHasBody: dlContents.includes("PRIVATE_SMS_BODY_999"), replayCount: replayFiles.length, replayHasBody: replayContents.includes("PRIVATE_SMS_BODY_999") }));
      `,
      hB.env,
    );
    expect(resB.status).toBe(0);
    const outB = JSON.parse(resB.stdout.trim());
    expect(outB.dlFiles.some((f: string) => f.startsWith('replay-'))).toBe(false);
    expect(outB.dlHasBody).toBe(false);
    expect(outB.replayCount).toBe(1);
    expect(outB.replayHasBody).toBe(false);

    // C. Corrupt pending/<eventKey>.json quarantine updates source ledger to dead_lettered so requeueDeadLetter works
    const hC = setupRunnerHarness(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"request_id":"req-corrupt-1","state":"queued"}'; exit 10 ;;
esac
exit 0
`,
    );
    const resC = runNode(
      hC.runnerPath,
      `
        import crypto from "node:crypto";
        import fs from "node:fs";
        import path from "node:path";
        const { ingest, reconcilePending, requeueDeadLetter } = await import(process.env.RUNNER_URL);
        const raw = Buffer.from(JSON.stringify({ event_id: "corrupt_wp_1", source: "social", author: "@a", text: "hi" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        const key = crypto.createHash("sha256").update("social:corrupt_wp_1").digest("hex");
        fs.writeFileSync(path.join(process.env.WEBHOOK_STATE_DIR, "pending", key + ".json"), "{corrupt-disk-write", { mode: 0o600 });
        const rec = await reconcilePending();
        const req = await requeueDeadLetter("social", "corrupt_wp_1");
        console.log(JSON.stringify({ rec, req }));
      `,
      hC.env,
    );
    expect(resC.status).toBe(0);
    const outC = JSON.parse(resC.stdout.trim());
    expect(outC.rec[0]?.status).toBe('dead_lettered');
    expect(outC.req).toEqual({ status: 'replay_missing_needs_redelivery', stage: 'write_pending', eventId: 'corrupt_wp_1' });
  });
});

describe('8. cold-start/hardening.md: Claude chat_messages export & fail-loud schema check (MEDIUM)', () => {
  test('parses Claude chat_messages alongside messages/mapping and fails loudly on unrecognized schemas', () => {
    const p5Bash = fenceContaining('skills/cold-start/hardening.md', 'def extract_turns(c):');
    const py = extractPythonHeredoc(p5Bash);
    const dir = makeTmp('gbrain-sec-cs-conv-');

    // A. Claude export using uuid, name, and chat_messages (both content blocks and text)
    const claudeExport = [
      {
        uuid: 'claude-conv-1',
        name: 'Architecture discussion',
        chat_messages: [
          { sender: 'human', text: '', content: [{ type: 'text', text: 'Turn 1 question' }] },
          { sender: 'assistant', text: '', content: [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: 'Turn 2 answer' }] },
          { sender: 'human', text: 'Turn 3 followup' },
          { sender: 'assistant', text: 'Turn 4 reply' },
          { sender: 'human', text: 'Turn 5 check' },
          { sender: 'assistant', text: 'Turn 6 conclusion' },
        ],
      },
    ];
    const claudeFile = writeFile(dir, 'claude.json', JSON.stringify(claudeExport));
    const emitClaude = join(dir, 'claude.jsonl');
    const rClaude = spawnSync('python3', ['-c', py, claudeFile, '--emit', emitClaude], { encoding: 'utf8' });
    expect(rClaude.status).toBe(0);
    const summary = JSON.parse(rClaude.stdout);
    expect(summary.total_threads).toBe(1);
    expect(summary.substantive_6plus_turns).toBe(1);
    const emitted = JSON.parse(readFileSync(emitClaude, 'utf8').trim());
    expect(emitted.id).toBe('claude-conv-1');
    expect(emitted.title).toBe('Architecture discussion');
    expect(emitted.turn_count).toBe(6);
    expect(emitted.turns[0]).toEqual({ role: 'user', text: 'Turn 1 question' });
    expect(emitted.turns[1]).toEqual({ role: 'assistant', text: 'Turn 2 answer' });

    // B. Unrecognized schema -> MUST fail loudly (non-zero exit), never silently emit 0 turns
    const unknownFile = writeFile(dir, 'unknown.json', JSON.stringify([{ history_items: [{ speaker: 'me', body: 'hi' }] }]));
    const rUnknown = spawnSync('python3', ['-c', py, unknownFile], { encoding: 'utf8' });
    expect(rUnknown.status).not.toBe(0);
    expect(rUnknown.stderr.toLowerCase()).toMatch(/unrecognized|unsupported|schema/);
  });
});

describe('9. cold-start/hardening.md: ICS STATUS:CANCELLED and RECURRENCE-ID reconciliation (MEDIUM)', () => {
  test('skips STATUS:CANCELLED events and reconciles RECURRENCE-ID moved/cancelled overrides by UID', () => {
    const p3Bash = fenceContaining('skills/cold-start/hardening.md', 'def expand_dates(');
    const py = extractPythonHeredoc(p3Bash);
    const dir = makeTmp('gbrain-sec-cs-ics-');

    // Use dates strictly inside [now-90d, now] relative to current UTC clock
    const now = new Date();
    const fmt = (daysAgo: number) => {
      const d = new Date(now.getTime() - daysAgo * 86400_000);
      return d.toISOString().slice(0, 10).replace(/-/g, '');
    };
    const dCancelledStandalone = fmt(5);
    const dSeriesStart = fmt(21); // occurrence 1
    const dSeriesOcc2 = fmt(14);  // occurrence 2 -> MOVED to fmt(13)
    const dSeriesMovedTo = fmt(13);
    const dSeriesOcc3 = fmt(7);   // occurrence 3 -> CANCELLED via RECURRENCE-ID

    // Put the moved override BEFORE the master VEVENT to verify order-independence
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:standalone-cancelled@example.com',
      `DTSTART:${dCancelledStandalone}T150000Z`,
      'STATUS:CANCELLED',
      'SUMMARY:Cancelled 1:1',
      'ATTENDEE:mailto:alice@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly-standup@example.com',
      `RECURRENCE-ID:${dSeriesOcc2}T100000Z`,
      `DTSTART:${dSeriesMovedTo}T160000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Moved Standup',
      'ATTENDEE:mailto:bob@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly-standup@example.com',
      `DTSTART:${dSeriesStart}T100000Z`,
      'RRULE:FREQ=WEEKLY;COUNT=3',
      'STATUS:CONFIRMED',
      'SUMMARY:Weekly Standup',
      'ATTENDEE:mailto:alice@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:weekly-standup@example.com',
      `RECURRENCE-ID:${dSeriesOcc3}T100000Z`,
      'STATUS:CANCELLED',
      'SUMMARY:Weekly Standup',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';

    const icsFile = writeFile(dir, 'cal.ics', ics);
    const emitFile = join(dir, 'cal.jsonl');
    const res = spawnSync('python3', ['-c', py, icsFile, '--emit', emitFile], { encoding: 'utf8' });
    expect(res.status).toBe(0);

    const rows = readFileSync(emitFile, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const pairs = rows.map((r) => `${r.date}:${r.title}`).sort();
    expect(pairs).toEqual([`${dSeriesStart}:Weekly Standup`, `${dSeriesMovedTo}:Moved Standup`].sort());

    // Also test RECURRENCE-ID;RANGE=THISANDFUTURE: truncates all occurrences >= recurrence_id
    const dTaf1 = fmt(28);
    const dTaf2 = fmt(21); // THISANDFUTURE starts here -> moved to dTafMoved; dTaf3 (fmt(14)) & dTaf4 (fmt(7)) superseded
    const dTafMoved = fmt(20);
    const icsTaf = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:taf-series@example.com',
      `DTSTART:${dTaf1}T100000Z`,
      'RRULE:FREQ=WEEKLY;COUNT=4',
      'STATUS:CONFIRMED',
      'SUMMARY:Old Series',
      'ATTENDEE:mailto:alice@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:taf-series@example.com',
      `RECURRENCE-ID;RANGE=THISANDFUTURE:${dTaf2}T100000Z`,
      `DTSTART:${dTafMoved}T110000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Split Series',
      'ATTENDEE:mailto:alice@example.com',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const tafFile = writeFile(dir, 'taf.ics', icsTaf);
    const tafEmit = join(dir, 'taf.jsonl');
    const rTaf = spawnSync('python3', ['-c', py, tafFile, '--emit', tafEmit], { encoding: 'utf8' });
    expect(rTaf.status).toBe(0);
    const tafRows = readFileSync(tafEmit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(tafRows.map((r) => `${r.date}:${r.title}`).sort()).toEqual([`${dTaf1}:Old Series`, `${dTafMoved}:Split Series`].sort());

    // Superseded THISANDFUTURE override (SEQUENCE:0) beaten by a single-instance override (SEQUENCE:1)
    // MUST NOT truncate subsequent master occurrences!
    const dTaf3 = fmt(14);
    const dTaf4 = fmt(7);
    const icsSuperseded = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:superseded-taf@example.com',
      `DTSTART:${dTaf1}T100000Z`,
      'RRULE:FREQ=WEEKLY;COUNT=4',
      'STATUS:CONFIRMED',
      'SUMMARY:Master Series',
      'ATTENDEE:mailto:alice@example.com',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:superseded-taf@example.com',
      `RECURRENCE-ID;RANGE=THISANDFUTURE:${dTaf2}T100000Z`,
      'SEQUENCE:0',
      `DTSTART:${dTafMoved}T110000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Losing Range Edit',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:superseded-taf@example.com',
      `RECURRENCE-ID:${dTaf2}T100000Z`,
      'SEQUENCE:1',
      `DTSTART:${dTafMoved}T120000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Winning Single Edit',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const supFile = writeFile(dir, 'sup.ics', icsSuperseded);
    const supEmit = join(dir, 'sup.jsonl');
    const rSup = spawnSync('python3', ['-c', py, supFile, '--emit', supEmit], { encoding: 'utf8' });
    expect(rSup.status).toBe(0);
    const supRows = readFileSync(supEmit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(supRows.map((r) => `${r.date}:${r.title}`).sort()).toEqual(
      [`${dTaf1}:Master Series`, `${dTafMoved}:Winning Single Edit`, `${dTaf3}:Master Series`, `${dTaf4}:Master Series`].sort(),
    );

    // Two detached RECURRENCE-ID overrides on the same date at different times stay distinct
    const icsSameDay = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:same-day@example.com',
      `RECURRENCE-ID:${dTaf2}T090000Z`,
      `DTSTART:${dTaf2}T090000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Morning Session',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:same-day@example.com',
      `RECURRENCE-ID:${dTaf2}T140000Z`,
      `DTSTART:${dTaf2}T140000Z`,
      'STATUS:CONFIRMED',
      'SUMMARY:Afternoon Session',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const sdFile = writeFile(dir, 'sameday.ics', icsSameDay);
    const sdEmit = join(dir, 'sameday.jsonl');
    const rSd = spawnSync('python3', ['-c', py, sdFile, '--emit', sdEmit], { encoding: 'utf8' });
    expect(rSd.status).toBe(0);
    const sdRows = readFileSync(sdEmit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(sdRows.map((r) => r.title).sort()).toEqual(['Afternoon Session', 'Morning Session']);
  });
});

describe('10. brain-pdf/SKILL.md: preserve checklist indicators instead of stripping U+2610/U+2611/U+2612 (MEDIUM)', () => {
  test('maps checklist glyphs to ASCII [x] / [ ] before stripping residual pictographs', () => {
    const invBash = fenceContaining('skills/brain-pdf/SKILL.md', 'sanitized.md');
    const py = extractPythonHeredoc(invBash);
    const dir = makeTmp('gbrain-sec-pdf-');
    const inFile = writeFile(
      dir,
      'clean.md',
      '# Launch Checklist\n\n- \u2611 Approved spec\n- \u2610 Pending sign-off\n- \u2612 Closed item\n- \u2611\uFE0F Variant check\n\u{1F680} Rocket \u65E5\u672C\u8A9E \u{1D465}\u00B2\n',
    );
    const outFile = join(dir, 'sanitized.md');

    const res = spawnSync('python3', ['-c', py, inFile, outFile], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const out = readFileSync(outFile, 'utf8');
    expect(out).toContain('- [x] Approved spec');
    expect(out).toContain('- [ ] Pending sign-off');
    expect(out).toContain('- [x] Closed item');
    expect(out).toContain('- [x] Variant check');
    expect(out).not.toContain('\u{1F680}');
    expect(out).toContain('\u65E5\u672C\u8A9E');
    expect(out).toContain('\u{1D465}\u00B2');
  });
});

// Complements test/locked-skills-bm25f-prefix.test.ts (canonical 20-skill #11257 BM25F
// calibration guard, which hashes normalized frontmatter + body[0..4096)) by also pinning raw
// UTF-8 bytes [0, 4096) for the 3 SKILL.md files edited past byte 4,096 and the 2 companion-only
// SKILL.md files (webhook-transforms, cold-start) that must remain untouched.
describe('Hard invariant: zero raw [0, 4096) byte drift on the 5 locked SKILL.md skills in this wave', () => {
  const PINNED_RAW_4096_SHA256: Record<string, { len: number; sha256: string }> = {
    'skills/company-brainify/SKILL.md': { len: 4096, sha256: '09ced71e33673b2c8f92f05340e5f6cb6dcd549cf1dc3813e1b66369a6891ded' },
    'skills/article-enrichment/SKILL.md': { len: 4096, sha256: '483211fc1fdbb2b96c05172ea3c47003e1a7b43a3e23946f731b997fa591949b' },
    'skills/brain-pdf/SKILL.md': { len: 4096, sha256: 'f6c09ab13ccc7bd69b483444008639e01834685a241714faa6db408df00e6673' },
    'skills/webhook-transforms/SKILL.md': { len: 3197, sha256: '41dd76d245a4fde09eec06beac52cc49f588564cd35445c2679e774a4b620393' },
    'skills/cold-start/SKILL.md': { len: 4096, sha256: 'efadcd96d0da2a82194a3a423305acc60d0e53e19327599bb0f169074f79abb7' },
  };

  test('first 4,096 raw UTF-8 bytes of all 5 locked SKILL.md files match pinned v0.60.826.0 prefix byte-for-byte', () => {
    for (const [rel, pin] of Object.entries(PINNED_RAW_4096_SHA256)) {
      const current = readFileSync(join(ROOT, rel));
      const slice = current.subarray(0, Math.min(4096, current.length));
      expect(slice.length).toBe(pin.len);
      expect(createHash('sha256').update(slice).digest('hex')).toBe(pin.sha256);
    }
  });
});
