/**
 * GST-3507 / GST-5707: company-brainify's team export, Run Setup, and history purge.
 *
 * The skill is Markdown an agent follows literally, so its code blocks are the code. Protects:
 * - Run Setup persists env.sh with safe quoting (no unquoted heredoc expansion of $1 or
 *   TEAM_BRAIN_HOME/SHARED_REPO_URL clobbering across fresh shells), norm_url canonicalization,
 *   and working hash_one/verify_manifest helpers under set -euo pipefail.
 * - Staging copies hold ONLY $EXPORT_LIST (scope-list files, each given the per-file read),
 *   never whole folders, and Phase 5 Path A refuses unread files, personal-origin URLs,
 *   non-empty remotes, and failed git ls-remote lookups.
 * - Phase 4 greps look for personal data across every scanned folder (including daily/).
 * - HISTORY-PURGE.md Step 1 makes zero remote writes, creates a verified mirror backup,
 *   captures BOTH top-level directories and root-level files (NF==1), and aborts if the
 *   shared remote moved ahead of the reviewed $SOURCE_REV.
 * - HISTORY-PURGE.md Step 3 pushes every branch and tag in one atomic push with
 *   --force-with-lease on every Step 1 ref so a teammate push during the confirmation card
 *   refuses atomically, missing unmarked refs abort, and late-added branches abort.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { withoutLoadSentence } from './helpers/plugin-skill-copy.ts';

const ROOT = join(import.meta.dir, '..');
const SKILL = 'skills/company-brainify/SKILL.md';
const PURGE = 'skills/company-brainify/HISTORY-PURGE.md';
const skillText = readFileSync(join(ROOT, SKILL), 'utf8');
const purgeText = existsSync(join(ROOT, PURGE)) ? readFileSync(join(ROOT, PURGE), 'utf8') : '';
const text = `${skillText}\n${purgeText}`;

/** Every fenced code block in SKILL.md + HISTORY-PURGE.md, with fence indentation removed. */
function fences(): string[] {
  const blocks: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i].match(/^( *)```/);
    if (!open) continue;
    const indent = open[1].length;
    const body: string[] = [];
    for (i++; i < lines.length && !/^ *```\s*$/.test(lines[i]); i++) body.push(lines[i].slice(indent));
    blocks.push(body.join('\n'));
  }
  return blocks;
}

function fenceContaining(needle: string): string {
  const found = fences().filter(b => b.includes(needle));
  expect(found).toHaveLength(1);
  return found[0];
}

const scratch: string[] = [];
afterEach(() => { for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true }); });
function tmp(): string { const d = mkdtempSync(join(tmpdir(), 'gbrain-brainify-')); scratch.push(d); return d; }
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function write(root: string, path: string, body: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), body);
}
function bash(script: string, cwd: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}
function user(repo: string): void {
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
}

/** Create a fake gbrain shim that resolves sync.repo_path per GBRAIN_HOME and handles git commit-push --push-only. */
function makeFakeGbrain(dir: string, repoByHome: Record<string, string>): string {
  const bin = join(dir, 'bin');
  mkdirSync(bin, { recursive: true });
  const cases = Object.entries(repoByHome)
    .map(([home, repo]) => `      "${home}") printf '%s\\n' "${repo}" ;;`)
    .join('\n');
  const shim = join(bin, 'gbrain');
  writeFileSync(shim, [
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
  ].join('\n') + '\n');
  chmodSync(shim, 0o755);
  return `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
}

describe('company-brainify Run Setup & fresh-shell env persistence', () => {
  test('Run Setup writes 0600 env.sh, preserves caller-exported TEAM_BRAIN_HOME across fresh shells, and runs norm_url/hash_one/verify_manifest under set -euo pipefail', () => {
    const dir = tmp();
    const personal = join(dir, 'personal');
    const personalHome = join(dir, 'personal-home');
    mkdirSync(personalHome, { recursive: true });
    write(personal, 'people/alice-example.md', 'Staff engineer.\n');
    git(dir, 'init', '-q', '-b', 'main', personal); user(personal);
    git(personal, 'add', '.'); git(personal, 'commit', '-q', '-m', 'init');
    git(personal, 'remote', 'add', 'origin', 'git@github.com:example-org/personal-brain.git');

    const pathEnv = makeFakeGbrain(dir, { [personalHome]: personal });
    const setupBlock = fenceContaining('SENSITIVE_RE=');
    const run = bash(setupBlock, dir, {
      PATH: pathEnv,
      GBRAIN_HOME: personalHome,
      MODE: 'new-export',
      COMPANY_SLUG: 'acme-example',
    });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);

    expect(existsSync(join(personalHome, '.gbrain', 'backups', 'brainify-current.env'))).toBe(false);
    const runEnv = run.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)?.[1] ?? '';
    expect(runEnv).not.toBe('');
    expect(existsSync(runEnv)).toBe(true);
    expect(statSync(runEnv).mode & 0o777).toBe(0o600);

    // Fresh shell with TEAM_BRAIN_HOME unset: must bind cleanly to empty string under set -euo pipefail
    const freshUnset = bash(
      `set -euo pipefail
unset TEAM_BRAIN_HOME SHARED_REPO_URL
source "$BRAINIFY_RUN_ENV"
printf 'TBH=[%s]\\n' "$TEAM_BRAIN_HOME"
printf 'URL=[%s]\\n' "$SHARED_REPO_URL"
[ "$(norm_url 'git@github.com:Example-Org/Repo.git')" = "$(norm_url 'https://github.com/example-org/repo/')" ]
[ "$(norm_url 'ssh://git@github.com/Example-Org/Repo.git')" = "$(norm_url 'https://github.com/example-org/repo')" ]
[ "$(norm_url 'ssh://git@github.com:22/Example-Org/Repo.git')" = "$(norm_url 'https://github.com/example-org/repo')" ]
[ "$(norm_url 'ssh://github.com/Example-Org/Repo')" = "$(norm_url 'https://github.com/example-org/repo')" ]
printf 'hello\\n' > "$STAGING/a.md"
(cd "$STAGING" && hash_one a.md > "$REVIEW_MANIFEST" && verify_manifest "$REVIEW_MANIFEST")
echo "OK"`,
      dir,
      { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv },
    );
    expect(freshUnset.stderr).toBe('');
    expect(freshUnset.status).toBe(0);
    expect(freshUnset.stdout).toContain('TBH=[]');
    expect(freshUnset.stdout).toContain('URL=[]');
    expect(freshUnset.stdout).toContain('OK');

    // Fresh shell with caller-exported TEAM_BRAIN_HOME: sourcing env.sh must NOT clobber it
    const freshSet = bash(
      `set -euo pipefail
export TEAM_BRAIN_HOME="/custom/team home"
export SHARED_REPO_URL="https://github.com/acme-example/team-brain.git"
source "$BRAINIFY_RUN_ENV"
printf 'TBH=[%s]\\nURL=[%s]\\n' "$TEAM_BRAIN_HOME" "$SHARED_REPO_URL"`,
      dir,
      { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv },
    );
    expect(freshSet.stderr).toBe('');
    expect(freshSet.status).toBe(0);
    expect(freshSet.stdout).toContain('TBH=[/custom/team home]');
    expect(freshSet.stdout).toContain('URL=[https://github.com/acme-example/team-brain.git]');
  });
});

describe('company-brainify export: only files that got the read ship', () => {
  test('the staging copy holds the export list and nothing else from the scanned folders', () => {
    const stageBlock = fenceContaining('--files-from="$EXPORT_LIST"');
    expect(stageBlock).not.toContain('rsync -a "$d/"');

    const dir = tmp();
    const brain = join(dir, 'brain');
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    write(brain, 'people/alice-example.md', 'Staff engineer.\n');
    write(brain, 'people/family-member-example.md', 'Private.\n');
    write(brain, 'daily/2026-01-02.md', 'Private day.\n');
    write(brain, 'meetings/staff-sync.md', 'Payments review.\n');
    write(brain, 'conversations/chat.md', 'Never ships.\n');
    git(dir, 'init', '-q', '-b', 'main', brain); user(brain);
    git(brain, 'add', '.'); git(brain, 'commit', '-q', '-m', 'init');

    const pathEnv = makeFakeGbrain(dir, { [home]: brain });
    const setupRun = bash(fenceContaining('SENSITIVE_RE='), dir, { PATH: pathEnv, GBRAIN_HOME: home, MODE: 'new-export', COMPANY_SLUG: 'acme-example' });
    expect(setupRun.status).toBe(0);
    const runEnv = setupRun.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)![1];

    const writeScope = bash(
      `set -euo pipefail
source "$BRAINIFY_RUN_ENV"
printf 'people/alice-example.md\\nmeetings/staff-sync.md\\nconversations/chat.md\\n' > "$SCOPE_FILE"
echo "STAGING=$STAGING"
echo "EXPORT_LIST=$EXPORT_LIST"`,
      dir,
      { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv },
    );
    expect(writeScope.status).toBe(0);
    const staging = writeScope.stdout.match(/STAGING=(.*)/)![1];
    const exportList = writeScope.stdout.match(/EXPORT_LIST=(.*)/)![1];

    const run = bash(stageBlock, brain, { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv });
    expect(run.stderr).toBe('');
    expect(run.status).toBe(0);
    const shipped = execFileSync('find', ['.', '-type', 'f'], { cwd: staging, encoding: 'utf8' }).trim().split('\n').sort();
    expect(shipped).toEqual(['./meetings/staff-sync.md', './people/alice-example.md']);
    expect(readFileSync(exportList, 'utf8')).toBe('meetings/staff-sync.md\npeople/alice-example.md\n');
  });

  test('the export commit refuses files off the export list, personal origins, failed ls-remote, and non-empty remotes', () => {
    const pathA = fenceContaining('Initial import — sanitized team brain');
    expect(pathA).toContain('comm -23 - "$EXPORT_LIST"');
    expect(pathA).toContain('verify_manifest "$REVIEW_MANIFEST"');
    expect(pathA).not.toMatch(/git add -A &&/);
    expect(text).not.toContain("holds nothing the pass didn't read");

    const dir = tmp();
    const personal = join(dir, 'personal');
    const home = join(dir, 'home');
    const emptyRemote = join(dir, 'team-empty.git');
    const nonEmptyRemote = join(dir, 'team-used.git');
    mkdirSync(home, { recursive: true });
    write(personal, 'people/alice-example.md', 'Staff engineer.\n');
    git(dir, 'init', '-q', '-b', 'main', personal); user(personal);
    git(personal, 'add', '.'); git(personal, 'commit', '-q', '-m', 'init');
    git(personal, 'remote', 'add', 'origin', 'git@git.example.com:example-org/personal.git');
    git(dir, 'init', '--bare', '-q', '-b', 'main', emptyRemote);
    git(dir, 'init', '--bare', '-q', '-b', 'main', nonEmptyRemote);
    git(personal, 'push', '-q', nonEmptyRemote, 'main');

    const pathEnv = makeFakeGbrain(dir, { [home]: personal });
    const setupRun = bash(fenceContaining('SENSITIVE_RE='), dir, { PATH: pathEnv, GBRAIN_HOME: home, MODE: 'new-export', COMPANY_SLUG: 'acme-example' });
    expect(setupRun.status).toBe(0);
    const runEnv = setupRun.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)![1];

    const prep = bash(
      `set -euo pipefail
source "$BRAINIFY_RUN_ENV"
printf 'people/alice-example.md\\n' > "$SCOPE_FILE"`,
      dir,
      { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv },
    );
    expect(prep.status).toBe(0);
    expect(bash(fenceContaining('--files-from="$EXPORT_LIST"'), personal, { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);
    const hashRun = bash(fenceContaining('hash_one "$f" >> "$REVIEW_MANIFEST"'), personal, { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv });
    expect(hashRun.status).toBe(0);
    const manifestSha = hashRun.stdout.match(/MANIFEST_SHA256=([0-9a-f]{64})/)![1];

    // 1. Same remote as personal origin (HTTPS vs SSH casing variant) -> ABORT
    const personalHttps = 'https://git.example.com/EXAMPLE-ORG/personal/';
    const sameOrigin = bash(pathA, dir, {
      PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv,
      APPROVED_RUN_ENV: runEnv, APPROVED_MANIFEST_SHA256: manifestSha,
      APPROVED_TEAM_REPO_URL: personalHttps, TEAM_REPO_URL: personalHttps,
    });
    expect(sameOrigin.status).not.toBe(0);
    expect(sameOrigin.stdout).toContain('matches personal brain origin');

    // 2. Unreachable remote (git ls-remote fails) -> fail closed ABORT
    const missingRemote = join(dir, 'does-not-exist.git');
    const badRemote = bash(pathA, dir, {
      PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv,
      APPROVED_RUN_ENV: runEnv, APPROVED_MANIFEST_SHA256: manifestSha,
      APPROVED_TEAM_REPO_URL: missingRemote, TEAM_REPO_URL: missingRemote,
    });
    expect(badRemote.status).not.toBe(0);
    expect(badRemote.stdout).toContain('git ls-remote failed');

    // 3. Non-empty remote -> ABORT
    const nonEmpty = bash(pathA, dir, {
      PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv,
      APPROVED_RUN_ENV: runEnv, APPROVED_MANIFEST_SHA256: manifestSha,
      APPROVED_TEAM_REPO_URL: nonEmptyRemote, TEAM_REPO_URL: nonEmptyRemote,
    });
    expect(nonEmpty.status).not.toBe(0);
    expect(nonEmpty.stdout).toContain('already has refs');

    // 4. Extra unreviewed file dropped into $STAGING -> ABORT via comm -23
    const stDir = bash(`source "$BRAINIFY_RUN_ENV"; echo "$STAGING"`, dir, { PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv }).stdout.trim();
    write(stDir, 'people/unreviewed-secret.md', 'Salary 999k.\n');
    const unreviewed = bash(pathA, dir, {
      PATH: pathEnv, GBRAIN_HOME: home, BRAINIFY_RUN_ENV: runEnv,
      APPROVED_RUN_ENV: runEnv, APPROVED_MANIFEST_SHA256: manifestSha,
      APPROVED_TEAM_REPO_URL: emptyRemote, TEAM_REPO_URL: emptyRemote,
    });
    expect(unreviewed.status).not.toBe(0);
    expect(unreviewed.stdout).toContain('not on reviewed export list');
    expect(unreviewed.stdout).toContain('people/unreviewed-secret.md');
    rmSync(join(stDir, 'people/unreviewed-secret.md'));
    rmSync(join(stDir, '.git'), { recursive: true, force: true });

    // 5. Clean empty remote -> succeeds
    const ok = bash(pathA, dir, {
      PATH: pathEnv,
      GBRAIN_HOME: home,
      BRAINIFY_RUN_ENV: runEnv,
      APPROVED_RUN_ENV: runEnv,
      APPROVED_MANIFEST_SHA256: manifestSha,
      APPROVED_TEAM_REPO_URL: emptyRemote,
      TEAM_REPO_URL: emptyRemote,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.com',
    });
    expect(ok.status).toBe(0);
    expect(git(dir, '--git-dir', emptyRemote, 'show', 'main:people/alice-example.md') + '\n').toBe('Staff engineer.\n');
  });

  test('Phase 4 greps look for personal data across every scanned folder', () => {
    const setup = fenceContaining('SENSITIVE_RE=');
    const phase4 = fenceContaining('Unified sensitivity + personal-PII sweeps');
    expect(phase4).toContain("grep -v -i '@acme-example\\.com$'");
    expect(phase4).toContain('unset GBRAIN_DATABASE_URL DATABASE_URL');
    expect(phase4).toContain('--pglite --no-embedding');
    expect(phase4).toContain('--no-embed');
    for (const word of ['home address', 'wife', 'medical', 'diagnos', 'lawsuit', 'custody']) {
      expect(setup).toContain(word);
    }
    const phone = phase4.split('\n').find(l => l.includes('[0-9]{4}'))!;
    expect(phone).toContain('daily/');
  });
});

describe('company-brainify purge: zero remote writes in Step 1, root-file coverage, and leased atomic push', () => {
  test('no code block force-pushes without a lease', () => {
    const pushes = fences().flatMap(b => b.split('\n')).filter(l => /git push/.test(l));
    expect(pushes.length).toBeGreaterThan(0);
    for (const line of pushes) expect(line).not.toMatch(/--force(?!-with-lease)|\s-f\s/);
  });

  test('Step 1 pins every remote ref, backs up mirror, captures root-level files (NF==1), aborts on teammate drift after $SOURCE_REV, and card names risk', () => {
    const step1 = fenceContaining('Step 1 complete (ZERO remote writes)');
    expect(step1).toContain('git ls-remote "$SHARED_REPO_URL" > "$WORK/remote-refs.txt"');
    expect(step1).toContain('git clone --mirror "$SHARED_REPO_URL" "$BACKUP_PATH"');
    expect(step1).toContain('git log --all --name-only -z');
    expect(step1).toContain('unexpected custom remote refs');
    expect(step1).toContain(': "${SOURCE_REV:?');

    const card = fenceContaining('DATA DELETION & REMOTE PUBLISH — Confirmation Required');
    expect(card).toContain('$PURGE_RUN_ENV');
    expect(card).toContain('$MANIFEST_SHA256');
    expect(card).toContain('$PURGE_PLAN_SHA256');
    expect(card).toContain('$WORK/remote-refs.txt');
    expect(card).toContain('$LEASE');
    expect(card).toContain('Risk while this card waits');
    expect(card).not.toContain('$PURGE_DIRS');
    expect(text).not.toMatch(/old SHAs become unreachable/);
    expect(text).not.toContain('unreachable from every ref is usually enough');

    const dir = tmp();
    const personal = join(dir, 'personal');
    const personalHome = join(dir, 'personal-home');
    const teamHome = join(dir, 'team-home');
    const sharedRemote = join(dir, 'shared-remote.git');
    const seed = join(dir, 'seed');
    const sharedCheckout = join(dir, 'shared-checkout');
    mkdirSync(personalHome, { recursive: true });
    mkdirSync(teamHome, { recursive: true });

    write(personal, 'people/owner.md', 'Owner.\n');
    git(dir, 'init', '-q', '-b', 'main', personal); user(personal);
    git(personal, 'add', '.'); git(personal, 'commit', '-q', '-m', 'personal');
    git(personal, 'remote', 'add', 'origin', 'git@git.example.com:example-org/personal.git');

    git(dir, 'init', '--bare', '-q', '-b', 'main', sharedRemote);
    git(dir, 'init', '-q', '-b', 'main', seed); user(seed);
    write(seed, 'people/alice-example.md', 'Staff engineer.\nSalary 200k.\n');
    write(seed, 'root-secret.md', 'Root-level sensitive note.\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'initial');
    git(seed, 'remote', 'add', 'origin', sharedRemote);
    git(seed, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', sharedRemote, sharedCheckout); user(sharedCheckout);

    const pathEnv = makeFakeGbrain(dir, { [personalHome]: personal, [teamHome]: sharedCheckout });
    const fakeFilterRepo = join(dir, 'bin', 'git-filter-repo');
    writeFileSync(fakeFilterRepo, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(fakeFilterRepo, 0o755);

    const setupRun = bash(fenceContaining('SENSITIVE_RE='), dir, {
      PATH: pathEnv,
      GBRAIN_HOME: personalHome,
      MODE: 'remediate-existing',
      TEAM_BRAIN_HOME: teamHome,
    });
    expect(setupRun.status).toBe(0);
    const runEnv = setupRun.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)![1];

    // Stage sanitized people/alice-example.md only (dropping root-secret.md) and lock manifest
    expect(bash(`set -euo pipefail
source "$BRAINIFY_RUN_ENV"
printf 'people/alice-example.md\\n' > "$SCOPE_FILE"`, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);
    expect(bash(fenceContaining('--files-from="$EXPORT_LIST"'), sharedCheckout, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);
    expect(bash(fenceContaining('hash_one "$f" >> "$REVIEW_MANIFEST"'), sharedCheckout, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);

    // Run Step 1 when remote matches reviewed $SOURCE_REV -> passes and purge-paths.txt includes BOTH people/ AND root-secret.md
    const okStep1 = bash(step1, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv });
    expect(okStep1.stdout).toContain('Step 1 complete (ZERO remote writes)');
    expect(okStep1.status).toBe(0);
    const purgeEnvMatch = okStep1.stdout.match(/PURGE_RUN_ENV=(\S+)/);
    expect(purgeEnvMatch).not.toBeNull();
    const purgeRunEnv = purgeEnvMatch![1];
    const purgePathsFile = bash(`source "${purgeRunEnv}"; echo "$PURGE_PATHS_FILE"`, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome }).stdout.trim();
    const purgePaths = readFileSync(purgePathsFile, 'utf8').trim().split('\n').sort();
    expect(purgePaths).toEqual(['people/', 'root-secret.md']);

    const runIdMatch = okStep1.stdout.match(/EXPECTED_RUN_ID=(\S+)/);
    const planShaMatch = okStep1.stdout.match(/EXPECTED_PLAN_SHA=(\S+)/);
    expect(runIdMatch).not.toBeNull();
    expect(planShaMatch).not.toBeNull();
    // Retrying Step 1 writes an exclusive directory and does NOT overwrite the first preflight env
    const okStep1Retry = bash(step1, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv });
    expect(okStep1Retry.status).toBe(0);
    const purgeRunEnv2 = okStep1Retry.stdout.match(/PURGE_RUN_ENV=(\S+)/)![1];
    expect(purgeRunEnv2).not.toBe(purgeRunEnv);
    expect(existsSync(purgeRunEnv)).toBe(true);

    // Step 3 must abort on RUN_ID mismatch or PURGE_PLAN_SHA256 mismatch
    const step3 = fenceContaining('--force-with-lease=$ref:$old');
    const wrongRun = bash(step3, dir, { PATH: pathEnv, PURGE_RUN_ENV: purgeRunEnv, EXPECTED_RUN_ID: 'wrong-run-id', EXPECTED_PLAN_SHA: planShaMatch![1] });
    expect(wrongRun.status).not.toBe(0);
    expect(wrongRun.stdout).toContain('RUN_ID mismatch');
    const wrongPlan = bash(step3, dir, { PATH: pathEnv, PURGE_RUN_ENV: purgeRunEnv, EXPECTED_RUN_ID: runIdMatch![1], EXPECTED_PLAN_SHA: '0000deadbeef' });
    expect(wrongPlan.status).not.toBe(0);
    expect(wrongPlan.stdout).toContain('PURGE_PLAN_SHA256 mismatch');

    // Custom remote ref (refs/backup/leak) must abort Step 1 before approval
    git(seed, 'push', '-q', 'origin', 'main:refs/backup/leak');
    const customRef = bash(step1, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv });
    expect(customRef.status).not.toBe(0);
    expect(customRef.stdout).toContain('unexpected custom remote refs');
    git(seed, 'push', '-q', 'origin', ':refs/backup/leak');

    // Teammate pushes a new commit to shared remote AFTER $SOURCE_REV -> Step 1 MUST ABORT
    write(seed, 'people/new-hire-example.md', 'Joined.\n');
    git(seed, 'add', '.'); git(seed, 'commit', '-q', '-m', 'teammate');
    git(seed, 'push', '-q', 'origin', 'main');
    // Re-running Step 1 directly (with prior work/backup intact) must work cleanly and abort on drift
    const drifted = bash(step1, dir, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv });
    expect(drifted.status).not.toBe(0);
    expect(drifted.stdout).toContain('moved ahead of reviewed revision');
  });

  function sharedRepo() {
    const dir = tmp();
    const remote = join(dir, 'remote.git');
    git(dir, 'init', '--bare', '-q', '-b', 'main', remote);
    const seed = join(dir, 'seed');
    git(dir, 'init', '-q', '-b', 'main', seed);
    user(seed);
    write(seed, 'people/charlie-example.md', 'salary 210,000\n');
    git(seed, 'add', 'people'); git(seed, 'commit', '-q', '-m', 'sensitive');
    git(seed, 'tag', '-a', 'v1', '-m', 'v1');
    git(seed, 'checkout', '-q', '-b', 'feat');
    write(seed, 'people/dana-example.md', 'considering leaving\n');
    git(seed, 'add', 'people'); git(seed, 'commit', '-q', '-m', 'feat');
    git(seed, 'checkout', '-q', 'main');
    git(seed, 'remote', 'add', 'origin', remote);
    git(seed, 'push', '-q', 'origin', 'main', 'feat', 'v1');
    const work = join(dir, 'work');
    const shared = join(work, 'shared');
    git(dir, 'clone', '-q', remote, shared);
    user(shared);
    writeFileSync(join(work, 'remote-refs.txt'), git(shared, 'ls-remote', 'origin') + '\n');
    const mk = (files: Record<string, string>) => {
      const repo = join(dir, `tree-${Object.keys(files).join('-').replace(/\W/g, '')}`);
      git(dir, 'init', '-q', repo); user(repo);
      for (const [p, b] of Object.entries(files)) write(repo, p, b);
      git(repo, 'add', '.'); git(repo, 'commit', '-q', '-m', 'rewritten');
      git(shared, 'fetch', '-q', repo, 'HEAD');
      return git(shared, 'rev-parse', 'FETCH_HEAD');
    };
    const newMain = mk({ 'people/charlie-example.md': 'Staff engineer.\n' });
    const newFeat = mk({ 'README.md': 'feat\n' });
    git(shared, 'remote', 'remove', 'origin');
    git(shared, 'remote', 'add', 'origin', remote);
    git(shared, 'update-ref', 'refs/heads/main', newMain);
    git(shared, 'branch', '-f', 'feat', newFeat);
    git(shared, 'tag', '-d', 'v1');
    writeFileSync(join(work, 'delete-refs.txt'), 'refs/tags/v1\n');
    return { dir, remote, seed, work, shared, newMain, newFeat, oldMain: git(seed, 'rev-parse', 'main'), oldFeat: git(seed, 'rev-parse', 'feat') };
  }

  function pushTail(): string {
    const step3 = fenceContaining('--force-with-lease=$ref:$old');
    const start = step3.indexOf('git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \\\n  || { echo "remote moved during rewrite');
    expect(start).toBeGreaterThan(0);
    return 'set -euo pipefail\ncd "$WORK/shared"\n' + step3.slice(start);
  }

  test('with nothing moved, every branch is rewritten, the deleted tag goes and no old history stays reachable', () => {
    const r = sharedRepo();
    const run = bash(pushTail(), r.dir, { WORK: r.work });
    expect(run.stderr + run.stdout).not.toContain('ABORT');
    expect(run.status).toBe(0);
    expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'main')).toBe(r.newMain);
    expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'feat')).toBe(r.newFeat);
    expect(git(r.dir, '--git-dir', r.remote, 'tag', '-l')).toBe('');
  });

  test('a teammate push during the card is never overwritten: the lease alone refuses the whole push', () => {
    const r = sharedRepo();
    write(r.seed, 'people/new-hire-example.md', 'Joined.\n');
    git(r.seed, 'add', 'people'); git(r.seed, 'commit', '-q', '-m', 'teammate');
    git(r.seed, 'push', '-q', 'origin', 'main');
    const teammate = git(r.seed, 'rev-parse', 'main');
    const block = pushTail();
    const leaseOnly = block.replace(/git ls-remote origin \| cmp[^\n]*\n[^\n]*\n/, '');
    expect(leaseOnly).not.toBe(block);
    for (const script of [block, leaseOnly]) {
      const run = bash(script, r.dir, { WORK: r.work });
      expect(run.status).not.toBe(0);
      expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'main')).toBe(teammate);
      expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'feat')).toBe(r.oldFeat);
      expect(git(r.dir, '--git-dir', r.remote, 'tag', '-l')).toBe('v1');
    }
  });

  test('a branch missing locally that was not marked delete stops the purge, and the remote keeps it', () => {
    const r = sharedRepo();
    git(r.shared, 'branch', '-D', 'feat');
    const run = bash(pushTail(), r.dir, { WORK: r.work });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('Ref refs/heads/feat became empty after filter-repo');
    expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'feat')).toBe(r.oldFeat);
    expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'main')).toBe(r.oldMain);
    expect(git(r.dir, '--git-dir', r.remote, 'tag', '-l')).toBe('v1');
  });

  test('a branch added during the card stops the purge before anything is pushed', () => {
    const r = sharedRepo();
    git(r.seed, 'push', '-q', 'origin', 'main:refs/heads/late-branch');
    const run = bash(pushTail(), r.dir, { WORK: r.work });
    expect(run.status).not.toBe(0);
    expect(run.stdout).toContain('remote moved during rewrite');
    expect(git(r.dir, '--git-dir', r.remote, 'rev-parse', 'main')).toBe(r.oldMain);
  });
});

describe('company-brainify copies', () => {
  test('SKILL.md sends the purge to HISTORY-PURGE.md, the plugin copies match and skills.lock.json records the bytes', () => {
    expect(skillText).toContain('[HISTORY-PURGE.md](HISTORY-PURGE.md)');
    const body = (s: string) => s.slice(s.indexOf('\n---\n', 4));
    expect(body(withoutLoadSentence(readFileSync(join(ROOT, 'plugin', SKILL), 'utf8')))).toBe(body(skillText));
    expect(readFileSync(join(ROOT, 'plugin', PURGE), 'utf8')).toBe(purgeText);
    const lock = JSON.parse(readFileSync(join(ROOT, 'skills/skills.lock.json'), 'utf8')) as Record<string, string>;
    for (const path of [SKILL, PURGE]) {
      expect(lock[path.slice('skills/'.length)]).toBe(createHash('sha256').update(readFileSync(join(ROOT, path))).digest('hex'));
    }
  });
});
