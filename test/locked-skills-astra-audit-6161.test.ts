/**
 * GST-6161 (GSKI-1 / gskills#45 GPT-6.2 Astra audit of locked v0.60.830.0 skills):
 * Executable regression tests for all 13 verified findings (1 Critical, 9 High, 3 Medium)
 * plus strict #11257 [0, 4096) prefix & OpenClaw size-cap invariants.
 *
 * Every test executes the actual embedded code blocks from the skill/companion Markdown
 * files or GBrain's live skill loaders — never hand-copied clones.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWriteRequestId } from '../src/core/persistence/types.ts';
import { parseSkillFrontmatter } from '../src/core/skill-frontmatter.ts';
import { getSkillDetail } from '../src/core/skill-catalog.ts';
import { claimWorktree } from '../src/core/persistence/ownership.ts';
import { activateSharedSkillPersistence } from '../src/core/persistence/skill-activation.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { submitSharedSkillMutation } from '../src/core/shared-skills/publication.ts';
import { getSharedSkillPolicy, setSharedSkillPolicy } from '../src/core/shared-skills/policy.ts';
import { getLegacySharedSkill } from '../src/core/shared-skills/compatibility.ts';
import { GBrainOAuthProvider } from '../src/core/oauth-provider.ts';
import { sqlQueryForEngine } from '../src/core/sql-query.ts';
import type { OperationContext } from '../src/core/operations.ts';
import { runCli } from './helpers/cli-spawn.ts';
import { withEnv } from './helpers/with-env.ts';
import { isolatedSharedSkillsEngine } from './helpers/shared-skills-engine.ts';

const ROOT = resolve(import.meta.dir, '..');
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) {
    try { chmodSync(d, 0o700); } catch {}
    rmSync(d, { recursive: true, force: true });
  }
});

function makeTmp(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  scratch.push(d);
  return d;
}

function writeFile(root: string, rel: string, content: string): string {
  const full = join(root, rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, content);
  return full;
}

function extractFences(relPath: string): string[] {
  const text = readFileSync(join(ROOT, relPath), 'utf8');
  const blocks: string[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = lines[i]!.match(/^( *)```/);
    if (!open) continue;
    const indent = open[1]!.length;
    const body: string[] = [];
    for (i++; i < lines.length && !/^ *```\s*$/.test(lines[i]!); i++) {
      body.push(lines[i]!.slice(indent));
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

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function bash(script: string, cwd: string, env: Record<string, string>) {
  return spawnSync('bash', ['-c', script], { cwd, env: { ...process.env, ...env }, encoding: 'utf8' });
}

function gitUser(repo: string): void {
  git(repo, 'config', 'user.email', 't@example.com');
  git(repo, 'config', 'user.name', 't');
}

function makeFakeBrainifyGbrain(dir: string, repoByHome: Record<string, string>): string {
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
      'exit 0',
    ].join('\n') + '\n',
  );
  chmodSync(shim, 0o755);
  return `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`;
}

function setupWebhookRunner(fakeGbrainScript: string, extraEnv: Record<string, string> = {}) {
  const dir = makeTmp('gbrain-6161-runner-');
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
  const env: Record<string, string> = {
    ...process.env as Record<string, string>,
    PATH: `${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`,
    WEBHOOK_STATE_DIR: state,
    WEBHOOK_SECRET_SOCIAL: 'test-secret-social',
    WEBHOOK_SECRET_SMS: 'test-secret-sms',
    WEBHOOK_RECONCILE_MAX_RETRIES: '3',
    WEBHOOK_RECONCILE_BACKOFF_BASE_MS: '1000',
    ...extraEnv,
  };
  return { dir, state, runnerPath, env };
}

function runNode(runnerPath: string, code: string, env: Record<string, string>) {
  return spawnSync('node', ['--input-type=module', '-e', code], {
    env: { ...env, RUNNER_URL: pathToFileURL(runnerPath).href },
    encoding: 'utf8',
    timeout: 30_000,
  });
}

describe('Findings 1–4: company-brainify/HISTORY-PURGE.md', () => {
  function setupPurgeFixture() {
    const dir = makeTmp('gbrain-6161-purge-');
    const personal = join(dir, 'personal');
    const personalRemote = join(dir, 'personal-remote.git');
    const personalHome = join(dir, 'personal-home');
    const teamHome = join(dir, 'team-home');
    const sharedRemote = join(dir, 'shared-remote.git');
    const seed = join(dir, 'seed');
    const sharedCheckout = join(dir, 'shared-checkout');
    mkdirSync(personalHome, { recursive: true });
    mkdirSync(teamHome, { recursive: true });

    git(dir, 'init', '--bare', '-q', '-b', 'main', personalRemote);
    writeFile(personal, 'people/owner.md', 'Owner.\n');
    git(dir, 'init', '-q', '-b', 'main', personal);
    gitUser(personal);
    git(personal, 'add', '.');
    git(personal, 'commit', '-q', '-m', 'personal');
    git(personal, 'remote', 'add', 'origin', personalRemote);
    git(personal, 'push', '-q', 'origin', 'main');

    git(dir, 'init', '--bare', '-q', '-b', 'main', sharedRemote);
    git(dir, 'init', '-q', '-b', 'main', seed);
    gitUser(seed);
    writeFile(seed, 'people/alice-example.md', 'Staff engineer.\nSalary 200k.\n');
    git(seed, 'add', '.');
    git(seed, 'commit', '-q', '-m', 'initial');
    git(seed, 'remote', 'add', 'origin', sharedRemote);
    git(seed, 'push', '-q', 'origin', 'main');
    git(dir, 'clone', '-q', sharedRemote, sharedCheckout);
    gitUser(sharedCheckout);

    const pathEnv = makeFakeBrainifyGbrain(dir, { [personalHome]: personal, [teamHome]: sharedCheckout });
    const fakeFilterRepo = join(dir, 'bin', 'git-filter-repo');
    writeFileSync(fakeFilterRepo, '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(fakeFilterRepo, 0o755);

    const setupBlock = fenceContaining('skills/company-brainify/SKILL.md', 'SENSITIVE_RE=');
    const stageBlock = fenceContaining('skills/company-brainify/SKILL.md', '--files-from="$EXPORT_LIST"');
    const hashBlock = fenceContaining('skills/company-brainify/SKILL.md', 'hash_one "$f" >> "$REVIEW_MANIFEST"');
    const step1 = fenceContaining('skills/company-brainify/HISTORY-PURGE.md', 'Step 1 complete (ZERO remote writes)');
    const step3 = fenceContaining('skills/company-brainify/HISTORY-PURGE.md', '--force-with-lease=$ref:$old');

    const setupRun = bash(setupBlock, dir, {
      PATH: pathEnv,
      GBRAIN_HOME: personalHome,
      MODE: 'remediate-existing',
      TEAM_BRAIN_HOME: teamHome,
    });
    expect(setupRun.status).toBe(0);
    const runEnv = setupRun.stdout.match(/BRAINIFY_RUN_ENV=(\S+)\)/)![1]!;
    expect(
      bash(
        'set -euo pipefail\nsource "$BRAINIFY_RUN_ENV"\nprintf "people/alice-example.md\\n" > "$SCOPE_FILE"',
        dir,
        { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv },
      ).status,
    ).toBe(0);
    expect(bash(stageBlock, sharedCheckout, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);
    expect(bash(hashBlock, sharedCheckout, { PATH: pathEnv, GBRAIN_HOME: personalHome, BRAINIFY_RUN_ENV: runEnv }).status).toBe(0);

    return { dir, personal, personalRemote, personalHome, sharedRemote, seed, sharedCheckout, pathEnv, runEnv, step1, step3 };
  }

  test('1 (Critical): rejects pushInsteadOf and separate remote.origin.pushurl before pushing', () => {
    const f = setupPurgeFixture();
    const s1 = bash(f.step1, f.dir, { PATH: f.pathEnv, GBRAIN_HOME: f.personalHome, BRAINIFY_RUN_ENV: f.runEnv });
    expect(s1.status).toBe(0);
    const purgeRunEnv = s1.stdout.match(/PURGE_RUN_ENV=(\S+)/)![1]!;
    const runId = s1.stdout.match(/EXPECTED_RUN_ID=(\S+)/)![1]!;
    const planSha = s1.stdout.match(/EXPECTED_PLAN_SHA=(\S+)/)![1]!;

    // Slice Step 3 push tail (same pattern as company-brainify-export-purge.test.ts)
    const start = f.step3.indexOf('git ls-remote origin | cmp -s - "$WORK/remote-refs.txt" \\\n  || { echo "remote moved during rewrite');
    expect(start).toBeGreaterThan(0);
    const work = bash(`source "${purgeRunEnv}"; printf '%s' "$WORK"`, f.dir, { PATH: f.pathEnv }).stdout;
    const sharedClone = join(work, 'shared');
    const oldPersonalHead = git(f.dir, '--git-dir', f.personalRemote, 'rev-parse', 'main');

    // A. Global pushInsteadOf redirecting sharedRemote -> personalRemote MUST abort before push
    const globalCfg = join(f.dir, 'evil-gitconfig');
    writeFileSync(globalCfg, `[url "${f.personalRemote}"]\n\tpushInsteadOf = ${f.sharedRemote}\n`);
    const tail = 'set -euo pipefail\ncd "$WORK/shared"\n' + f.step3.slice(start);
    const rPushInstead = bash(tail, f.dir, {
      PATH: f.pathEnv,
      WORK: work,
      SHARED_REPO_URL: f.sharedRemote,
      GIT_CONFIG_GLOBAL: globalCfg,
    });
    expect(rPushInstead.status).not.toBe(0);
    expect(rPushInstead.stdout + rPushInstead.stderr).toMatch(/push URL|pushInsteadOf/i);
    expect(git(f.dir, '--git-dir', f.personalRemote, 'rev-parse', 'main')).toBe(oldPersonalHead);

    // B. Separate remote.origin.pushurl configured on repo MUST abort before push
    git(sharedClone, 'remote', 'set-url', '--push', 'origin', f.personalRemote);
    const rPushUrl = bash(tail, f.dir, {
      PATH: f.pathEnv,
      WORK: work,
      SHARED_REPO_URL: f.sharedRemote,
    });
    expect(rPushUrl.status).not.toBe(0);
    expect(rPushUrl.stdout + rPushUrl.stderr).toMatch(/pushurl|push URL/i);
    expect(git(f.dir, '--git-dir', f.personalRemote, 'rev-parse', 'main')).toBe(oldPersonalHead);
    git(sharedClone, 'config', '--unset-all', 'remote.origin.pushurl');

    // C. Step 1 itself MUST also reject pushInsteadOf before Step 2 card
    const s1Evil = bash(f.step1, f.dir, {
      PATH: f.pathEnv,
      GBRAIN_HOME: f.personalHome,
      BRAINIFY_RUN_ENV: f.runEnv,
      GIT_CONFIG_GLOBAL: globalCfg,
    });
    expect(s1Evil.status).not.toBe(0);
    expect(s1Evil.stdout + s1Evil.stderr).toMatch(/push URL|pushInsteadOf/i);

    // Unused locals sanity
    expect(runId).toBeTruthy();
    expect(planSha).toBeTruthy();
  });

  test('2 (High): verifies committed HEAD paths/modes/blob hashes (git ls-tree -r -z HEAD), not working tree', () => {
    const step3 = fenceContaining('skills/company-brainify/HISTORY-PURGE.md', '--force-with-lease=$ref:$old');
    expect(step3).toContain('ls-tree');
    expect(step3).toContain('cat-file');
    const py = extractPythonHeredoc(step3);

    const dir = makeTmp('gbrain-6161-head-verify-');
    const repo = join(dir, 'repo');
    git(dir, 'init', '-q', '-b', 'main', repo);
    gitUser(repo);

    // Commit a TAMPERED blob into HEAD, then overwrite working-tree file with clean approved content!
    // Working-tree verify_manifest would PASS, but committed HEAD verification MUST FAIL!
    const cleanContent = 'Approved clean content.\n';
    const leakedContent = 'LEAKED SALARY 500k\n';
    writeFile(repo, 'people/alice-example.md', leakedContent);
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'tampered head');
    writeFile(repo, 'people/alice-example.md', cleanContent);

    const cleanSha = createHash('sha256').update(cleanContent).digest('hex');
    const manifest = join(dir, 'reviewed.sha256');
    writeFileSync(manifest, `${cleanSha}  people/alice-example.md\n`);

    const badBlob = spawnSync('python3', ['-c', py, manifest], { cwd: repo, encoding: 'utf8' });
    expect(badBlob.status).not.toBe(0);
    expect(badBlob.stderr).toContain('committed blob hash mismatch');

    // Commit clean content -> MUST PASS
    git(repo, 'add', '.');
    git(repo, 'commit', '-q', '-m', 'clean head');
    const okRes = spawnSync('python3', ['-c', py, manifest], { cwd: repo, encoding: 'utf8' });
    expect(okRes.status).toBe(0);

    // Commit a symlink (mode 120000) into HEAD -> MUST FAIL even if listed in manifest
    symlinkSync('people/alice-example.md', join(repo, 'link.md'));
    git(repo, 'add', 'link.md');
    git(repo, 'commit', '-q', '-m', 'symlink');
    const linkSha = createHash('sha256').update('people/alice-example.md').digest('hex');
    writeFileSync(manifest, `${cleanSha}  people/alice-example.md\n${linkSha}  link.md\n`);
    const badMode = spawnSync('python3', ['-c', py, manifest], { cwd: repo, encoding: 'utf8' });
    expect(badMode.status).not.toBe(0);
    expect(badMode.stderr).toContain('non-regular git object in HEAD');
  });

  test('3 (High): rejects credential-bearing HTTPS remote URLs before Step 2 confirmation card', () => {
    const f = setupPurgeFixture();
    const card = fenceContaining('skills/company-brainify/HISTORY-PURGE.md', 'DATA DELETION & REMOTE PUBLISH — Confirmation Required');
    expect(card).not.toContain('($PERSONAL_ORIGIN)');

    for (const badUrl of [
      ['https://', 'alice-example', ':', 'demo-pw', '@git.example.com/org/team.git'].join(''),
      ['HTTPS://', 'bot-example', ':', 'demo-pw', '@git.example.com/org/team.git'].join(''),
      ['http://', 'user-example', '@git.example.com/org/team.git'].join(''),
    ]) {
      const r = bash(f.step1, f.dir, {
        PATH: f.pathEnv,
        GBRAIN_HOME: f.personalHome,
        BRAINIFY_RUN_ENV: f.runEnv,
        SHARED_REPO_URL: badUrl,
      });
      expect(r.status).not.toBe(0);
      expect(r.stdout + r.stderr).toMatch(/embedded HTTP credentials/i);
    }
  });

  test('4 (High): requires write freeze covering new ref creation and enforces WRITE_FREEZE_CONFIRMED=1 + post-push custom ref guard', () => {
    const f = setupPurgeFixture();
    const card = fenceContaining('skills/company-brainify/HISTORY-PURGE.md', 'DATA DELETION & REMOTE PUBLISH — Confirmation Required');
    expect(card).toMatch(/write freeze/i);
    expect(card).toMatch(/new (branch\/tag\/ref|ref) creation|newly created refs/i);
    expect(card).toContain('WRITE_FREEZE_CONFIRMED=1');

    const s1 = bash(f.step1, f.dir, { PATH: f.pathEnv, GBRAIN_HOME: f.personalHome, BRAINIFY_RUN_ENV: f.runEnv });
    expect(s1.status).toBe(0);
    const purgeRunEnv = s1.stdout.match(/PURGE_RUN_ENV=(\S+)/)![1]!;
    const runId = s1.stdout.match(/EXPECTED_RUN_ID=(\S+)/)![1]!;
    const planSha = s1.stdout.match(/EXPECTED_PLAN_SHA=(\S+)/)![1]!;

    // Step 3 WITHOUT WRITE_FREEZE_CONFIRMED=1 MUST ABORT
    const noFreeze = bash(f.step3, f.dir, {
      PATH: f.pathEnv,
      PURGE_RUN_ENV: purgeRunEnv,
      EXPECTED_RUN_ID: runId,
      EXPECTED_PLAN_SHA: planSha,
    });
    expect(noFreeze.status).not.toBe(0);
    expect(noFreeze.stdout + noFreeze.stderr).toMatch(/WRITE_FREEZE_CONFIRMED|write freeze/i);

    // Post-push verification MUST catch a newly created custom ref pushed if write freeze was breached
    const postCheckIdx = f.step3.lastIndexOf('git ls-remote origin');
    expect(postCheckIdx).toBeGreaterThan(0);
    const work = bash(`source "${purgeRunEnv}"; printf '%s' "$WORK"`, f.dir, { PATH: f.pathEnv }).stdout;
    git(f.seed, 'push', '-q', 'origin', 'main:refs/notes/freeze-breach');
    const postRes = bash('set -euo pipefail\ncd "$WORK/shared"\n' + f.step3.slice(postCheckIdx), f.dir, {
      PATH: f.pathEnv,
      WORK: work,
    });
    expect(postRes.status).not.toBe(0);
    expect(postRes.stdout + postRes.stderr).toMatch(/write freeze violated|unexpected custom remote ref/i);
  });
});

describe('Findings 5–9: webhook-transforms/RUNNER.md & hardening.md', () => {
  test('5 (High): live server automatically schedules reconciler so pending timeline/sync completes without manual --reconcile', async () => {
    const dir = makeTmp('gbrain-6161-live-rec-');
    const syncGate = join(dir, 'allow-sync');
    const h = setupWebhookRunner(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"ok":true}'; exit 0 ;;
  whois) echo '{"matches":[{"slug":"people/alice-example"}],"ambiguous":false}'; exit 0 ;;
  timeline-add) echo '{"ok":true}'; exit 0 ;;
  sync)
    if [ ! -f ${JSON.stringify(syncGate)} ]; then
      echo 'temporary sync outage' >&2
      exit 1
    fi
    echo '{"ok":true}'
    exit 0 ;;
esac
exit 0
`,
      {
        WEBHOOK_PORT: '0',
        WEBHOOK_RECONCILE_INTERVAL_MS: '1000',
        WEBHOOK_RECONCILE_BACKOFF_BASE_MS: '1000',
      },
    );

    // Pick a free port by probing ephemeral port first, then start runner.mjs directly as live CLI
    const portProbe = spawnSync(
      'node',
      ['-e', 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close();});'],
      { encoding: 'utf8' },
    );
    const port = Number(portProbe.stdout.trim());
    expect(port).toBeGreaterThan(0);

    const proc = spawn('node', [h.runnerPath], {
      env: { ...h.env, WEBHOOK_PORT: String(port) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    proc.stdout.on('data', (d) => { stdout += d.toString(); });
    try {
      // Wait for listener ready
      const readyDeadline = Date.now() + 5000;
      while (!stdout.includes('listening on') && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(stdout).toContain('listening on');

      // Send a signed webhook while sync is failing -> stays pending (503 retry_pending)
      const body = Buffer.from(JSON.stringify({ event_id: 'live_rec_1', source: 'social', author: '@a', text: 'hello' }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = 'sha256=' + createHmac('sha256', h.env.WEBHOOK_SECRET_SOCIAL!).update(`${ts}.`).update(body).digest('hex');
      const res1 = await fetch(`http://127.0.0.1:${port}/webhooks/social`, {
        method: 'POST',
        headers: { 'x-webhook-timestamp': String(ts), 'x-webhook-signature': sig },
        body,
      });
      expect(res1.status).toBe(503);
      expect(readdirSync(join(h.state, 'pending')).filter((f) => f.endsWith('.json')).length).toBe(1);

      // Unblock sync and wait for the LIVE server's scheduled reconciler to drain pending/ automatically
      writeFileSync(syncGate, '1');
      const drainDeadline = Date.now() + 8000;
      while (readdirSync(join(h.state, 'pending')).filter((f) => f.endsWith('.json')).length > 0 && Date.now() < drainDeadline) {
        await new Promise((r) => setTimeout(r, 150));
      }
      expect(readdirSync(join(h.state, 'pending')).filter((f) => f.endsWith('.json')).length).toBe(0);

      // Sending same event again returns 200 duplicate_noop because reconciler completed it!
      const res2 = await fetch(`http://127.0.0.1:${port}/webhooks/social`, {
        method: 'POST',
        headers: { 'x-webhook-timestamp': String(ts), 'x-webhook-signature': sig },
        body,
      });
      expect(res2.status).toBe(200);
      const body2 = await res2.json() as { status: string };
      expect(body2.status).toBe('duplicate_noop');
    } finally {
      proc.kill('SIGTERM');
    }
  }, 20_000);

  test('6 (High): initial gbrain put passes deterministic RFC 4122 --request-id; crash replay preserves intervening human edit on real PGLite gbrain', async () => {
    const dir = makeTmp('gbrain-6161-put-id-');
    const logFile = join(dir, 'calls.log');
    const h = setupWebhookRunner(`#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> ${JSON.stringify(logFile)}
case "$1" in
  put)
    if [ ! -f ${JSON.stringify(logFile + '.once')} ]; then
      touch ${JSON.stringify(logFile + '.once')}
      echo 'simulated timeout after server commit' >&2
      exit 1
    fi
    echo '{"ok":true}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`);

    const script = `
      import crypto from "node:crypto";
      const { ingest } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "put_crash_1", source: "social", author: "@a", text: "original webhook text" }));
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

    const putCalls = readFileSync(logFile, 'utf8').trim().split('\n').filter((l) => l.startsWith('put '));
    expect(putCalls.length).toBe(2);
    const m1 = putCalls[0]!.match(/--request-id\s+(\S+)/);
    const m2 = putCalls[1]!.match(/--request-id\s+(\S+)/);
    expect(m1).not.toBeNull();
    expect(m2).not.toBeNull();
    expect(m1![1]).toBe(m2![1]);
    expect(isWriteRequestId(m1![1])).toBe(true);

    // Real PGLite proof: initial put with extracted putReqId -> intervening human edit -> replay put with SAME putReqId
    // MUST return idempotently WITHOUT overwriting the human edit!
    const brainHome = makeTmp('gbrain-6161-pglite-');
    const initRes = await runCli(['init', '--pglite', '--no-embedding', '--non-interactive'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(initRes.exitCode).toBe(0);

    const slug = 'media/mentions/social-put-crash-1';
    const initialMd = '---\ntitle: "Webhook"\n---\nInitial webhook body\n';
    const humanEditMd = '---\ntitle: "Webhook"\n---\nInitial webhook body\n\nHuman editorial note MUST survive replay.\n';
    const f1 = writeFile(brainHome, 'w1.md', initialMd);
    const f2 = writeFile(brainHome, 'w2.md', humanEditMd);

    const p1 = await runCli(['put', slug, '--file', f1, '--content-origin', 'tool_output', '--request-id', m1![1]!, '--json'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(p1.exitCode).toBe(0);

    // Intervening human edit (read current revision, then save edit)
    const g1 = await runCli(['get', slug, '--json'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(g1.exitCode).toBe(0);
    const rev1 = (JSON.parse(g1.stdout) as { revision: string }).revision;
    const pHuman = await runCli(['put', slug, '--file', f2, '--content-origin', 'user_said', '--expected-revision', rev1, '--json'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(pHuman.exitCode).toBe(0);

    // Replay crashed webhook put with the EXACT SAME deterministic --request-id
    const pReplay = await runCli(['put', slug, '--file', f1, '--content-origin', 'tool_output', '--request-id', m1![1]!, '--json'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(pReplay.exitCode).toBe(0);

    const gAfter = await runCli(['get', slug, '--json'], {
      env: { HOME: brainHome, GBRAIN_HOME: brainHome },
      cwd: brainHome,
    });
    expect(gAfter.exitCode).toBe(0);
    expect(gAfter.stdout).toContain('Human editorial note MUST survive replay.');
  }, 45_000);

  test('7 (High): moves GBrain subprocesses off Node HTTP event loop with bounded concurrency (zero execFileSync/Atomics.wait)', () => {
    const runnerSrc = fenceContaining('skills/webhook-transforms/RUNNER.md', 'export function createServer');
    expect(runnerSrc).not.toContain('execFileSync');
    expect(runnerSrc).not.toContain('Atomics.wait');

    const dir = makeTmp('gbrain-6161-conc-');
    const concDir = join(dir, 'active');
    const maxFile = join(dir, 'max-active');
    mkdirSync(concDir, { recursive: true });
    writeFileSync(maxFile, '0');

    const h = setupWebhookRunner(
      `#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    f="\$CONC_DIR/$$-\$RANDOM"
    touch "$f"
    cnt=$(ls -1 "\$CONC_DIR" | wc -l | tr -d ' ')
    prev=$(cat "\$MAX_FILE" 2>/dev/null || echo 0)
    if [ "$cnt" -gt "$prev" ]; then printf '%s' "$cnt" > "\$MAX_FILE"; fi
    sleep 0.6
    rm -f "$f"
    echo '{"ok":true}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`,
      {
        CONC_DIR: concDir,
        MAX_FILE: maxFile,
        WEBHOOK_MAX_CONCURRENCY: '2',
        WEBHOOK_MAX_QUEUE: '1',
      },
    );

    const script = `
      import crypto from "node:crypto";
      import http from "node:http";
      const { createServer } = await import(process.env.RUNNER_URL);
      const server = createServer();
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      const { port } = server.address();
      const post = (path, payloadObj) => new Promise((resolve, reject) => {
        const body = payloadObj ? Buffer.from(JSON.stringify(payloadObj)) : Buffer.alloc(0);
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(body).digest("hex");
        const t0 = Date.now();
        const req = http.request(
          { host: "127.0.0.1", port, path, method: "POST", headers: { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig } },
          (res) => { let b = ""; res.on("data", (d) => b += d); res.on("end", () => resolve({ status: res.statusCode, body: b, ms: Date.now() - t0 })); },
        );
        req.on("error", reject);
        req.end(body);
      });

      // Fire 5 concurrent webhooks (cap=2 active + 1 queued = 3 accepted, 2 rejected immediately with 503 concurrency_limit)
      let completedSlow = 0;
      const slow = Array.from({ length: 5 }, (_, i) =>
        post("/webhooks/social", { event_id: "conc_" + i, source: "social", author: "@a", text: "hi" }).then((r) => {
          if (r.status === 200) completedSlow += 1;
          return r;
        }),
      );
      await new Promise((r) => setTimeout(r, 80));
      // While slow gbrain subprocesses are running, a fast 404 probe MUST complete while 0 slow puts have finished!
      const fastProbe = await post("/webhooks/nonexistent", null);
      const completedSlowAtFastProbe = completedSlow;
      const results = await Promise.all(slow);
      server.close();
      console.log(JSON.stringify({ fastProbe, completedSlowAtFastProbe, results }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim()) as {
      fastProbe: { status: number; ms: number };
      completedSlowAtFastProbe: number;
      results: Array<{ status: number; body: string }>;
    };
    expect(out.fastProbe.status).toBe(404);
    expect(out.completedSlowAtFastProbe).toBe(0);
    const overloaded = out.results.filter((r) => r.status === 503 && r.body.includes('concurrency_limit'));
    const completed = out.results.filter((r) => r.status === 200);
    expect(overloaded.length).toBeGreaterThanOrEqual(2);
    expect(completed.length).toBe(3);
    const maxObserved = Number(readFileSync(maxFile, 'utf8').trim());
    expect(maxObserved).toBeLessThanOrEqual(2);
  }, 20_000);

  test('8 (Medium): uses bounded per-event indexed ledger state instead of unbounded per-source full-read JSONL', () => {
    const h = setupWebhookRunner('#!/usr/bin/env bash\necho "{\"ok\":true}"\nexit 0\n');
    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      const { ingest, pruneExpiredArtifacts } = await import(process.env.RUNNER_URL);
      for (const id of ["idx_1", "idx_2"]) {
        const raw = Buffer.from(JSON.stringify({ event_id: id, source: "social", author: "@a", text: "hi" }));
        const ts = Math.floor(Date.now() / 1000);
        const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
        const r = await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
        if (r.status !== "complete") throw new Error("unexpected " + JSON.stringify(r));
      }
      const ledgerDir = path.join(process.env.WEBHOOK_STATE_DIR, "ledger");
      const hasJsonl = fs.existsSync(path.join(ledgerDir, "social.jsonl"));
      const perEventDir = path.join(ledgerDir, "social");
      const files = fs.existsSync(perEventDir) ? fs.readdirSync(perEventDir).filter((f) => f.endsWith(".json")) : [];
      // Backdate one completed ledger record >90d and keep the other fresh
      const oldTime = new Date(Date.now() - 100 * 86400 * 1000);
      fs.utimesSync(path.join(perEventDir, files[0]), oldTime, oldTime);
      // Add an old dead_lettered record -> MUST NOT be pruned!
      const dlRecPath = path.join(perEventDir, "deadbeef".repeat(8) + ".json");
      fs.writeFileSync(dlRecPath, JSON.stringify({ eventId: "dl_keep", status: "dead_lettered" }));
      fs.utimesSync(dlRecPath, oldTime, oldTime);
      const pruned = pruneExpiredArtifacts();
      const after = fs.readdirSync(perEventDir).filter((f) => f.endsWith(".json"));
      console.log(JSON.stringify({ hasJsonl, initialCount: files.length, pruned, afterCount: after.length, dlKept: fs.existsSync(dlRecPath) }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.hasJsonl).toBe(false);
    expect(out.initialCount).toBe(2);
    expect(out.pruned.ledger_pruned).toBe(1);
    expect(out.afterCount).toBe(2); // 1 fresh complete + 1 old dead_lettered
    expect(out.dlKept).toBe(true);
  });

  test('9 (High): cleans resolved replay/ continuations on requeue/completion and prunes aged replay/ payloads alongside dead-letter/', () => {
    const hardeningText = readFileSync(join(ROOT, 'skills/webhook-transforms/hardening.md'), 'utf8');
    expect(hardeningText).toMatch(/find\s+[^\n]*dead-letter[^\n]*replay[^\n]*-mtime\s+\+14/);

    const dir = makeTmp('gbrain-6161-replay-clean-');
    const allowCommit = join(dir, 'allow-commit');
    const h = setupWebhookRunner(`#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put)
    if [ ! -f ${JSON.stringify(allowCommit)} ]; then
      echo '{"request_id":"req-replay-1","state":"queued"}'
      exit 10
    fi
    echo '{"ok":true}'
    exit 0 ;;
  write-request)
    echo '{"request_id":"req-replay-1","state":"failed"}'
    exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`);

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      const { ingest, reconcilePending, requeueDeadLetter, pruneExpiredArtifacts } = await import(process.env.RUNNER_URL);
      const raw = Buffer.from(JSON.stringify({ event_id: "sms_priv_1", source: "sms", from_contact: "alice-example", body: "SENSITIVE_SMS_PAYLOAD_XYZ" }));
      const ts = Math.floor(Date.now() / 1000);
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SMS).update(ts + ".").update(raw).digest("hex");
      await ingest("sms", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      await reconcilePending();
      const replayDir = path.join(process.env.WEBHOOK_STATE_DIR, "replay");
      const beforeRequeue = fs.readdirSync(replayDir).filter((f) => f.startsWith("replay-"));
      fs.writeFileSync(${JSON.stringify(allowCommit)}, "1");
      const req = await requeueDeadLetter("sms", "sms_priv_1");
      const afterRequeue = fs.readdirSync(replayDir).filter((f) => f.startsWith("replay-"));
      await reconcilePending();

      // Also verify aged replay/ & dead-letter/ files (>14d) are both pruned by pruneExpiredArtifacts()
      const staleReplay = path.join(replayDir, "replay-old-test.json");
      const staleDl = path.join(process.env.WEBHOOK_STATE_DIR, "dead-letter", "dl-old-test.json");
      fs.writeFileSync(staleReplay, '{"markdown":"OLD_PRIVATE_SMS"}');
      fs.writeFileSync(staleDl, '{"error_code":"gbrain_timeout"}');
      const old = new Date(Date.now() - 20 * 86400 * 1000);
      fs.utimesSync(staleReplay, old, old);
      fs.utimesSync(staleDl, old, old);
      const pruned = pruneExpiredArtifacts();
      console.log(JSON.stringify({
        req,
        beforeCount: beforeRequeue.length,
        afterCount: afterRequeue.length,
        staleReplayExists: fs.existsSync(staleReplay),
        staleDlExists: fs.existsSync(staleDl),
        pruned,
      }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.beforeCount).toBe(1);
    expect(out.req.status).toBe('requeued');
    expect(out.afterCount).toBe(0); // resolved replay payload deleted immediately!
    expect(out.staleReplayExists).toBe(false);
    expect(out.staleDlExists).toBe(false);
    expect(out.pruned.replay_pruned).toBeGreaterThanOrEqual(1);
    expect(out.pruned.dead_letter_pruned).toBeGreaterThanOrEqual(1);
  });

  test('Round-1 review fixes: archival-time replay retention (old pending never pruned on archival) and one-time legacy JSONL migration', () => {
    const dir = makeTmp('gbrain-6161-r1-fixes-');
    const h = setupWebhookRunner(`#!/usr/bin/env bash
set -euo pipefail
case "$1" in
  put) echo '{"request_id":"req-old-1","state":"queued"}'; exit 10 ;;
  write-request) echo '{"request_id":"req-old-1","state":"failed"}'; exit 0 ;;
  sync) echo '{"ok":true}'; exit 0 ;;
esac
exit 0
`);

    // Seed a >80 KB multi-chunk legacy ledger/social.jsonl (spanning 64 KiB readSync boundaries + duplicate eventId where last record wins)
    const legacyLines: string[] = [];
    for (let i = 0; i < 650; i++) {
      legacyLines.push(JSON.stringify({ eventId: `legacy_pad_${i}`, slug: `media/mentions/pad-${i}`, status: 'complete', note: 'héllo-chunk-boundary-' + 'x'.repeat(70) }));
    }
    legacyLines.push(JSON.stringify({ eventId: 'legacy_done_1', slug: 'media/mentions/social-legacy', status: 'pending' }));
    legacyLines.push(JSON.stringify({ eventId: 'legacy_done_1', slug: 'media/mentions/social-legacy', status: 'complete' }));
    const legacyPath = writeFile(h.state, 'ledger/social.jsonl', legacyLines.join('\n') + '\n');
    expect(existsSync(legacyPath)).toBe(true);
    expect(readFileSync(legacyPath).length).toBeGreaterThan(70_000);

    const script = `
      import crypto from "node:crypto";
      import fs from "node:fs";
      import path from "node:path";
      const { ingest, reconcilePending, pruneExpiredArtifacts } = await import(process.env.RUNNER_URL);
      // 1. Legacy JSONL migrated once at startup and renamed to .migrated
      const legacyStillThere = fs.existsSync(path.join(process.env.WEBHOOK_STATE_DIR, "ledger", "social.jsonl"));
      const legacyMigrated = fs.existsSync(path.join(process.env.WEBHOOK_STATE_DIR, "ledger", "social.jsonl.migrated"));
      const rawLegacy = Buffer.from(JSON.stringify({ event_id: "legacy_done_1", source: "social", author: "@a", text: "dup" }));
      const ts = Math.floor(Date.now() / 1000);
      const sigLegacy = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(rawLegacy).digest("hex");
      const dupRes = await ingest("social", rawLegacy, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sigLegacy });

      // 2. Pending file queued >20 days ago that dead-letters NOW must NOT be pruned immediately upon archival!
      const raw = Buffer.from(JSON.stringify({ event_id: "aged_pending_1", source: "social", author: "@a", text: "CRITICAL_PAYLOAD" }));
      const sig = "sha256=" + crypto.createHmac("sha256", process.env.WEBHOOK_SECRET_SOCIAL).update(ts + ".").update(raw).digest("hex");
      await ingest("social", raw, { "x-webhook-timestamp": String(ts), "x-webhook-signature": sig });
      const pendingDir = path.join(process.env.WEBHOOK_STATE_DIR, "pending");
      const pf = fs.readdirSync(pendingDir).find((f) => f.endsWith(".json"));
      const old20d = new Date(Date.now() - 20 * 86400 * 1000);
      fs.utimesSync(path.join(pendingDir, pf), old20d, old20d);
      await reconcilePending(); // archives to replay/replay-<now>-...
      const replayDir = path.join(process.env.WEBHOOK_STATE_DIR, "replay");
      const prunedNow = pruneExpiredArtifacts(Date.now());
      const keptImmediately = fs.readdirSync(replayDir).filter((f) => f.startsWith("replay-")).length;
      const prunedLater = pruneExpiredArtifacts(Date.now() + 15 * 86400 * 1000);
      const afterLater = fs.readdirSync(replayDir).filter((f) => f.startsWith("replay-")).length;
      console.log(JSON.stringify({ legacyStillThere, legacyMigrated, dupRes, prunedNow, keptImmediately, prunedLater, afterLater }));
    `;
    const res = runNode(h.runnerPath, script, h.env);
    expect(res.status).toBe(0);
    const out = JSON.parse(res.stdout.trim());
    expect(out.legacyStillThere).toBe(false);
    expect(out.legacyMigrated).toBe(true);
    expect(out.dupRes.status).toBe('duplicate_noop');
    expect(out.prunedNow.replay_pruned).toBe(0);
    expect(out.keptImmediately).toBe(1);
    expect(out.prunedLater.replay_pruned).toBe(1);
    expect(out.afterLater).toBe(0);
  });

  test('Pass-3 fix: migrateLegacyLedgers propagates staging disk write errors and keeps legacy .jsonl active', () => {
    const h = setupWebhookRunner(`#!/usr/bin/env bash
exit 0
`);
    const legacyPath = writeFile(h.state, 'ledger/social.jsonl', JSON.stringify({ eventId: 'ev_disk_fail', slug: 'media/mentions/x', status: 'complete' }) + '\n');
    expect(existsSync(legacyPath)).toBe(true);
    // Block staging by making ledger/ read-only (0o500) so mkdirSync(.migrating-*) fails with EACCES
    chmodSync(join(h.state, 'ledger'), 0o500);
    try {
      const res = runNode(h.runnerPath, 'await import(process.env.RUNNER_URL); console.log("SHOULD_NOT_REACH");', h.env);
      expect(res.status).not.toBe(0);
      expect(res.stdout).not.toContain('SHOULD_NOT_REACH');
      expect(existsSync(legacyPath)).toBe(true);
      expect(existsSync(`${legacyPath}.migrated`)).toBe(false);
    } finally {
      chmodSync(join(h.state, 'ledger'), 0o700);
    }
  });
});

describe('Finding 10: webhook-transforms/SKILL.md hardening_docs reconciliation (preserving <4 KB lock)', () => {
  test('keeps webhook-transforms/SKILL.md byte-identical while making hardening_docs active in runtime loaders and reconciling _dead-letter/', async () => {
    // Hard invariant: SKILL.md stays byte-identical (all 3,197 bytes are inside [0, 4096))
    const raw = readFileSync(join(ROOT, 'skills/webhook-transforms/SKILL.md'));
    expect(raw.length).toBe(3197);
    expect(createHash('sha256').update(raw).digest('hex')).toBe('41dd76d245a4fde09eec06beac52cc49f588564cd35445c2679e774a4b620393');

    // Companion hardening.md explicitly reconciles & supersedes locked _dead-letter/{timestamp}.md line
    const hardeningText = readFileSync(join(ROOT, 'skills/webhook-transforms/hardening.md'), 'utf8');
    expect(hardeningText).toContain('_dead-letter/{timestamp}.md');
    expect(hardeningText).toMatch(/supersede/i);

    // Frontmatter parser reads hardening_docs
    const fm = parseSkillFrontmatter(raw.toString('utf8'));
    expect(fm?.hardening_docs).toEqual(['hardening.md', 'RUNNER.md']);

    // MCP get_skill (getSkillDetail) surfaces hardening_docs AND inlines authoritative override into body
    const localCtx = { remote: false, scopes: ['read', 'write', 'admin'] } as unknown as OperationContext;
    const detail = getSkillDetail(localCtx, join(ROOT, 'skills'), 'webhook-transforms');
    expect(detail.frontmatter.hardening_docs).toEqual(['hardening.md', 'RUNNER.md']);
    expect(detail.body).toContain('Authoritative Hardening Doc');
    expect(detail.body).toContain('hardening.md');

    // Verified public bundled skill (webhook-transforms) IS approved over remote legacy get_skill too
    const remoteCtx = { remote: true, scopes: ['read'] } as unknown as OperationContext;
    const remoteWtDetail = getSkillDetail(remoteCtx, join(ROOT, 'skills'), 'webhook-transforms');
    expect(remoteWtDetail.frontmatter.hardening_docs).toContain('hardening.md');
    expect(remoteWtDetail.body).toContain('Authoritative Hardening Doc: hardening.md');

    // Path traversal inside hardening_docs MUST fail closed (never leak outside file, never serve unoverridden SKILL.md)
    const evilRoot = makeTmp('gbrain-6161-hdocs-');
    writeFile(evilRoot, 'secret.md', 'TOP_SECRET_OUTSIDE_SKILL\n');
    writeFile(
      evilRoot,
      'evil-skill/SKILL.md',
      '---\nname: evil-skill\ndescription: test\nhardening_docs:\n  - ../secret.md\n  - hardening.md\n---\n# Evil\n',
    );
    writeFile(evilRoot, 'evil-skill/hardening.md', 'SAFE_HARDENING_OVERRIDE\n');
    expect(() => getSkillDetail(localCtx, evilRoot, 'evil-skill')).toThrow(/invalid hardening_doc path/i);

    // Missing declared companion doc MUST fail closed (never serve unoverridden SKILL.md)
    const missingRoot = makeTmp('gbrain-6161-hdocs-missing-');
    writeFile(missingRoot, 'partial-skill/SKILL.md', '---\nname: partial-skill\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Conflicting legacy body\n');
    expect(() => getSkillDetail(localCtx, missingRoot, 'partial-skill')).toThrow(/which is missing/i);
    expect(() => getSkillDetail(remoteCtx, missingRoot, 'partial-skill')).toThrow(/which is missing/i);

    // Custom host skill with companion doc works locally, but MUST fail closed over remote SKILL.md-only grant (never broaden grant)
    const customRoot = makeTmp('gbrain-6161-hdocs-custom-');
    writeFile(customRoot, 'custom-skill/SKILL.md', '---\nname: custom-skill\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Custom\n');
    writeFile(customRoot, 'custom-skill/hardening.md', 'PRIVATE_OPERATOR_COMPANION\n');
    const customLocal = getSkillDetail(localCtx, customRoot, 'custom-skill');
    expect(customLocal.body).toContain('PRIVATE_OPERATOR_COMPANION');
    expect(() => getSkillDetail(remoteCtx, customRoot, 'custom-skill')).toThrow(/not an approved public bundled asset/i);

    // In-folder symlink inside hardening_docs resolving outside skill dir MUST fail closed
    const symRoot = makeTmp('gbrain-6161-hdocs-sym-');
    writeFile(symRoot, 'outside.md', 'OUTSIDE_SYMLINK_SECRET\n');
    writeFile(symRoot, 'sym-skill/SKILL.md', '---\nname: sym-skill\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Sym\n');
    symlinkSync(join(symRoot, 'outside.md'), join(symRoot, 'sym-skill', 'hardening.md'));
    expect(() => getSkillDetail(localCtx, symRoot, 'sym-skill')).toThrow(/resolves outside the skill folder/i);
    expect(() => getSkillDetail(remoteCtx, symRoot, 'sym-skill')).toThrow(/resolves outside the skill folder/i);

    // Budget cap enforcement: over-budget skill + required hardening_docs MUST fail closed with payload_too_large BEFORE unbounded read
    const capRoot = makeTmp('gbrain-6161-hdocs-cap-');
    writeFile(capRoot, 'cap-skill/SKILL.md', '---\nname: cap-skill\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Cap\n');
    writeFile(capRoot, 'cap-skill/hardening.md', 'X'.repeat(2000) + '\n');
    expect(() => getSkillDetail(localCtx, capRoot, 'cap-skill', { maxBytes: 512 })).toThrow(/exceeds the 512-byte cap/);

    // Pass-3 fix: remote bundled skill whose on-disk hardening.md drifted returns forbidden with actionable sync hint,
    // and an unreadable custom host companion is rejected BEFORE any file read on remote
    const driftRoot = makeTmp('gbrain-6161-hdocs-drift-');
    writeFile(driftRoot, 'webhook-transforms/SKILL.md', readFileSync(join(ROOT, 'skills/webhook-transforms/SKILL.md'), 'utf8'));
    writeFile(driftRoot, 'webhook-transforms/hardening.md', readFileSync(join(ROOT, 'skills/webhook-transforms/hardening.md'), 'utf8') + '\n# drifted\n');
    writeFile(driftRoot, 'webhook-transforms/RUNNER.md', readFileSync(join(ROOT, 'skills/webhook-transforms/RUNNER.md'), 'utf8'));
    expect(() => getSkillDetail(remoteCtx, driftRoot, 'webhook-transforms')).toThrow(/differs from the verified public bundled copy/i);
    const noReadRoot = makeTmp('gbrain-6161-hdocs-noread-');
    writeFile(noReadRoot, 'custom-noread/SKILL.md', '---\nname: custom-noread\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Custom\n');
    const unreadable = writeFile(noReadRoot, 'custom-noread/hardening.md', 'SECRET\n');
    chmodSync(unreadable, 0o000);
    try {
      expect(() => getSkillDetail(remoteCtx, noReadRoot, 'custom-noread')).toThrow(/not an approved public bundled asset/i);
    } finally {
      chmodSync(unreadable, 0o600);
    }

    // CLI gbrain bundled-skill webhook-transforms surfaces authoritative hardening override
    const home = makeTmp('gbrain-6161-bundled-');
    const cliOut = await runCli(['bundled-skill', 'webhook-transforms'], {
      env: { HOME: home, GBRAIN_HOME: home },
      cwd: home,
    });
    expect(cliOut.exitCode).toBe(0);
    expect(cliOut.stdout).toContain('Authoritative');
    expect(cliOut.stdout).toContain('webhook-transforms/hardening.md');
    expect(cliOut.stdout).toContain('webhook-transforms/RUNNER.md');
    const cliJson = await runCli(['bundled-skill', 'webhook-transforms', '--json'], {
      env: { HOME: home, GBRAIN_HOME: home },
      cwd: home,
    });
    expect(cliJson.exitCode).toBe(0);
    const parsedJson = JSON.parse(cliJson.stdout) as { hardening_docs?: Array<{ doc: string; asset: string }> };
    expect(parsedJson.hardening_docs?.map((d) => d.doc)).toEqual(['hardening.md', 'RUNNER.md']);
  });

  test('getLegacySharedSkill fails closed when declared hardening_doc is absent/unapproved and inlines it when approved', async () => {
    const dir = makeTmp('gbrain-6161-legacy-shared-');
    await withEnv({ GBRAIN_HOME: join(dir, 'home'), DATABASE_URL: undefined }, async () => {
      const isolated = await isolatedSharedSkillsEngine();
      const engine = isolated.engine;
      try {
        const root = join(dir, 'default');
        mkdirSync(root, { recursive: true });
        await engine.executeRaw('UPDATE sources SET local_path=$1 WHERE id=$2', [root, 'default']);
        await claimWorktree(engine, 'default', root);
        await activateSharedSkillPersistence(engine, { confirmQuiesced: true });
        await engine.setConfig('mcp.publish_skills', 'true');
        const local: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: false,
          sourceId: 'default',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
        };
        const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', ['default']);
        // 1) Skill published with SKILL.md ONLY (missing declared hardening.md) -> MUST fail closed
        await submitSharedSkillMutation(local, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: null,
          source_id: 'default',
          source_incarnation: source.incarnation,
          pack_id: 'example-pack',
          name: 'partial-override',
          files: [{
            path: 'skills/partial-override/SKILL.md',
            content: '---\nname: partial-override\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Legacy conflicting instructions\n',
            file_class: 'prose',
          }],
        });
        await expect(getLegacySharedSkill(local, 'partial-override')).rejects.toThrow(/not published or approved/i);

        // 2) Once publisher explicitly approves 'reference' class, skill published with hardening.md succeeds over remote
        const pol1 = await getSharedSkillPolicy(local, 'default');
        await setSharedSkillPolicy(local, 'default', {
          ...pol1.policy,
          enabled: true,
          classes: ['prose', 'reference'],
        }, pol1.policy_epoch);
        await submitSharedSkillMutation(local, 'put_skill', {
          request_id: randomUUID(),
          expected_revision: null,
          source_id: 'default',
          source_incarnation: source.incarnation,
          pack_id: 'example-pack',
          name: 'full-override',
          files: [
            {
              path: 'skills/full-override/SKILL.md',
              content: '---\nname: full-override\ndescription: test\nhardening_docs:\n  - hardening.md\n---\n# Base body\n',
              file_class: 'prose',
              depends_on: ['skills/full-override/hardening.md'],
            },
            {
              path: 'skills/full-override/hardening.md',
              content: '# Override\nNEVER write raw payloads into synced brain.\n',
              file_class: 'reference',
            },
          ],
        });
        const provider = new GBrainOAuthProvider({ sql: sqlQueryForEngine(engine), transaction: (fn) => engine.transaction((tx) => fn(sqlQueryForEngine(tx))) });
        const createdClient = await provider.registerClientManual(`skill-reader-example-${randomUUID()}`, ['client_credentials'], 'read', [], 'default');
        await engine.executeRaw('UPDATE oauth_clients SET allowed_operations=$1::text[] WHERE client_id=$2', [['get_skill', 'get_skill_asset'], createdClient.clientId]);
        const remoteReader: OperationContext = {
          engine,
          config: { engine: 'pglite' },
          remote: true,
          sourceId: 'default',
          dryRun: false,
          logger: { info() {}, warn() {}, error() {} },
          auth: {
            token: '',
            clientId: createdClient.clientId,
            principal: { kind: 'oauth_client', id: createdClient.clientId },
            scopes: ['read'],
            sourceId: 'default',
            allowedSources: ['default'],
            allowedOperations: ['get_skill', 'get_skill_asset'],
          },
        };
        const full = await getLegacySharedSkill(remoteReader, 'full-override');
        expect(full.body).toContain('Authoritative Hardening Doc: hardening.md');
        expect(full.body).toContain('NEVER write raw payloads into synced brain.');

        // 3) If publisher later narrows policy back to prose-only, remote MUST fail closed (never serve unoverridden SKILL.md)
        const pol2 = await getSharedSkillPolicy(local, 'default');
        await setSharedSkillPolicy(local, 'default', {
          ...pol2.policy,
          enabled: true,
          classes: ['prose'],
        }, pol2.policy_epoch);
        await expect(getLegacySharedSkill(remoteReader, 'full-override')).rejects.toThrow(/not published or approved/i);
      } finally {
        await disposePersistenceConsumer(engine);
        await isolated.close();
      }
    });
  });
});

describe('Finding 11: article-enrichment/SKILL.md snapshot-self hash & locked compare-and-replace (<16,384 B, [0, 4096) locked)', () => {
  test('hashes snapshot itself (not separate live read), performs flock-guarded compare-and-replace, and preserves size + [0, 4096) lock', () => {
    const skillBytes = readFileSync(join(ROOT, 'skills/article-enrichment/SKILL.md'));
    expect(skillBytes.length).toBeLessThan(16384);
    expect(createHash('sha256').update(skillBytes.subarray(0, 4096)).digest('hex')).toBe(
      '483211fc1fdbb2b96c05172ea3c47003e1a7b43a3e23946f731b997fa591949b',
    );
    const skillText = skillBytes.toString('utf8');
    expect(skillText).toContain('--expected-revision');
    expect(skillText).toMatch(/Exclusive single-writer offline checkout only/i);

    // Step 3.1: single-read snapshot + hash of snapshot bytes (never separate live read)
    const snapBlock = fenceContaining('skills/article-enrichment/SKILL.md', 'BEFORE_SHA=$(');
    const snapPy = extractPythonHeredoc(snapBlock);
    // Step 3.5: flock-guarded compare-and-replace
    const saveBlock = fenceContaining('skills/article-enrichment/SKILL.md', 'flock');
    const savePy = extractPythonHeredoc(saveBlock);

    const dir = makeTmp('gbrain-6161-art-');
    const brain = join(dir, 'brain');
    const work = join(dir, 'work');
    const outside = join(dir, 'outside');
    mkdirSync(work, { recursive: true });
    mkdirSync(outside, { recursive: true });

    const origBody = '---\nneeds_enrichment: true\n---\n# Title\n\n## Content\nOriginal body.\n';
    const artFile = writeFile(brain, 'media/articles/sample.md', origBody);
    const snapOut = join(work, 'orig.md');

    const rSnap = spawnSync('python3', ['-c', snapPy, brain, artFile, snapOut], { encoding: 'utf8' });
    expect(rSnap.status).toBe(0);
    const beforeSha = rSnap.stdout.trim();
    expect(beforeSha).toBe(createHash('sha256').update(readFileSync(snapOut)).digest('hex'));

    // Concurrent edit occurs before save -> compare-and-replace MUST ABORT without clobbering
    const concurrentBody = origBody + '\nConcurrent human note!\n';
    writeFileSync(artFile, concurrentBody);
    const draftPath = writeFile(work, 'draft.md', '---\nneeds_enrichment: false\n---\nEnriched\n');

    const rConflict = spawnSync('python3', ['-c', savePy, brain, artFile, draftPath, beforeSha], {
      env: { ...process.env, GBRAIN_HOME: dir },
      encoding: 'utf8',
    });
    expect(rConflict.status).not.toBe(0);
    expect(readFileSync(artFile, 'utf8')).toBe(concurrentBody);

    // Re-snapshot current file, then save succeeds atomically
    const rSnap2 = spawnSync('python3', ['-c', snapPy, brain, artFile, snapOut], { encoding: 'utf8' });
    expect(rSnap2.status).toBe(0);
    const sha2 = rSnap2.stdout.trim();
    const rOk = spawnSync('python3', ['-c', savePy, brain, artFile, draftPath, sha2], {
      env: { ...process.env, GBRAIN_HOME: dir },
      encoding: 'utf8',
    });
    expect(rOk.status).toBe(0);
    expect(readFileSync(artFile, 'utf8')).toBe(readFileSync(draftPath, 'utf8'));

    // Symlink swap to outside file -> MUST ABORT without touching outside file
    const victim = writeFile(outside, 'victim.md', 'DO_NOT_TOUCH\n');
    const symArt = join(brain, 'media/articles/sym.md');
    symlinkSync(victim, symArt);
    const victimSha = createHash('sha256').update('DO_NOT_TOUCH\n').digest('hex');
    const rSym = spawnSync('python3', ['-c', savePy, brain, symArt, draftPath, victimSha], {
      env: { ...process.env, GBRAIN_HOME: dir },
      encoding: 'utf8',
    });
    expect(rSym.status).not.toBe(0);
    expect(readFileSync(victim, 'utf8')).toBe('DO_NOT_TOUCH\n');
  });
});

describe('Finding 12: cold-start/hardening.md RDATE recurrence handling', () => {
  test('expands RDATE-only & RRULE+RDATE recurrences (respecting EXDATE) and counts RDATE;VALUE=PERIOD as recurring_skipped_complex', () => {
    const icsBash = fenceContaining('skills/cold-start/hardening.md', 'calendar-selected.jsonl');
    const py = extractPythonHeredoc(icsBash);
    const dir = makeTmp('gbrain-6161-ics-');

    const fmt = (daysAgo: number) => {
      const d = new Date(Date.now() - daysAgo * 86400 * 1000);
      return d.toISOString().slice(0, 10).replace(/-/g, '');
    };
    const oldStart = fmt(365);
    const d1 = fmt(10);
    const d2 = fmt(5);
    const dEx = fmt(3);
    const dRruleAdd = fmt(2);

    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      // 1. RDATE-only recurrence (DTSTART 1 year ago, 3 RDATEs inside window, 1 excluded by EXDATE)
      'BEGIN:VEVENT',
      'UID:rdate-only@example.com',
      `DTSTART:${oldStart}T100000Z`,
      `RDATE:${d1}T100000Z,${d2}T100000Z,${dEx}T100000Z`,
      `EXDATE:${dEx}T100000Z`,
      'SUMMARY:Board Ad-Hoc Sync',
      'END:VEVENT',
      // 2. RDATE;VALUE=PERIOD -> complex, MUST increment recurring_skipped_complex (not silent drop!)
      'BEGIN:VEVENT',
      'UID:rdate-period@example.com',
      `DTSTART:${oldStart}T090000Z`,
      `RDATE;VALUE=PERIOD:${d1}T090000Z/PT1H`,
      'SUMMARY:Complex Period Event',
      'END:VEVENT',
      // 3. RRULE + extra RDATE
      'BEGIN:VEVENT',
      'UID:rrule-plus-rdate@example.com',
      `DTSTART:${d2}T150000Z`,
      'RRULE:FREQ=WEEKLY;COUNT=1',
      `RDATE:${dRruleAdd}T150000Z`,
      'SUMMARY:Weekly Plus Extra',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';

    const icsFile = writeFile(dir, 'cal.ics', ics);
    const emitFile = join(dir, 'cal.jsonl');
    const res = spawnSync('python3', ['-c', py, icsFile, '--emit', emitFile], { encoding: 'utf8' });
    expect(res.status).toBe(0);
    const summary = JSON.parse(res.stdout) as {
      events_in_window: number;
      recurring_active: number;
      recurring_skipped_complex: number;
    };
    const rows = readFileSync(emitFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const rdateOnlyRows = rows.filter((r) => r.uid === 'rdate-only@example.com');
    expect(rdateOnlyRows.map((r) => r.date).sort()).toEqual([d1, d2].sort());
    expect(rdateOnlyRows.every((r) => r.recurring === true)).toBe(true);

    const plusRows = rows.filter((r) => r.uid === 'rrule-plus-rdate@example.com');
    expect(plusRows.map((r) => r.date).sort()).toEqual([d2, dRruleAdd].sort());

    expect(summary.recurring_skipped_complex).toBe(1);
    expect(summary.recurring_active).toBe(4);

    // Same-day distinct timed RDATE occurrences stay distinct, timed EXDATE removes only its exact time, and mixed TZ counts as skipped complex
    const icsTimed = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:same-day-rdate@example.com',
      `DTSTART:${oldStart}T080000Z`,
      `RDATE:${d1}T090000Z,${d1}T140000Z,${d2}T090000Z,${d2}T140000Z`,
      `EXDATE:${d2}T090000Z`,
      'SUMMARY:Same-Day Timed RDATEs',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:mixed-tz-rdate@example.com',
      `DTSTART;TZID=America/New_York:${oldStart}T090000`,
      `RDATE:${d1}T140000Z`,
      'SUMMARY:Mixed TZ RDATE',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const timedFile = writeFile(dir, 'timed.ics', icsTimed);
    const timedEmit = join(dir, 'timed.jsonl');
    const rTimed = spawnSync('python3', ['-c', py, timedFile, '--emit', timedEmit], { encoding: 'utf8' });
    expect(rTimed.status).toBe(0);
    const timedSummary = JSON.parse(rTimed.stdout) as { recurring_active: number; recurring_skipped_complex: number };
    const timedRows = readFileSync(timedEmit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    // d1 has 2 timed occurrences (09:00 & 14:00), d2 has 1 surviving occurrence (14:00 after 09:00 EXDATE) => 3 total!
    expect(timedRows.map((r) => r.date).sort()).toEqual([d1, d1, d2].sort());
    expect(timedRows.map((r) => `${r.date}T${r.time}`).sort()).toEqual([`${d1}T090000`, `${d1}T140000`, `${d2}T140000`].sort());
    expect(timedSummary.recurring_active).toBe(3);
    expect(timedSummary.recurring_skipped_complex).toBe(1);

    // Pass-2 red-team fixes:
    // 1) Timed RECURRENCE-ID cancellation on 09:00 must NOT drop unaffected 14:00 sibling on same day
    // 2) Pure RRULE (no RDATE!) with mixed DTSTART TZID vs UTC EXDATE must count as recurring_skipped_complex
    const icsP2 = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'BEGIN:VEVENT',
      'UID:same-day-override@example.com',
      `DTSTART:${oldStart}T080000Z`,
      `RDATE:${d1}T090000Z,${d1}T140000Z`,
      'SUMMARY:Twice Daily',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:same-day-override@example.com',
      `RECURRENCE-ID:${d1}T090000Z`,
      `DTSTART:${d1}T090000Z`,
      'STATUS:CANCELLED',
      'SUMMARY:Twice Daily (9am cancelled)',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:rrule-mixed-tz@example.com',
      `DTSTART;TZID=America/New_York:${d1}T090000`,
      'RRULE:FREQ=DAILY;COUNT=2',
      `EXDATE:${d2}T140000Z`,
      'SUMMARY:RRULE Mixed TZ',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n') + '\r\n';
    const p2File = writeFile(dir, 'p2.ics', icsP2);
    const p2Emit = join(dir, 'p2.jsonl');
    const rP2 = spawnSync('python3', ['-c', py, p2File, '--emit', p2Emit], { encoding: 'utf8' });
    expect(rP2.status).toBe(0);
    const p2Summary = JSON.parse(rP2.stdout) as { recurring_active: number; recurring_skipped_complex: number; cancelled_skipped: number };
    const p2Rows = readFileSync(p2Emit, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    expect(p2Rows).toHaveLength(1);
    expect(p2Rows[0].date).toBe(d1);
    expect(p2Rows[0].time).toBe('140000');
    expect(p2Summary.recurring_active).toBe(1);
    expect(p2Summary.recurring_skipped_complex).toBe(1);
    expect(p2Summary.cancelled_skipped).toBe(1);
  });
});

describe('Finding 13: perplexity-research/hardening.md requires status == "completed" and usable text', () => {
  test('rejects {}, missing/non-completed status, errors, and empty/whitespace output text while accepting valid completed responses', () => {
    const bashBlock = fenceContaining('skills/perplexity-research/hardening.md', 'api.perplexity.ai/v1/agent');
    const m = bashBlock.match(/jq -e '([\s\S]*?)' "\$TMP_BODY"/);
    expect(m).not.toBeNull();
    const jqFilter = m![1]!;

    const runJq = (payload: unknown) =>
      spawnSync('jq', ['-e', jqFilter], { input: JSON.stringify(payload), encoding: 'utf8' });

    // Every malformed / incomplete / empty response MUST exit non-zero!
    for (const bad of [
      {},
      null,
      [],
      { status: null },
      { status: 'in_progress', output: [{ type: 'message', content: [{ type: 'output_text', text: 'partial' }] }] },
      { status: 'failed' },
      { status: 'completed', output: [] },
      { status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: '   \n\t  ' }] }] },
      { status: 'completed', error: { message: 'upstream error' }, output: [{ type: 'message', content: [{ type: 'output_text', text: 'x' }] }] },
    ]) {
      const r = runJq(bad);
      expect(r.status).not.toBe(0);
    }

    // Valid completed response with usable text & citations MUST exit 0 preserving citation order
    const ok = runJq({
      status: 'completed',
      output: [
        { type: 'message', content: [{ type: 'output_text', text: 'New launch [1] and follow-up [2].' }] },
        {
          type: 'search_results',
          results: [
            { title: 'Second Alpha', url: 'https://z.example.com/1', date: '2026-12-09' },
            { title: 'First Beta', url: 'https://a.example.com/2', date: '2026-12-08' },
          ],
        },
      ],
    });
    expect(ok.status).toBe(0);
    const parsed = JSON.parse(ok.stdout) as { text: string; citations: Array<{ index: number; url: string }> };
    expect(parsed.text).toContain('New launch [1]');
    expect(parsed.citations.map((c) => [c.index, c.url])).toEqual([
      [1, 'https://z.example.com/1'],
      [2, 'https://a.example.com/2'],
    ]);
  });
});
