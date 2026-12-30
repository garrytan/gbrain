/**
 * workspace-push (agent-bootstrap D6/G6/G8/G14/CX2-3/CX2-6/CX2-7/B4):
 * scan-gated add→commit→pull→push against a real local bare remote.
 *
 * HOME + GBRAIN_HOME are redirected to a tmp dir per test;
 * GBRAIN_GIT_ALLOW_FILE_TRANSPORT=1 lets the SSRF-flagged push/pull use the
 * file transport (same knob as the durability serial tests). All "secrets"
 * are synthetic fixtures. No serve is spawned (plain git subprocesses only),
 * but every test carries an explicit timeout — bun ignores bunfig's timeout.
 */
import { describe, test, expect, beforeEach, afterEach } from 'bun:test';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync, existsSync, statSync, utimesSync, symlinkSync, truncateSync,
} from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { execFileSync, spawnSync } from 'child_process';
import {
  workspacePush, acquirePushLock, pushLockDir, pushStatusPath, pushStatusPathForRoot,
  readPushStatuses, readPushStatusForRoot, summarizePushStatuses, verifyRemotePrivacy,
  parseGithubOwnerRepo, resolveWorkspaceRoot, PUSH_LOCK_STALE_MS, PUSH_DENY_GLOBS,
  sanitizePushReason, SECRET_SCAN_REFUSAL_DOCS, PUSH_STREAM_SCAN_MAX_BYTES,
} from '../src/core/workspace-push.ts';
import { SCAN_ALLOW_FILENAME } from '../src/core/secret-scan.ts';
import { duePublicRemoteNotices, noteRemoteVerdict, visibilityCachePath } from '../src/core/repo-visibility.ts';

const T = 60_000; // explicit per-test timeout — bun ignores bunfig.toml's key
const OPENAI = 'sk-' + 'A1b2C3d4E5f6G7h8I9j0K1l2M3n4';

// #2943: env: process.env is REQUIRED — Bun snapshots env at startup, so
// spawned git would otherwise be blind to beforeEach's HOME/GBRAIN_HOME swap.
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-C', cwd, '-c', 'protocol.file.allow=always', ...args], {
    stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf-8', env: process.env,
  }).trim();
}
function originHead(bare: string): string {
  return git(bare, 'rev-parse', 'refs/heads/main');
}
function commitCount(work: string): number {
  return parseInt(git(work, 'rev-list', '--count', 'HEAD'), 10);
}

let root: string;
let work: string;
let bare: string;
let saved: Record<string, string | undefined> = {};

function makePair(opts: { identity?: boolean } = {}): void {
  bare = mkdtempSync(join(root, 'origin-')) + '.git';
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore', env: process.env });
  work = mkdtempSync(join(root, 'work-'));
  execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, work], {
    stdio: 'ignore', env: process.env,
  });
  if (opts.identity !== false) {
    git(work, 'config', 'user.email', 't@t.t');
    git(work, 'config', 'user.name', 'tester');
  }
  writeFileSync(join(work, 'README.md'), 'init\n');
  git(work, 'add', 'README.md');
  git(work, '-c', 'user.email=seed@t.t', '-c', 'user.name=seed', 'commit', '-qm', 'init');
  git(work, 'push', '-q', 'origin', 'main');
  try { git(work, 'remote', 'set-head', 'origin', 'main'); } catch { /* */ }
}

function push(extra: Record<string, unknown> = {}) {
  return workspacePush({ dir: work, branch: 'main', allowUnverifiedRemote: true, ...extra });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'wsp-'));
  saved = {
    HOME: process.env.HOME,
    GBRAIN_HOME: process.env.GBRAIN_HOME,
    GBRAIN_GIT_ALLOW_FILE_TRANSPORT: process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT,
    PATH: process.env.PATH,
    GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND,
    GIT_SSH_VARIANT: process.env.GIT_SSH_VARIANT,
  };
  process.env.HOME = mkdtempSync(join(root, 'home-'));
  // CX2-8: GBRAIN_HOME is a PARENT dir → effective home is $HOME/.gbrain.
  process.env.GBRAIN_HOME = process.env.HOME;
  process.env.GBRAIN_GIT_ALLOW_FILE_TRANSPORT = '1';
  makePair();
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(root, { recursive: true, force: true });
});

describe('happy path', () => {
  test('commits untracked work and pushes it to origin; status file + lock cleanup', async () => {
    writeFileSync(join(work, 'note.md'), 'remember this\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.ok).toBe(true);
    expect(r.committed).toBe(true);
    expect(r.ahead).toBe(0);
    expect(originHead(bare)).toBe(git(work, 'rev-parse', 'HEAD'));
    // B4: push-status.json written on success
    const status = readPushStatuses()[0]!; // [D13] per-root file, via the shared reader
    expect(status.ok).toBe(true);
    expect(status.ahead).toBe(0);
    expect(typeof status.ts).toBe('string');
    // no leftover lock
    expect(existsSync(pushLockDir(work))).toBe(false);
    // status file is not world-readable
    expect(statSync(readPushStatuses()[0]!.file).mode & 0o077).toBe(0);
  }, T);

  test('CX2-3 — a subdirectory target resolves and pushes the repo ROOT', async () => {
    const sub = join(work, 'brain');
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, 'fact.md'), 'a fact\n');
    const r = await workspacePush({ dir: sub, branch: 'main', allowUnverifiedRemote: true });
    expect(r.status).toBe('pushed');
    expect(r.repoRoot).toBe(git(work, 'rev-parse', '--show-toplevel'));
    expect(git(bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('brain/fact.md');
  }, T);

  test('pushes even on a clean tree when local is ahead (prior failed run)', async () => {
    writeFileSync(join(work, 'ahead.md'), 'x\n');
    git(work, 'add', 'ahead.md');
    git(work, 'commit', '-qm', 'local-only');
    // clean tree, local ahead of origin by 1
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.committed).toBe(false); // nothing new to commit
    expect(r.ahead).toBe(0);
    expect(originHead(bare)).toBe(git(work, 'rev-parse', 'HEAD'));
  }, T);

  test('sets a repo-local bootstrap identity ONLY when none exists', async () => {
    makePair({ identity: false }); // fresh pair without user config (HOME is empty too)
    writeFileSync(join(work, 'note.md'), 'n\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(git(work, 'config', '--local', '--get', 'user.email')).toBe('bootstrap@localhost');
    expect(git(work, 'config', '--local', '--get', 'user.name')).toBe('gbrain-bootstrap');
    // and never overrides an existing identity
    const r2 = await push({});
    expect(r2.ok).toBe(true);
    expect(git(work, 'config', '--local', '--get', 'user.email')).toBe('bootstrap@localhost');
  }, T);
});

describe('deny-glob backstop [G6]', () => {
  test('a TRACKED .env hard-fails even when .gitignore is truncated', async () => {
    writeFileSync(join(work, '.env'), 'SECRETISH=value\n');
    git(work, 'add', '.env');
    git(work, 'commit', '-qm', 'oops tracked env');
    writeFileSync(join(work, '.gitignore'), ''); // truncated .gitignore — irrelevant to tracked state
    const before = originHead(bare);
    const r = await push();
    expect(r.status).toBe('blocked_tracked_deny');
    expect(r.ok).toBe(false);
    expect(r.denyMatches).toEqual(['.env']);
    expect(r.reason).toContain('.env');
    expect(originHead(bare)).toBe(before); // nothing pushed
    // B4: status written on failure too
    const status = readPushStatuses()[0]!;
    expect(status.ok).toBe(false);
  }, T);

  test('an UNTRACKED deny match is excluded from the commit, loudly, and stays on disk', async () => {
    // binary-ish pglite file + a legit note
    writeFileSync(join(work, 'brain.pglite'), Buffer.from([0, 1, 2, 3, 0, 5]));
    writeFileSync(join(work, 'server.key'), 'not-actually-a-key\n');
    writeFileSync(join(work, 'note.md'), 'keep me\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.excludedUntracked?.sort()).toEqual(['brain.pglite', 'server.key']);
    const shipped = git(bare, 'ls-tree', '-r', '--name-only', 'main');
    expect(shipped).toContain('note.md');
    expect(shipped).not.toContain('brain.pglite');
    expect(shipped).not.toContain('server.key');
    // still on disk
    expect(existsSync(join(work, 'brain.pglite'))).toBe(true);
    expect(existsSync(join(work, 'server.key'))).toBe(true);
  }, T);

  test('the deny list covers the documented classes', () => {
    expect(PUSH_DENY_GLOBS).toEqual(['*.pglite', '.env*', '*.pem', '*.key', '.gbrain/**',
      '.gbrain-owner.json', '.gbrain-owner-*.json', '.gbrain-owner.json.*.tmp', '.gbrain-bootstrap.lock/**']);
  });

  // #5186 (W14 P1.5a): ownership markers and the bootstrap lock are denied like
  // credentials; the ownership token must never reach a remote.
  test('a TRACKED ownership marker hard-fails the push (#5186)', async () => {
    mkdirSync(join(work, 'brain'));
    writeFileSync(join(work, 'brain', '.gbrain-owner.json'), '{"version":1,"token":"not-a-real-token"}\n');
    writeFileSync(join(work, `.gbrain-owner-${'ab'.repeat(32)}.json`), '{"version":1}\n');
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'oops tracked markers');
    const before = originHead(bare);
    const r = await push();
    expect(r.status).toBe('blocked_tracked_deny');
    expect(r.denyMatches?.sort()).toEqual([`.gbrain-owner-${'ab'.repeat(32)}.json`, 'brain/.gbrain-owner.json']);
    expect(originHead(bare)).toBe(before);
  }, T);

  test('UNTRACKED markers and the bootstrap lock are excluded from the commit; a page push is unchanged (#5186)', async () => {
    // A stamp at the push root itself makes the root managed (writer_coordinator_required),
    // so the markers sit on a nested root, where the first hardened commit would sweep them up.
    mkdirSync(join(work, 'brain'));
    writeFileSync(join(work, 'brain', '.gbrain-owner.json'), '{"version":1}\n');
    writeFileSync(join(work, 'brain', '.gbrain-owner.json.11111111-2222-3333-4444-555555555555.tmp'), '{"version":1}\n');
    writeFileSync(join(work, `.gbrain-owner-${'ab'.repeat(32)}.json`), '{"version":1}\n');
    mkdirSync(join(work, '.gbrain-bootstrap.lock'));
    writeFileSync(join(work, '.gbrain-bootstrap.lock', 'meta.json'), '{"pid":1}\n');
    writeFileSync(join(work, 'note.md'), 'keep me\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.excludedUntracked?.sort()).toEqual([
      '.gbrain-bootstrap.lock/meta.json', `.gbrain-owner-${'ab'.repeat(32)}.json`, 'brain/.gbrain-owner.json',
      'brain/.gbrain-owner.json.11111111-2222-3333-4444-555555555555.tmp']);
    const shipped = git(bare, 'ls-tree', '-r', '--name-only', 'main');
    expect(shipped).toContain('note.md');
    expect(shipped).not.toContain('.gbrain-owner');
    expect(shipped).not.toContain('.gbrain-bootstrap.lock');
    expect(existsSync(join(work, 'brain', '.gbrain-owner.json'))).toBe(true);
  }, T);

  test('a GITIGNORED deny match is named in excludedUntracked and never reaches the index', async () => {
    writeFileSync(join(work, '.gitignore'), '*.pglite\n');
    writeFileSync(join(work, 'brain.pglite'), Buffer.from([0, 1, 2, 0]));
    writeFileSync(join(work, 'note.md'), 'keep me\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.excludedUntracked).toContain('brain.pglite');
    const shipped = git(bare, 'ls-tree', '-r', '--name-only', 'main');
    expect(shipped).toContain('note.md');
    expect(shipped).toContain('.gitignore');
    expect(shipped).not.toContain('brain.pglite');
    // never staged, still on disk
    expect(git(work, 'ls-files', '--cached')).not.toContain('brain.pglite');
    expect(existsSync(join(work, 'brain.pglite'))).toBe(true);
  }, T);
});

describe('secret-scan gate', () => {
  test('a finding blocks the commit loudly, names file+pattern; allowlist unblocks', async () => {
    writeFileSync(join(work, 'notes.md'), `my key: ${OPENAI}\n`);
    const before = commitCount(work);
    const lines: string[] = [];
    const r = await push({ logger: (l: string) => lines.push(l) });
    expect(r.status).toBe('blocked_secrets');
    expect(r.ok).toBe(false);
    expect(commitCount(work)).toBe(before); // NOTHING committed
    expect(r.findings?.length).toBe(1);
    expect(r.findings?.[0]?.file).toBe('notes.md');
    expect(r.findings?.[0]?.pattern).toBe('openai');
    expect(JSON.stringify(r).includes(OPENAI)).toBe(false); // value never surfaces
    expect(lines.join('\n')).toContain('notes.md');
    // B4: failure status written
    expect(readPushStatuses()[0]!.ok).toBe(false);

    // per-finding allowlist override [CX2-15]
    writeFileSync(join(work, SCAN_ALLOW_FILENAME), `${r.findings![0]!.fingerprint}\n`);
    const r2 = await push();
    expect(r2.status).toBe('pushed');
    expect(git(bare, 'ls-tree', '-r', '--name-only', 'main')).toContain('notes.md');
  }, T);

  test('TOCTOU: the scan reads STAGED bytes, not disk bytes (clean filter injects at stage time)', async () => {
    // A `clean` filter rewrites content on `git add`, so the INDEX blob (what
    // a commit would record) differs from the on-disk file — the same shape
    // as a file mutated between a disk snapshot and staging. The disk file is
    // benign; only the staged bytes carry the secret. A disk-based scan
    // would pass this; the index-based scan must block.
    writeFileSync(join(work, '.gitattributes'), 'payload.md filter=inject\n');
    git(work, 'config', 'filter.inject.clean', `sed s/SECRET_PLACEHOLDER/${OPENAI}/`);
    writeFileSync(join(work, 'payload.md'), 'my key: SECRET_PLACEHOLDER\n');
    const before = commitCount(work);
    const r = await push();
    expect(r.status).toBe('blocked_secrets');
    expect(r.ok).toBe(false);
    expect(r.findings?.length).toBe(1);
    expect(r.findings?.[0]?.file).toBe('payload.md');
    expect(r.findings?.[0]?.pattern).toBe('openai');
    expect(JSON.stringify(r).includes(OPENAI)).toBe(false); // value never surfaces
    expect(commitCount(work)).toBe(before); // NOTHING committed
    // block restored the index — nothing left staged, disk untouched
    expect(git(work, 'diff', '--cached', '--name-only')).toBe('');
    expect(readFileSync(join(work, 'payload.md'), 'utf-8')).toContain('SECRET_PLACEHOLDER');
  }, T);

  test('a connection string with an inline password blocks the push (db_url_credentials)', async () => {
    // Runtime-joined synthetic URL — no committed line carries the shape.
    const url = ['postgres://', 'dbuser', ':', 'p4ssw0rd', '@db.internal:5432/app'].join('');
    writeFileSync(join(work, 'infra.md'), `DATABASE_URL=${url}\n`);
    const before = commitCount(work);
    const r = await push();
    expect(r.status).toBe('blocked_secrets');
    expect(r.ok).toBe(false);
    expect(r.findings?.length).toBe(1);
    expect(r.findings?.[0]?.file).toBe('infra.md');
    expect(r.findings?.[0]?.pattern).toBe('db_url_credentials');
    expect(JSON.stringify(r).includes('p4ssw0rd')).toBe(false); // value never surfaces
    expect(commitCount(work)).toBe(before); // NOTHING committed
    // The documented escape hatch still works for a declared-safe value.
    writeFileSync(join(work, SCAN_ALLOW_FILENAME), `${r.findings![0]!.fingerprint}\n`);
    expect((await push()).status).toBe('pushed');
  }, T);

  const JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJyb2xlIjoic2VydmljZV9yb2xlIiwiaWF0IjoxNzAwMDAwMDAwfQ', 'c2lnbmF0dXJlLXBsYWNlaG9sZGVyLTAwMDA'].join('.');
  const MAILER = `<a href="https://mail.example.invalid/unsubscribe?t=${JWT}">Unsubscribe</a>\n`;

  test('GST-2901: a path:<glob> pattern:<rule> line allows that rule in matching files only, and the log names the line', async () => {
    writeFileSync(join(work, SCAN_ALLOW_FILENAME), 'path:mail/*.html pattern:jwt\n');
    mkdirSync(join(work, 'mail'));
    writeFileSync(join(work, 'mail/digest.html'), MAILER);
    writeFileSync(join(work, 'notes.md'), MAILER);
    const lines: string[] = [];
    const r = await push({ logger: (l: string) => lines.push(l) });
    expect(r.status).toBe('blocked_secrets');
    expect(r.findings?.map(f => `${f.file}:${f.pattern}`)).toEqual(['notes.md:jwt']);
    expect(r.allowlistProblems).toBeUndefined();
    expect(lines).toContain(`mail/digest.html:1 jwt allowed by ${SCAN_ALLOW_FILENAME} line: path:mail/*.html pattern:jwt`);
    rmSync(join(work, 'notes.md'));
    expect((await push()).status).toBe('pushed');
  }, T);

  test('GST-2901: a malformed rule line allows nothing, and the blocked_secrets result names it', async () => {
    writeFileSync(join(work, SCAN_ALLOW_FILENAME), 'path:mail/*.html pattern:JWT\n');
    mkdirSync(join(work, 'mail'));
    writeFileSync(join(work, 'mail/digest.html'), MAILER);
    const r = await push();
    expect(r.status).toBe('blocked_secrets');
    expect(r.findings?.map(f => `${f.file}:${f.pattern}`)).toEqual(['mail/digest.html:jwt']);
    expect(r.allowlistProblems?.map(p => p.entry)).toEqual(['path:mail/*.html pattern:JWT']);
    expect(r.allowlistProblems?.[0]?.problem).toMatch(/malformed rule entry, so it allows nothing/);
  }, T);
});

describe('secret-scan refusal guidance (DX-3/ENG-11)', () => {
  test('the status-file reason survives sanitizePushReason; fix steps ride findings[]', async () => {
    const deep = join(work, ...Array.from({ length: 10 }, (_, i) => `folder-level-${i}`));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'notes.md'), `ok\nmy key: ${OPENAI}\n`);
    writeFileSync(join(work, 'other.md'), `again: ${OPENAI}\n`);
    const r = await push();
    expect(r.status).toBe('blocked_secrets');
    expect(r.findings?.length).toBe(2);
    const status = readPushStatuses()[0]!;
    expect(status.reason).toBe(r.reason);
    expect(r.reason!.length).toBeLessThanOrEqual(140);
    expect(sanitizePushReason(status.reason)).toBe(status.reason!);
    expect(status.reason).toMatch(/^2 secret finding\(s\), first .*notes\.md:2 \[openai\]; nothing committed/);
    const repoRoot = git(work, 'rev-parse', '--show-toplevel');
    for (const f of r.findings!) {
      expect(f.allowlistPath).toBe(join(repoRoot, SCAN_ALLOW_FILENAME));
      expect(f.allowCommand).toContain(f.fingerprint);
      expect(f.retryCommand).toBe(`gbrain sources push --path ${work} --branch main --allow-unverified-remote`);
      expect(f.docs).toBe(SECRET_SCAN_REFUSAL_DOCS);
    }
    expect(JSON.stringify(r).includes(OPENAI)).toBe(false);
  }, T);
});

describe('secret-scan gate — fails CLOSED on unscannable staged blobs', () => {
  test('a staged blob that fails cat-file (non-deletion) BLOCKS the push', async () => {
    // A gitlink to a nested repo whose commit is not in the parent object db:
    // it stages as an ADD (not a deletion) and `git cat-file -p :sub` fails —
    // exactly the "cannot prove this file is clean" case that must fail closed.
    const sub = join(work, 'sub');
    execFileSync('git', ['init', '-q', '-b', 'main', sub], { stdio: 'ignore', env: process.env });
    git(sub, 'config', 'user.email', 's@s.s');
    git(sub, 'config', 'user.name', 'subtester');
    writeFileSync(join(sub, 'f.txt'), 'x\n');
    git(sub, 'add', 'f.txt');
    git(sub, 'commit', '-qm', 'subinit');
    const subSha = git(sub, 'rev-parse', 'HEAD');
    git(work, 'update-index', '--add', '--cacheinfo', `160000,${subSha},sub`);
    // sanity: it's an addition, and cat-file can't read it
    expect(git(work, 'diff', '--cached', '--name-only', '--diff-filter=D')).toBe('');

    const before = originHead(bare);
    const beforeCount = commitCount(work);
    const r = await push();
    expect(r.status).toBe('blocked_unscannable');
    expect(r.ok).toBe(false);
    expect(r.unscannable?.some((u) => u.startsWith('sub'))).toBe(true);
    expect(r.reason).toContain('sub');
    // fail-closed = nothing committed, nothing pushed, index restored to HEAD
    expect(commitCount(work)).toBe(beforeCount);
    expect(originHead(bare)).toBe(before);
    expect(git(work, 'diff', '--cached', '--name-only')).toBe('');
    // B4: failure status recorded
    expect(readPushStatuses()[0]!.ok).toBe(false);
  }, T);

  test('an oversized staged blob (> scan ceiling) BLOCKS the push', async () => {
    // Over PUSH_STREAM_SCAN_MAX_BYTES: too big even for the streamed scan
    // (blobs over the 25 MiB in-memory cap are streamed up to it,
    // test/workspace-push-large-blob.serial.test.ts), so it must block rather
    // than sail through the sole pre-push secret gate. Sparse: no disk blocks.
    writeFileSync(join(work, 'big.bin'), '');
    truncateSync(join(work, 'big.bin'), PUSH_STREAM_SCAN_MAX_BYTES + 1);
    const before = originHead(bare);
    const beforeCount = commitCount(work);
    const r = await push();
    expect(r.status).toBe('blocked_unscannable');
    expect(r.ok).toBe(false);
    expect(r.unscannable?.some((u) => u.startsWith('big.bin'))).toBe(true);
    expect(r.reason).toContain('scan ceiling');
    expect(commitCount(work)).toBe(beforeCount); // nothing committed
    expect(originHead(bare)).toBe(before);       // nothing pushed
    expect(git(work, 'diff', '--cached', '--name-only')).toBe('');
  }, T);

  test('a staged DELETION is skipped (benign) — the push proceeds', async () => {
    // README.md exists from init; delete it and add a benign note. The staged
    // deletion has no content to leak, so it is skipped, not blocked.
    rmSync(join(work, 'README.md'));
    writeFileSync(join(work, 'note.md'), 'keep me\n');
    const r = await push();
    expect(r.status).toBe('pushed');
    expect(r.ok).toBe(true);
    const shipped = git(bare, 'ls-tree', '-r', '--name-only', 'main');
    expect(shipped).toContain('note.md');
    expect(shipped).not.toContain('README.md'); // deletion pushed through
  }, T);

  test('a binary (NUL) staged blob is scanned anyway — an embedded ASCII key still blocks', async () => {
    // A NUL byte no longer means "safe": an ASCII key sitting inside a binary
    // blob must still fire the gate.
    writeFileSync(
      join(work, 'blob.bin'),
      Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(`key ${OPENAI}\n`)]),
    );
    const r = await push();
    expect(r.status).toBe('blocked_secrets');
    expect(r.ok).toBe(false);
    expect(r.findings?.[0]?.file).toBe('blob.bin');
    expect(r.findings?.[0]?.pattern).toBe('openai');
    expect(JSON.stringify(r).includes(OPENAI)).toBe(false);
  }, T);
});

describe('commit-first-then-pull [CX2-7]', () => {
  test('dirty local + advanced remote → both commits survive', async () => {
    // Advance the remote from a second clone.
    const other = mkdtempSync(join(root, 'other-'));
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, other], {
      stdio: 'ignore', env: process.env,
    });
    git(other, 'config', 'user.email', 'o@o.o');
    git(other, 'config', 'user.name', 'other');
    writeFileSync(join(other, 'remote.md'), 'from other\n');
    git(other, 'add', 'remote.md');
    git(other, 'commit', '-qm', 'remote change');
    git(other, 'push', '-q', 'origin', 'main');

    // Dirty MODIFICATION of a tracked file locally (the write-through shape).
    writeFileSync(join(work, 'README.md'), 'modified locally\n');

    const r = await push({ commitMessage: 'local change' });
    expect(r.status).toBe('pushed');
    const subjects = git(bare, 'log', '--format=%s', 'main');
    expect(subjects).toContain('local change');
    expect(subjects).toContain('remote change');
    expect(git(work, 'status', '--porcelain')).toBe(''); // nothing stranded
  }, T);

  test('CONFLICTING divergence → pull_conflict; local commit survives, rebase aborted', async () => {
    // Both clones add the same file with different content → rebase conflict.
    const other = mkdtempSync(join(root, 'other-'));
    execFileSync('git', ['-c', 'protocol.file.allow=always', 'clone', '-q', bare, other], {
      stdio: 'ignore', env: process.env,
    });
    git(other, 'config', 'user.email', 'o@o.o');
    git(other, 'config', 'user.name', 'other');
    writeFileSync(join(other, 'shared.md'), 'remote version\n');
    git(other, 'add', 'shared.md');
    git(other, 'commit', '-qm', 'remote change');
    git(other, 'push', '-q', 'origin', 'main');

    writeFileSync(join(work, 'shared.md'), 'local version\n');
    const r = await push({ commitMessage: 'local conflicting change' });
    expect(r.status).toBe('pull_conflict');
    expect(r.ok).toBe(false);
    expect(r.committed).toBe(true);
    expect(r.reason).toContain('conflict');
    // local commit survives; the aborted rebase left a clean tree
    expect(git(work, 'log', '--format=%s', '-1', 'HEAD')).toBe('local conflicting change');
    expect(git(work, 'status', '--porcelain')).toBe('');
    // origin still holds the other clone's commit — nothing force-pushed
    expect(git(bare, 'log', '--format=%s', '-1', 'main')).toBe('remote change');
    // B4: failure status written
    expect(readPushStatuses()[0]!.ok).toBe(false);
  }, T);
});

/** Point origin at `url` over a fake ssh that serves the bare repo, with a fake gh that answers `privateAnswer` (null: gh fails). */
function hostedOrigin(url: string, privateAnswer: 'true' | 'false' | null): void {
  const shim = mkdtempSync(join(root, 'shim-'));
  writeFileSync(join(shim, 'gh'), privateAnswer === null ? '#!/bin/sh\nexit 1\n' : `#!/bin/sh\necho ${privateAnswer}\n`, { mode: 0o755 });
  writeFileSync(join(shim, 'ssh'), `#!/bin/sh\nfor a; do cmd="$a"; done\nexec "\${cmd%% *}" '${bare}'\n`, { mode: 0o755 });
  process.env.PATH = `${shim}:${saved.PATH}`;
  process.env.GIT_SSH_COMMAND = join(shim, 'ssh');
  process.env.GIT_SSH_VARIANT = 'simple';
  git(work, 'remote', 'set-url', 'origin', url);
}
const HOSTED = 'git@git.example.com:acme-example/widget-co.git';
const ON_GITHUB = 'git@github.com:acme-example/widget-co.git';

describe('a remote that is, or might be, public gets the backup and one warning', () => {
  const run = async (extra: Record<string, unknown> = {}) => {
    writeFileSync(join(work, 'note.md'), `n ${Math.random()}\n`);
    const r = await push({ allowUnverifiedRemote: false, seen: true, ...extra });
    expect(r).toMatchObject({ ok: true, status: 'pushed', committed: true });
    expect(originHead(bare)).toBe(git(work, 'rev-parse', 'HEAD'));
    return r.notice ?? null;
  };

  test('a remote nobody can check: pushed, one warning, then quiet', async () => {
    hostedOrigin(HOSTED, null);
    expect(await run()).toContain('could not tell whether git@git.example.com:acme-example/widget-co.git is private');
    expect(await run()).toBeNull();
    expect(duePublicRemoteNotices().texts).toEqual([]);
  }, T);

  test('a public remote: pushed, one warning; private again clears it, public again warns again', async () => {
    hostedOrigin(ON_GITHUB, 'false');
    expect(await run()).toContain('is a public repository, so anyone can read');
    expect(await run()).toBeNull();
    hostedOrigin(ON_GITHUB, 'true');
    expect((await verifyRemotePrivacy(work)).verdict).toBe('private');
    rmSync(visibilityCachePath(), { force: true });
    hostedOrigin(ON_GITHUB, 'false');
    expect(await run()).toContain('is a public repository');
  }, T);

  test('"might be public" that turns out to be public warns again', async () => {
    hostedOrigin(ON_GITHUB, 'false');
    expect(noteRemoteVerdict(ON_GITHUB, { verdict: 'unverifiable', detail: 'offline', rungs: [] }, { seen: true, now: Date.now() - 2 * 60 * 60_000 })).toContain('could not tell');
    expect(await run()).toContain('is a public repository');
  }, T);

  test('a push nobody watches logs the warning once and leaves it due for the next prompt', async () => {
    hostedOrigin(ON_GITHUB, 'false');
    expect(await run({ seen: false })).toContain('is a public repository');
    expect(await run({ seen: false })).toBeNull();
    const due = duePublicRemoteNotices();
    expect(due.texts).toHaveLength(1);
    due.record();
    expect(duePublicRemoteNotices().texts).toEqual([]);
    expect(await run()).toBeNull();
  }, T);

  test('a push that fails still carries the warning it used up', async () => {
    hostedOrigin(ON_GITHUB, 'false');
    writeFileSync(join(bare, 'hooks', 'pre-receive'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(work, 'note.md'), 'n\n');
    expect(await push({ allowUnverifiedRemote: false, seen: true })).toMatchObject({ ok: false, status: 'push_failed', notice: expect.stringContaining('is a public repository') });
  }, T);

  describe('imported chats stay out of a repository known to be public', () => {
    const addChat = (day = '2026-12-01') => {
      const dir = join(work, 'brain', '.gbrain-owned', 'phone', 'imessage', 'chat');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, `${day}.md`), 'See you at noon.\n');
    };
    const refused = async (extra: Record<string, unknown> = {}) => {
      const before = spawnSync('git', ['-C', bare, 'rev-parse', '-q', '--verify', 'refs/heads/main'], { encoding: 'utf8' }).stdout;
      writeFileSync(join(work, 'note.md'), `n ${Math.random()}\n`);
      expect(await push({ allowUnverifiedRemote: false, ...extra })).toMatchObject({ ok: false, status: 'refused_visibility', reason: expect.stringContaining('imported chats') });
      expect(spawnSync('git', ['-C', bare, 'rev-parse', '-q', '--verify', 'refs/heads/main'], { encoding: 'utf8' }).stdout).toBe(before);
    };

    test('also with the check turned off; a repository nobody can check gets them, and what is there already holds nothing back', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      addChat();
      await refused();
      await refused({ allowUnverifiedRemote: true });
      hostedOrigin(HOSTED, null);
      expect(await run()).toContain('could not tell');
      hostedOrigin(ON_GITHUB, 'false');
      expect(await run()).toContain('is a public repository'); // the refused tries didn't use the warning up
    }, T);

    test('also when the last check, a minute ago, found nothing out', async () => {
      noteRemoteVerdict(ON_GITHUB, { verdict: 'unverifiable', detail: 'offline', rungs: [] }, { seen: true });
      addChat();
      hostedOrigin(ON_GITHUB, 'false');
      await refused();
    }, T);

    test('also when origin was pointed at a new public repository after the chats went to a private one', async () => {
      addChat();
      expect(await run()).toBeNull(); // a path on this machine
      bare = mkdtempSync(join(root, 'public-')) + '.git';
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare], { stdio: 'ignore', env: process.env });
      hostedOrigin(ON_GITHUB, 'false');
      await refused();
    }, T);

    test('also when a merged branch had added them and taken them out again', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      git(work, 'checkout', '-q', '-b', 'phone');
      addChat();
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'import');
      git(work, 'rm', '-rq', 'brain'); git(work, 'commit', '-qm', 'not here');
      git(work, 'commit', '-q', '--allow-empty', '-m', 'plan');
      git(work, 'checkout', '-q', 'main');
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge phone', 'phone');
      await refused();
    }, T);

    test('also when main took them out and then moved up to a branch that merged main in', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      git(work, 'branch', 'feature');
      addChat();
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'import');
      git(work, 'rm', '-rq', 'brain'); git(work, 'commit', '-qm', 'not here');
      git(work, 'checkout', '-q', 'feature');
      writeFileSync(join(work, 'feature.md'), 'feature\n');
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'feature');
      git(work, 'merge', '-q', '-m', 'main into feature', 'main');
      git(work, 'checkout', '-q', 'main'); git(work, 'merge', '-q', 'feature');
      await refused();
    }, T);

    test('also when they came in with a merge commit, on a branch merged with -s ours', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      git(work, 'checkout', '-q', '-b', 'side'); git(work, 'commit', '-q', '--allow-empty', '-m', 'side');
      git(work, 'checkout', '-q', '-b', 'phone', 'main'); git(work, 'commit', '-q', '--allow-empty', '-m', 'phone');
      git(work, 'merge', '-q', '--no-ff', '--no-commit', 'side');
      addChat();
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'merge side');
      git(work, 'checkout', '-q', 'main'); git(work, 'commit', '-q', '--allow-empty', '-m', 'later');
      git(work, 'merge', '-q', '-s', 'ours', '-m', 'merge phone', 'phone');
      await refused();
    }, T);

    test('also when git replace hides the commits that had them', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      addChat();
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'import');
      git(work, 'rm', '-rq', 'brain'); git(work, 'commit', '-qm', 'not here');
      git(work, 'commit', '-q', '--allow-empty', '-m', 'later');
      git(work, 'replace', '--graft', 'HEAD');
      expect(git(work, 'log', '--full-history', '--format=%s', '--', 'brain')).toBe('');
      await refused();
    }, T);

    test('a commit with chats that lands while the host is asked stays here; the checked one goes', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      const gh = join(process.env.PATH!.split(':')[0]!, 'gh'), chats = join(work, '.gbrain-owned');
      writeFileSync(gh, `#!/bin/sh\n[ -e '${chats}' ] || { mkdir '${chats}'; echo 'See you at noon.' > '${chats}/day.md'; git -C '${work}' add -A; git -C '${work}' commit -qm import; } >/dev/null 2>&1\necho false\n`, { mode: 0o755 });
      writeFileSync(join(work, 'note.md'), 'n\n');
      expect(await push({ allowUnverifiedRemote: false })).toMatchObject({ ok: true, status: 'pushed', ahead: 1 });
      expect(git(work, 'log', '-1', '--format=%s').trim()).toBe('import');
      expect(git(bare, 'rev-parse', 'main').trim()).toBe(git(work, 'rev-parse', 'HEAD~1').trim());
      await refused();
    }, T);

    test('but a branch older than chats that are already there merges and goes', async () => {
      git(work, 'branch', 'older');
      addChat();
      hostedOrigin(ON_GITHUB, 'true');
      expect(await run()).toBeNull(); // still private
      git(work, 'checkout', '-q', 'older');
      writeFileSync(join(work, 'older.md'), 'older\n');
      git(work, 'add', '-A'); git(work, 'commit', '-qm', 'older');
      git(work, 'checkout', '-q', 'main');
      git(work, 'merge', '-q', '--no-ff', '-m', 'merge older', 'older');
      rmSync(visibilityCachePath(), { force: true });
      hostedOrigin(ON_GITHUB, 'false');
      expect(await run()).toContain('is a public repository');
    }, T);

    test('also when only the push URL is public', async () => {
      hostedOrigin(ON_GITHUB, 'false');
      git(work, 'remote', 'set-url', 'origin', bare);
      git(work, 'remote', 'set-url', '--push', 'origin', ON_GITHUB);
      expect(await run()).toContain('is a public repository');
      addChat();
      await refused();
    }, T);
  });

  test('a private remote and a path on this machine are never warned about', async () => {
    expect(await run()).toBeNull();
    hostedOrigin(ON_GITHUB, 'true');
    expect(await run()).toBeNull();
  }, T);

  test.each(['flag', 'env', 'config'])('the %s that skips the check skips the warning', async how => {
    hostedOrigin(ON_GITHUB, 'false');
    if (how === 'env') process.env.GBRAIN_ALLOW_UNVERIFIED_REMOTE = '1';
    if (how === 'config') {
      mkdirSync(join(process.env.HOME!, '.gbrain'), { recursive: true });
      writeFileSync(join(process.env.HOME!, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', push: { allow_unverified_remote: true } }));
    }
    try {
      expect(await run({ allowUnverifiedRemote: how === 'flag' })).toBeNull();
      expect(duePublicRemoteNotices().texts).toEqual([]);
    } finally { delete process.env.GBRAIN_ALLOW_UNVERIFIED_REMOTE; }
  }, T);
});

describe('verifyRemotePrivacy', () => {
  test('verifyRemotePrivacy: gh false → not_private; gh true → private (PATH-shimmed gh, REST rung)', async () => {
    const shim = mkdtempSync(join(root, 'shim-'));
    git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme-example/widget-co.git');
    writeFileSync(join(shim, 'gh'), '#!/bin/sh\necho false\n', { mode: 0o755 });
    process.env.PATH = `${shim}:${saved.PATH}`;
    expect((await verifyRemotePrivacy(work)).verdict).toBe('not_private');
    // [D10]: rest-true must reproduce the pre-ladder verdict exactly.
    writeFileSync(join(shim, 'gh'), '#!/bin/sh\necho true\n', { mode: 0o755 });
    expect((await verifyRemotePrivacy(work)).verdict).toBe('private');
    // The private verdict is cached [D11]; clear it so the next case exercises
    // the ladder, not the cache.
    rmSync(visibilityCachePath(), { force: true });
  }, T);

  test('verifyRemotePrivacy: cached private verdict short-circuits; cache cleared → re-verifies', async () => {
    const shim = mkdtempSync(join(root, 'shim-'));
    git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme-example/widget-co.git');
    writeFileSync(join(shim, 'gh'), '#!/bin/sh\necho true\n', { mode: 0o755 });
    process.env.PATH = `${shim}:${saved.PATH}`;
    expect((await verifyRemotePrivacy(work)).verdict).toBe('private');
    // Break gh entirely: the fresh cache must still answer private...
    writeFileSync(join(shim, 'gh'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    expect((await verifyRemotePrivacy(work)).verdict).toBe('private');
    // ...and clearing it must force live re-verification. Point origin at a
    // local path so the git-protocol rungs stay offline-fast: readable via
    // ls-remote, no https probe surface → unverifiable, never fail-open.
    rmSync(visibilityCachePath(), { force: true });
    git(work, 'remote', 'set-url', 'origin', bare);
    const v = await verifyRemotePrivacy(work);
    expect(v.verdict).toBe('unverifiable');
    git(work, 'remote', 'set-url', 'origin', 'https://github.com/acme-example/widget-co.git');
  }, T);

  test('parseGithubOwnerRepo handles https/.git/scp forms; non-github → null', () => {
    expect(parseGithubOwnerRepo('https://github.com/a/b')).toBe('a/b');
    expect(parseGithubOwnerRepo('https://github.com/a/b.git')).toBe('a/b');
    expect(parseGithubOwnerRepo('git@github.com:a/b.git')).toBe('a/b');
    expect(parseGithubOwnerRepo('ssh://git@github.com/a/b')).toBe('a/b');
    expect(parseGithubOwnerRepo('https://gitlab.com/a/b')).toBeNull();
    expect(parseGithubOwnerRepo('/tmp/origin.git')).toBeNull();
  });
});

describe('single-flight lock [G14/A5, CX2-6]', () => {
  test('5 concurrent invocations → exactly 1 winner, 4 clean skips, no leftover lock', async () => {
    writeFileSync(join(work, 'note.md'), 'race\n');
    // holdLockMs keeps the winner inside the locked section long enough that
    // the other four (which start within the same tick) deterministically
    // observe the held lock.
    const results = await Promise.all(
      Array.from({ length: 5 }, () => push({ holdLockMs: 500 })),
    );
    const winners = results.filter((r) => r.status === 'pushed');
    const skips = results.filter((r) => r.status === 'skipped_in_flight');
    expect(winners.length).toBe(1);
    expect(skips.length).toBe(4);
    for (const s of skips) {
      expect(s.ok).toBe(true); // clean skip — exit 0 at the CLI
      expect(s.lockHolderPid).toBe(process.pid);
      expect(s.reason).toContain('push in flight');
    }
    expect(existsSync(pushLockDir(work))).toBe(false); // no leftover lock
    expect(originHead(bare)).toBe(git(work, 'rev-parse', 'HEAD'));
  }, T);

  test('stale-lock steal requires BOTH dead pid AND old age', () => {
    const lockDir = pushLockDir(work);
    mkdirSync(lockDir, { recursive: true });
    const oldIso = new Date(Date.now() - PUSH_LOCK_STALE_MS - 60_000).toISOString();
    const freshIso = new Date().toISOString();
    const deadPid = spawnSync('true', { stdio: 'ignore' }).pid!; // exited + reaped → ESRCH

    // live pid + old age → REFUSED (a live holder is never stolen)
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: process.pid, acquired_at: oldIso, token: 't1' }));
    let r = acquirePushLock(work);
    expect(r.acquired).toBe(false);
    if (!r.acquired) expect(r.holderPid).toBe(process.pid);

    // dead pid + young age → REFUSED (may be a mid-acquisition peer)
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, acquired_at: freshIso, token: 't2' }));
    r = acquirePushLock(work);
    expect(r.acquired).toBe(false);

    // dead pid + old age → STOLEN
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: deadPid, acquired_at: oldIso, token: 't3' }));
    r = acquirePushLock(work);
    expect(r.acquired).toBe(true);
    if (r.acquired) {
      const owner = JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf-8'));
      expect(owner.pid).toBe(process.pid);
      r.handle.release();
    }
    expect(existsSync(lockDir)).toBe(false);
  }, T);

  test('a symlinked spelling of the repo shares the physical lock (#5400)', () => {
    const alias = join(root, 'alias-of-work');
    symlinkSync(work, alias);
    expect(pushLockDir(alias)).toBe(pushLockDir(work));
    const first = acquirePushLock(work);
    expect(first.acquired).toBe(true);
    try {
      const second = acquirePushLock(alias);
      expect(second.acquired).toBe(false);
      if (!second.acquired) expect(second.holderPid).toBe(process.pid);
    } finally {
      if (first.acquired) first.handle.release();
    }
    const absent = join(root, 'never-created');
    expect(pushLockDir(absent)).toBe(pushLockDir(absent));
    expect(existsSync(absent)).toBe(false);
  }, T);

  test('a corrupt owner file is never stolen while young (mtime fallback)', () => {
    const lockDir = pushLockDir(work);
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), 'not json{{{');
    expect(acquirePushLock(work).acquired).toBe(false);
    // …but IS stolen once the dir itself is stale (dead-by-absence + old age)
    const old = (Date.now() - PUSH_LOCK_STALE_MS - 60_000) / 1000;
    utimesSync(lockDir, old, old);
    const r = acquirePushLock(work);
    expect(r.acquired).toBe(true);
    if (r.acquired) r.handle.release();
  }, T);
});

describe('error paths', () => {
  test('not a git repository → typed error result', async () => {
    const plain = mkdtempSync(join(root, 'plain-'));
    const r = await workspacePush({ dir: plain, allowUnverifiedRemote: true });
    expect(r.ok).toBe(false);
    expect(r.status).toBe('error');
    expect(r.reason).toContain('not a git repository');
    expect(resolveWorkspaceRoot(plain)).toBeNull();
  }, T);

  test('unreachable origin → push_failed with ahead count + failure status file', async () => {
    git(work, 'remote', 'set-url', 'origin', join(root, 'gone.git'));
    writeFileSync(join(work, 'note.md'), 'n\n');
    const r = await push();
    expect(r.status).toBe('push_failed');
    expect(r.ok).toBe(false);
    expect(r.committed).toBe(true); // commit survives locally
    const status = readPushStatuses()[0]!;
    expect(status.ok).toBe(false);
    expect(existsSync(pushLockDir(work))).toBe(false);
  }, T);
});

describe('managed-worktree refusal is recorded (#5198)', () => {
  test('a guard refusal overwrites the last success with ok:false and still throws', async () => {
    writeFileSync(join(work, 'note.md'), 'first\n');
    expect((await push()).status).toBe('pushed');
    expect(readPushStatuses()[0]!.ok).toBe(true);
    const commits = commitCount(work);
    writeFileSync(join(work, '.gbrain-owner.json'), '{}\n');
    writeFileSync(join(work, 'note.md'), 'second\n');
    await expect(push()).rejects.toMatchObject({ code: 'writer_coordinator_required' });
    const status = readPushStatuses()[0]!;
    expect(status.ok).toBe(false);
    expect(status.reason).toStartWith('writer_coordinator_required: ');
    expect(commitCount(work)).toBe(commits); // refused before staging: nothing committed
    expect(existsSync(pushLockDir(work))).toBe(false);
  }, T);

  test('a refusal on a subdirectory target is recorded against the workspace root', async () => {
    const sub = join(work, 'notes');
    mkdirSync(sub);
    writeFileSync(join(work, '.gbrain-owner.json'), '{}\n');
    await expect(workspacePush({ dir: sub, branch: 'main', allowUnverifiedRemote: true }))
      .rejects.toMatchObject({ code: 'writer_coordinator_required' });
    expect(readPushStatusForRoot(resolveWorkspaceRoot(sub)!)?.ok).toBe(false);
  }, T);
});

describe('per-root masking [D13]', () => {
  test('one root failing + another succeeding: the failure is never masked (reader + summarize)', async () => {
    const otherRoot = mkdtempSync(join(root, 'other-ws-'));
    mkdirSync(join(process.env.HOME!, '.gbrain', 'bootstrap'), { recursive: true });
    writeFileSync(
      pushStatusPathForRoot(otherRoot),
      JSON.stringify({ ts: new Date().toISOString(), ok: false, reason: 'refused_visibility', repoRoot: otherRoot }) + '\n',
    );
    writeFileSync(join(work, 'ok.md'), 'fine\n');
    const r = await push();
    expect(r.ok).toBe(true); // this workspace pushed fine…
    const entries = readPushStatuses();
    const { failing } = summarizePushStatuses(entries);
    expect(failing).toHaveLength(1); // …and the OTHER root's failure survives
    expect(failing[0]!.repoRoot).toBe(otherRoot);
  }, T);

  test('ghost roots are filtered: a failing record for a DELETED workspace stops feeding the surfaces', async () => {
    const ghost = mkdtempSync(join(root, 'ghost-ws-'));
    mkdirSync(join(process.env.HOME!, '.gbrain', 'bootstrap'), { recursive: true });
    writeFileSync(
      pushStatusPathForRoot(ghost),
      JSON.stringify({ ts: new Date().toISOString(), ok: false, reason: 'refused_visibility', repoRoot: ghost }) + '\n',
    );
    rmSync(ghost, { recursive: true, force: true });
    const { failing } = summarizePushStatuses(readPushStatuses());
    expect(failing).toHaveLength(0);
  }, T);
});

describe('an unfinished Git operation is left to the user (#13741)', () => {
  /** `work` and another computer change the same two files; the other computer's versions are on origin. */
  function diverge(): void {
    const other = join(root, 'other');
    writeFileSync(join(work, 'MEMORY.md'), 'Meeting day: Monday.\n');
    writeFileSync(join(work, 'photo.bin'), Buffer.from([0, 1, 2]));
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'base');
    git(work, 'push', '-q', 'origin', 'main');
    git(root, 'clone', '-q', bare, other);
    git(other, 'config', 'user.email', 'o@t.t');
    git(other, 'config', 'user.name', 'other');
    for (const [dir, day, byte] of [[other, 'Tuesday', 7], [work, 'Friday', 9]] as const) {
      writeFileSync(join(dir, 'MEMORY.md'), `Meeting day: ${day}.\n`);
      writeFileSync(join(dir, 'photo.bin'), Buffer.from([0, byte]));
      git(dir, 'commit', '-qam', day);
    }
    git(other, 'push', '-q', 'origin', 'main');
    git(work, 'fetch', '-q', 'origin');
  }
  /** Runs a git command that stops on the conflict. */
  function stops(...args: string[]): void {
    expect(spawnSync('git', ['-C', work, ...args], { env: { ...process.env, GIT_EDITOR: 'true' }, stdio: 'ignore' }).status).not.toBe(0);
  }
  const cases: [string, string, () => void][] = [
    ['a merge stopped on a conflict', 'git_operation_in_progress', () => stops('merge', 'origin/main')],
    ['a rebase stopped on a conflict', 'git_operation_in_progress', () => stops('rebase', 'origin/main')],
    ['a cherry-pick stopped on a conflict', 'git_operation_in_progress', () => stops('cherry-pick', 'origin/main')],
    ['a stash pop stopped on a conflict', 'commit_paths_unmerged', () => {
      git(work, 'reset', '-q', '--soft', 'HEAD~1');
      git(work, 'stash');
      git(work, 'merge', '-q', '--ff-only', 'origin/main');
      stops('stash', 'pop');
    }],
    ['a merge resolved but not committed', 'git_operation_in_progress', () => {
      stops('merge', 'origin/main');
      writeFileSync(join(work, 'MEMORY.md'), 'Meeting day: Friday.\n');
      git(work, 'add', '.');
    }],
  ];
  for (const [what, code, start] of cases) {
    test(`${what}: nothing is staged, committed or pushed, and the status names it`, async () => {
      diverge();
      start();
      writeFileSync(join(work, 'note.md'), 'written during the conflict\n');
      const state = () => [git(work, 'ls-files', '-s'), git(work, 'status', '--porcelain'), git(work, 'rev-parse', 'HEAD'), originHead(bare), readFileSync(join(work, 'MEMORY.md'), 'utf8')];
      const before = state();
      const r = await push();
      expect(r).toMatchObject({ ok: false, status: 'error', code });
      expect(r.reason).toContain(work);
      expect(r.reason).not.toContain('\n');
      expect(state()).toEqual(before);
      expect(readPushStatusForRoot(work)).toMatchObject({ ok: false, code });
    }, T);
  }

  test('an index git cannot read is reported as a failed push', async () => {
    writeFileSync(join(work, '.git', 'index'), 'garbage');
    const r = await push();
    expect(r).toMatchObject({ ok: false, status: 'error', code: 'git_unavailable' });
    expect(readPushStatusForRoot(work)).toMatchObject({ ok: false, code: 'git_unavailable' });
  }, T);

  test('the next push after the merge is finished goes through', async () => {
    diverge();
    stops('merge', 'origin/main');
    expect((await push()).ok).toBe(false);
    writeFileSync(join(work, 'MEMORY.md'), 'Meeting day: Friday.\n');
    git(work, 'add', '.');
    git(work, 'commit', '-qm', 'resolved');
    writeFileSync(join(work, 'note.md'), 'written afterwards\n');
    expect((await push()).status).toBe('pushed');
    expect(git(bare, 'show', 'main:MEMORY.md')).toBe('Meeting day: Friday.');
    expect(readPushStatusForRoot(work)?.ok).toBe(true);
  }, T);
});
