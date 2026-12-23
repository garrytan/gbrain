/**
 * Quiescence-first two-phase local<->remote handoff protocol for
 * GBrain Agent Relay v2 (Section 6).
 *
 * Implements pre-quiesce secret/binary/upstream/sensitive-config preflight,
 * post-quiesce drift verification, merge-safe plain-text patch_bundle,
 * non-mutating GIT_INDEX_FILE git_ref stash-style export with destination-scoped
 * newly-disclosed commit/blob scanning, hardened unprivileged/isolated staging
 * into <GBRAIN_HOME>/relay-worktrees/<session_id>/ with owner-keyed abort
 * safety, and exact-OID remote ref cleanup.
 *
 * Strictly engine-free; spawns git exclusively via src/core/spawn.ts with
 * scrubbed env and hardened -c config overrides. Zero src/relay/ imports.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { spawn, spawnSync } from '../core/spawn.ts';
import {
  assertWorktreeRootOutsideRelayDir,
  ensurePrivateDir,
  lstatOrNull,
  resolveDefaultRelayV2Dir,
  resolveDefaultRelayV2WorktreeRoot,
} from './paths.ts';
import { relayV2Sanitize, type RelayV2SanitizeOpts } from './sanitize.ts';
import type { RelayV2HandoffStrategy, RelayV2HandoffTransport } from './types.ts';

export const RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
export const RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES = 2 * 1024 * 1024;
export const RELAY_V2_HANDOFF_MAX_DISCLOSED_OBJECTS = 4_096;
export const RELAY_V2_HANDOFF_MAX_COMMIT_LOG_LINES = 200;

const SESSION_ID_SAFE_RE = /^[A-Za-z0-9_-]{1,128}$/;
const REMOTE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
export const GIT_OID_RE = /^[0-9a-f]{40}$/;
export const SAFE_BRANCH_RE = /^[A-Za-z0-9._/-]{1,128}$/;
export const UNICODE_FORMAT_RE = /[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g;
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true });

export const HARDENED_GIT_CONFIG_FLAGS: readonly string[] = [
  '--no-replace-objects',
  '-c', 'core.hooksPath=/dev/null',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.symlinks=false',
  '-c', 'filter.lfs.smudge=',
  '-c', 'filter.lfs.clean=',
  '-c', 'diff.external=',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.suppressBlankEmpty=false',
  '-c', 'core.pager=cat',
  '-c', 'core.editor=true',
  '-c', 'core.autocrlf=false',
  '-c', 'core.sshCommand=ssh',
  '-c', 'core.gitProxy=',
  '-c', 'credential.helper=',
  '-c', 'core.protectHFS=true',
  '-c', 'core.protectNTFS=true',
  '-c', 'submodule.recurse=false',
  '-c', 'push.recurseSubmodules=no',
  '-c', 'protocol.allow=never',
  '-c', 'protocol.https.allow=always',
  '-c', 'protocol.ssh.allow=always',
  '-c', 'protocol.file.allow=never',
];

export interface HandoffPatchBundleManifest {
  version: 1;
  transport: 'patch_bundle';
  session_id: string;
  handoff_id: string;
  from_epoch: number;
  to_epoch: number;
  base_commit: string;
  head_commit: string;
  branch: string | null;
  commit_log: string[];
  commit_bundle_base64?: string;
  committed_diff: string;
  staged_diff: string;
  unstaged_diff: string;
  untracked_files: Array<{ path: string; content: string }>;
  worktree_digest: string;
}

export interface HandoffGitRefManifest {
  version: 1;
  transport: 'git_ref';
  session_id: string;
  handoff_id: string;
  from_epoch: number;
  to_epoch: number;
  base_commit: string;
  head_commit: string;
  branch: string | null;
  push_remote: string;
  remote_ref_name: string;
  handoff_commit_oid: string;
  index_tree_oid: string;
  worktree_tree_oid: string;
  worktree_digest: string;
}

export interface HandoffTranscriptOnlyManifest {
  version: 1;
  transport: 'transcript_only';
  session_id: string;
  handoff_id: string;
  from_epoch: number;
  to_epoch: number;
}

export type HandoffManifest =
  | HandoffPatchBundleManifest
  | HandoffGitRefManifest
  | HandoffTranscriptOnlyManifest;

export interface HandoffWorktreeOwnerMarker {
  handoff_id: string;
  session_id: string;
  to_epoch: number;
  state: 'staging' | 'activated';
  worktree_dir: string;
  remote_ref_name: string | null;
  handoff_commit_oid: string | null;
  push_remote: string | null;
  native_session_id: string | null;
  activation_receipt_id: string | null;
  transcript_summary?: string | null;
  /** True when staging created `worktree_dir`, so undoing the stage may delete it. */
  created_worktree?: boolean;
  /** The activation this staged handoff would replace. */
  previous?: HandoffWorktreeOwnerMarker | null;
  updated_at: string;
}

export interface HandoffExportPreflightOk {
  ok: true;
  resolved_transport: RelayV2HandoffTransport;
  remote_base: string | null;
  head_commit: string | null;
  branch: string | null;
  push_remote: string | null;
  pinned_remote_url: string | null;
  remote_ref_name: string | null;
  worktree_digest: string | null;
  patch_manifest?: HandoffPatchBundleManifest;
  patch_manifest_json?: string;
  patch_manifest_sha256?: string;
}

export interface HandoffFailure {
  ok: false;
  error_code: string;
  message: string;
}

export type HandoffPreflightResult = HandoffExportPreflightOk | HandoffFailure;

// ── Path & Remote Security Validators ───────────────────────────────────────

export function sha256Text(text: string | Buffer): string {
  return createHash('sha256').update(text).digest('hex');
}

export function buildHandoffRemoteRefName(sessionId: string, toEpoch: number): string {
  if (!SESSION_ID_SAFE_RE.test(sessionId)) throw new Error('Invalid session_id for handoff ref');
  if (!Number.isInteger(toEpoch) || toEpoch < 1) throw new Error('Invalid to_epoch for handoff ref');
  return 'refs/gbrain-handoff/' + sessionId + '/' + String(toEpoch);
}

export function validateRemoteName(name: string): boolean {
  return REMOTE_NAME_RE.test(name) && !name.startsWith('-');
}

export function isLoopbackHttpGitUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'http:') return false;
    return u.hostname === '127.0.0.1' || u.hostname === '[::1]' || u.hostname === '::1';
  } catch {
    return false;
  }
}

const EXACT_HANDOFF_REF_RE = /^refs\/gbrain-handoff\/[A-Za-z0-9_-]{1,128}\/[1-9][0-9]{0,9}$/;

export function isValidHandoffRemoteRefName(refName: string): boolean {
  return EXACT_HANDOFF_REF_RE.test(refName);
}

export function validatePinnedGitRemoteUrl(rawUrl: string): { ok: true; allowLoopbackHttp: boolean } | { ok: false; reason: string } {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f\s]/.test(trimmed)) {
    return { ok: false, reason: 'invalid_remote_url' };
  }
  const lower = trimmed.toLowerCase();
  if (lower.startsWith('ext::') || lower.startsWith('fd::') || lower.startsWith('file:')) {
    return { ok: false, reason: 'disallowed_remote_protocol' };
  }
  if (lower.startsWith('https://') || lower.startsWith('http://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: 'invalid_remote_url' };
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return { ok: false, reason: 'remote_url_credentials_or_query_disallowed' };
    }
    if (parsed.protocol === 'https:') {
      return { ok: true, allowLoopbackHttp: false };
    }
    if (isLoopbackHttpGitUrl(trimmed)) {
      return { ok: true, allowLoopbackHttp: true };
    }
    return { ok: false, reason: 'disallowed_remote_protocol' };
  }
  if (lower.startsWith('ssh://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, reason: 'invalid_remote_url' };
    }
    if (parsed.password || parsed.search || parsed.hash) {
      return { ok: false, reason: 'remote_url_credentials_or_query_disallowed' };
    }
    return { ok: true, allowLoopbackHttp: false };
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9._-]+:[A-Za-z0-9._/@-]+$/.test(trimmed)) {
    return { ok: true, allowLoopbackHttp: false };
  }
  return { ok: false, reason: 'disallowed_remote_protocol' };
}

function normalizeRepoPathForPolicy(relPath: string): string {
  return relPath.replace(UNICODE_FORMAT_RE, '').replace(/\\/g, '/').replace(/^\.\/+/, '').toLowerCase();
}

export function isSafeRelativeRepoPath(relPath: string): boolean {
  if (!relPath || relPath.includes('\0') || isAbsolute(relPath) || relPath.startsWith('/') || relPath.startsWith('\\')) {
    return false;
  }
  if (/^[A-Za-z]:/.test(relPath)) return false;
  const cleaned = relPath.replace(/\\/g, '/');
  const segs = cleaned.split('/');
  for (const seg of segs) {
    if (!seg || seg === '.' || seg === '..') return false;
    const normSeg = seg.replace(UNICODE_FORMAT_RE, '').toLowerCase();
    if (normSeg === '.git') return false;
  }
  return true;
}

export function isSecretGlobPath(relPath: string): boolean {
  const norm = normalizeRepoPathForPolicy(relPath);
  if (!norm) return false;
  const segs = norm.split('/').filter(Boolean);
  const base = segs[segs.length - 1] ?? '';
  if (segs.includes('.ssh') || segs.includes('.aws') || segs.includes('.gnupg')) return true;
  if (base === '.env' || (base.startsWith('.env.') && base !== '.env.example' && base !== '.env.sample' && base !== '.env.template')) return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || base.endsWith('.p12') || base.endsWith('.pfx')) return true;
  if (base === '.npmrc' || base === '.netrc' || base === '.git-credentials' || base === '.pgpass' || base === '.pypirc') return true;
  if (base === 'id_rsa' || base === 'id_ed25519' || base === 'id_ecdsa' || base === 'id_dsa') return true;
  if (base.includes('credentials') && base.endsWith('.json')) return true;
  if (base.endsWith('.tfvars') || base.endsWith('.tfstate') || base.includes('.tfstate.')) return true;
  if (norm === '.kube/config' || norm.endsWith('/.kube/config')) return true;
  if (norm === '.docker/config.json' || norm.endsWith('/.docker/config.json')) return true;
  return false;
}

export function isSensitiveConfigPath(relPath: string): boolean {
  const norm = normalizeRepoPathForPolicy(relPath);
  if (!norm) return false;
  const segs = norm.split('/').filter(Boolean);
  const base = segs[segs.length - 1] ?? '';
  if (segs.includes('.git')) return true;
  if (segs.includes('.claude') || segs.includes('.codex') || segs.includes('.gemini') || segs.includes('.opencode')) return true;
  if (base === '.gitattributes' || base === '.gitmodules' || base === '.mcp.json' || base === '.envrc') return true;
  return false;
}

export function isBinaryBuffer(buf: Buffer): boolean {
  if (buf.byteLength === 0) return false;
  if (buf.includes(0)) return true;
  try {
    UTF8_FATAL_DECODER.decode(buf);
    return false;
  } catch {
    return true;
  }
}

export function scanHandoffTextNoRewrite(text: string, sanitizeOpts: RelayV2SanitizeOpts): boolean {
  if (!text) return true;
  const res = relayV2Sanitize(text, { ...sanitizeOpts, detectOnly: true });
  return res.ok;
}

// ── Scrubbed Hardened Git Subprocess Execution ──────────────────────────────

export function buildHardenedGitEnv(opts: {
  baseEnv?: Record<string, string | undefined>;
  gitIndexFile?: string;
} = {}): Record<string, string> {
  const src = opts.baseEnv ?? process.env;
  const out: Record<string, string> = {
    PATH: src.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: src.HOME || tmpdir(),
    LANG: src.LANG || 'C.UTF-8',
    LC_ALL: 'C',
    TERM: 'dumb',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_ATTR_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: '/bin/false',
    SSH_ASKPASS_REQUIRE: 'never',
    GIT_AUTHOR_NAME: 'gbrain-relay-handoff',
    GIT_AUTHOR_EMAIL: 'handoff@example.invalid',
    GIT_COMMITTER_NAME: 'gbrain-relay-handoff',
    GIT_COMMITTER_EMAIL: 'handoff@example.invalid',
  };
  if (src.USER) out.USER = src.USER;
  if (opts.gitIndexFile) out.GIT_INDEX_FILE = opts.gitIndexFile;
  return out;
}

export interface HardenedGitResult {
  ok: boolean;
  status: number;
  stdout: Buffer;
  stderr: string;
}

export function runHardenedGit(
  cwd: string,
  gitArgs: readonly string[],
  opts: {
    input?: string | Buffer;
    gitIndexFile?: string;
    allowLoopbackHttp?: boolean;
    timeoutMs?: number;
    maxBuffer?: number;
    baseEnv?: Record<string, string | undefined>;
  } = {},
): HardenedGitResult {
  const flags = opts.allowLoopbackHttp
    ? [...HARDENED_GIT_CONFIG_FLAGS, '-c', 'protocol.http.allow=always']
    : [...HARDENED_GIT_CONFIG_FLAGS];
  const res = spawnSync('git', [...flags, ...gitArgs], {
    cwd,
    env: buildHardenedGitEnv({ baseEnv: opts.baseEnv, gitIndexFile: opts.gitIndexFile }),
    input: opts.input,
    timeout: opts.timeoutMs ?? 25_000,
    maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
  });
  const stdout = Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout ?? '');
  const stderr = Buffer.isBuffer(res.stderr) ? res.stderr.toString('utf8') : String(res.stderr ?? '');
  const status = typeof res.status === 'number' ? res.status : -1;
  return { ok: status === 0 && !res.error, status, stdout, stderr };
}

export function runHardenedGitAsync(
  cwd: string,
  gitArgs: readonly string[],
  opts: {
    input?: string | Buffer;
    gitIndexFile?: string;
    allowLoopbackHttp?: boolean;
    timeoutMs?: number;
    maxBuffer?: number;
    baseEnv?: Record<string, string | undefined>;
  } = {},
): Promise<HardenedGitResult> {
  const flags = opts.allowLoopbackHttp
    ? [...HARDENED_GIT_CONFIG_FLAGS, '-c', 'protocol.http.allow=always']
    : [...HARDENED_GIT_CONFIG_FLAGS];
  const timeoutMs = opts.timeoutMs ?? 25_000;
  const maxBuffer = opts.maxBuffer ?? 16 * 1024 * 1024;
  return new Promise<HardenedGitResult>((resolvePromise) => {
    let settled = false;
    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outBytes = 0;
    let errBytes = 0;
    let abortedReason: string | null = null;
    const child = spawn('git', [...flags, ...gitArgs], {
      cwd,
      env: buildHardenedGitEnv({ baseEnv: opts.baseEnv, gitIndexFile: opts.gitIndexFile }),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const finish = (ok: boolean, status: number, extraErr?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(outChunks);
      const stderrText = Buffer.concat(errChunks).toString('utf8');
      resolvePromise({
        ok,
        status,
        stdout,
        stderr: extraErr ? (stderrText ? stderrText + '\n' + extraErr : extraErr) : stderrText,
      });
    };
    const timer = setTimeout(() => {
      abortedReason = 'git command timed out';
      try { child.kill('SIGKILL'); } catch { /* silent-read-ok */ }
      finish(false, -1, abortedReason);
    }, timeoutMs);
    timer.unref?.();

    child.stdout?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outBytes += buf.byteLength;
      if (outBytes > maxBuffer) {
        abortedReason = 'git stdout exceeded maxBuffer';
        try { child.kill('SIGKILL'); } catch { /* silent-read-ok */ }
        finish(false, -1, abortedReason);
        return;
      }
      outChunks.push(buf);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      errBytes += buf.byteLength;
      if (errBytes <= maxBuffer) errChunks.push(buf);
    });
    child.on('error', (err) => {
      finish(false, -1, err instanceof Error ? err.message : String(err));
    });
    child.on('close', (code) => {
      const status = typeof code === 'number' ? code : -1;
      finish(status === 0 && !abortedReason, status, abortedReason ?? undefined);
    });
    if (child.stdin) {
      child.stdin.on('error', () => { /* ignore EPIPE if git exits early */ });
      if (opts.input !== undefined) {
        child.stdin.end(opts.input);
      } else {
        child.stdin.end();
      }
    }
  });
}

export function resolveGitCommonObjectsDir(
  repoRoot: string,
  baseEnv?: Record<string, string | undefined>,
): string | null {
  const commonRes = runHardenedGit(repoRoot, ['rev-parse', '--path-format=absolute', '--git-common-dir'], { baseEnv });
  if (commonRes.ok) {
    const commonDir = commonRes.stdout.toString('utf8').trim();
    if (commonDir) {
      const objDir = join(commonDir, 'objects');
      if (existsSync(objDir)) return realpathSync(objDir);
    }
  }
  const gitDirRes = runHardenedGit(repoRoot, ['rev-parse', '--absolute-git-dir'], { baseEnv });
  if (!gitDirRes.ok) return null;
  const gitDir = gitDirRes.stdout.toString('utf8').trim();
  if (!gitDir) return null;
  const objDir = join(gitDir, 'objects');
  return existsSync(objDir) ? realpathSync(objDir) : null;
}

/**
 * Execute a network git operation (ls-remote, push, delete) inside an ephemeral
 * empty bare repository with ZERO source .git/config loaded so repo-local
 * url.*.insteadOf / pushInsteadOf / http.*.extraHeader rules can never redirect
 * or tamper with the pinned remote URL.
 */
export function runIsolatedNetworkGit(
  srcRepoRoot: string | null,
  gitArgs: readonly string[],
  opts: {
    allowLoopbackHttp?: boolean;
    timeoutMs?: number;
    maxBuffer?: number;
    baseEnv?: Record<string, string | undefined>;
  } = {},
): HardenedGitResult {
  const tmpBare = mkdtempSync(join(tmpdir(), 'gbrain-ho-net-'));
  try {
    const initRes = runHardenedGit(tmpBare, ['init', '--bare', '--quiet'], { baseEnv: opts.baseEnv });
    if (!initRes.ok) return initRes;
    if (srcRepoRoot) {
      const srcObjects = resolveGitCommonObjectsDir(srcRepoRoot, opts.baseEnv);
      if (srcObjects) {
        const altDir = join(tmpBare, 'objects', 'info');
        mkdirSync(altDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(altDir, 'alternates'), srcObjects + '\n', { mode: 0o600 });
      }
    }
    return runHardenedGit(tmpBare, gitArgs, {
      baseEnv: opts.baseEnv,
      allowLoopbackHttp: opts.allowLoopbackHttp,
      timeoutMs: opts.timeoutMs ?? 25_000,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    });
  } finally {
    try { rmSync(tmpBare, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
}

export async function runIsolatedNetworkGitAsync(
  srcRepoRoot: string | null,
  gitArgs: readonly string[],
  opts: {
    allowLoopbackHttp?: boolean;
    timeoutMs?: number;
    maxBuffer?: number;
    baseEnv?: Record<string, string | undefined>;
  } = {},
): Promise<HardenedGitResult> {
  const tmpBare = mkdtempSync(join(tmpdir(), 'gbrain-ho-net-'));
  try {
    const initRes = await runHardenedGitAsync(tmpBare, ['init', '--bare', '--quiet'], { baseEnv: opts.baseEnv });
    if (!initRes.ok) return initRes;
    if (srcRepoRoot) {
      const srcObjects = resolveGitCommonObjectsDir(srcRepoRoot, opts.baseEnv);
      if (srcObjects) {
        const altDir = join(tmpBare, 'objects', 'info');
        mkdirSync(altDir, { recursive: true, mode: 0o700 });
        writeFileSync(join(altDir, 'alternates'), srcObjects + '\n', { mode: 0o600 });
      }
    }
    return await runHardenedGitAsync(tmpBare, gitArgs, {
      baseEnv: opts.baseEnv,
      allowLoopbackHttp: opts.allowLoopbackHttp,
      timeoutMs: opts.timeoutMs ?? 25_000,
      maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
    });
  } finally {
    try { rmSync(tmpBare, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
}

// ── Raw Git Tree Parser, Commit Bundle & Tracking Ref Helpers ───────────────

export function parseRawGitTreeEntries(buf: Buffer): Array<{ mode: string; name: string; oid: string }> | null {
  const entries: Array<{ mode: string; name: string; oid: string }> = [];
  let pos = 0;
  while (pos < buf.length) {
    const sp = buf.indexOf(0x20, pos);
    if (sp === -1) return null;
    const nul = buf.indexOf(0x00, sp + 1);
    if (nul === -1 || nul + 21 > buf.length) return null;
    const mode = buf.subarray(pos, sp).toString('ascii');
    const name = buf.subarray(sp + 1, nul).toString('utf8');
    const oid = buf.subarray(nul + 1, nul + 21).toString('hex');
    if (!mode || !name || !GIT_OID_RE.test(oid)) return null;
    entries.push({ mode, name, oid });
    pos = nul + 21;
  }
  return entries;
}

export function createBoundedCommitBundleBase64(
  repoReal: string,
  remoteBase: string,
  headCommit: string,
  baseEnv?: Record<string, string | undefined>,
): { ok: true; bundleBase64: string } | { ok: false; stderr: string } {
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-ho-bnd-'));
  if (process.platform !== 'win32') chmodSync(tmpDir, 0o700);
  try {
    const bundlePath = join(tmpDir, 'commits.bundle');
    const res = runHardenedGit(
      repoReal,
      ['bundle', 'create', bundlePath, remoteBase + '..HEAD'],
      { baseEnv, timeoutMs: 25_000 },
    );
    if (!res.ok) {
      return { ok: false, stderr: res.stderr.trim() || 'git bundle create failed' };
    }
    const buf = readFileSync(bundlePath);
    if (buf.byteLength > RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES) {
      return { ok: false, stderr: 'bundle_too_large' };
    }
    // Verify HEAD matches expected commit OID before encoding.
    const actualHead = runHardenedGit(repoReal, ['rev-parse', '--verify', 'HEAD'], { baseEnv }).stdout.toString('utf8').trim();
    if (actualHead !== headCommit) {
      return { ok: false, stderr: 'head_commit_changed_during_bundle' };
    }
    return { ok: true, bundleBase64: buf.toString('base64') };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
}

export function restoreCommitBundleIntoWorktree(
  worktreeDir: string,
  bundleBase64: string,
  baseCommit: string,
  headCommit: string,
  baseEnv?: Record<string, string | undefined>,
): { ok: true } | HandoffFailure {
  if (Buffer.byteLength(bundleBase64, 'utf8') > RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES) {
    return { ok: false, error_code: 'handoff_manifest_too_large', message: 'patch_bundle commit bundle exceeds size cap' };
  }
  const bundleBuf = Buffer.from(bundleBase64, 'base64');
  if (bundleBuf.byteLength === 0 || bundleBuf.byteLength > RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES) {
    return { ok: false, error_code: 'handoff_bundle_invalid', message: 'Invalid patch_bundle commit bundle payload' };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-ho-unbnd-'));
  if (process.platform !== 'win32') chmodSync(tmpDir, 0o700);
  try {
    const bundlePath = join(tmpDir, 'commits.bundle');
    writeFileSync(bundlePath, bundleBuf, { mode: 0o600 });
    const unb = runHardenedGit(worktreeDir, ['bundle', 'unbundle', bundlePath], { baseEnv, timeoutMs: 25_000 });
    if (!unb.ok) {
      return { ok: false, error_code: 'handoff_bundle_unbundle_failed', message: unb.stderr.trim() || 'git bundle unbundle failed' };
    }
    const verifyHead = runHardenedGit(worktreeDir, ['rev-parse', '--verify', headCommit + '^{commit}'], { baseEnv });
    if (!verifyHead.ok || verifyHead.stdout.toString('utf8').trim() !== headCommit) {
      return { ok: false, error_code: 'handoff_git_oid_mismatch', message: 'Unbundled patch_bundle missing expected head_commit' };
    }
    const isAnc = runHardenedGit(worktreeDir, ['merge-base', '--is-ancestor', baseCommit, headCommit], { baseEnv });
    if (!isAnc.ok) {
      return { ok: false, error_code: 'handoff_git_oid_mismatch', message: 'Unbundled head_commit does not descend from base_commit' };
    }
    return { ok: true };
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
}

export function recordStagedWorktreeTrackingRefs(
  worktreeDir: string,
  baseCommit: string,
  remoteNames: readonly string[],
  baseEnv?: Record<string, string | undefined>,
): void {
  if (!GIT_OID_RE.test(baseCommit)) return;
  const hasBase = runHardenedGit(worktreeDir, ['cat-file', '-e', baseCommit + '^{commit}'], { baseEnv }).ok;
  if (!hasBase) return;
  const seen = new Set<string>();
  const targets = remoteNames.length > 0 ? remoteNames : ['origin'];
  for (const name of targets) {
    if (!validateRemoteName(name) || seen.has(name)) continue;
    seen.add(name);
    runHardenedGit(worktreeDir, ['update-ref', 'refs/remotes/' + name + '/HEAD', baseCommit], { baseEnv });
  }
}

// ── Worktree Root & Owner Marker Helpers ────────────────────────────────────

export function resolveHandoffWorktreeDir(
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): { worktreeRoot: string; worktreeDir: string; ownersDir: string; ownerMarkerPath: string } {
  if (!SESSION_ID_SAFE_RE.test(sessionId)) {
    throw new Error('Invalid session_id for relay worktree: ' + sessionId);
  }
  const worktreeRoot = resolveDefaultRelayV2WorktreeRoot(env);
  assertWorktreeRootOutsideRelayDir(worktreeRoot, resolveDefaultRelayV2Dir(env));
  const worktreeDir = resolve(join(worktreeRoot, sessionId));
  const rel = relative(resolve(worktreeRoot), worktreeDir);
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) {
    throw new Error('Session worktree escapes relay-worktrees root');
  }
  const ownersDir = join(worktreeRoot, '.owners');
  const ownerMarkerPath = join(ownersDir, sessionId + '.json');
  return { worktreeRoot, worktreeDir, ownersDir, ownerMarkerPath };
}

export function readWorktreeOwnerMarker(
  sessionId: string,
  env: Record<string, string | undefined> = process.env,
): HandoffWorktreeOwnerMarker | null {
  const { ownerMarkerPath } = resolveHandoffWorktreeDir(sessionId, env);
  const st = lstatOrNull(ownerMarkerPath);
  if (!st || !st.isFile() || st.isSymbolicLink()) return null;
  try {
    return JSON.parse(readFileSync(ownerMarkerPath, 'utf8')) as HandoffWorktreeOwnerMarker;
  } catch { // silent-read-ok: unreadable or malformed worktree owner marker fails closed as null
    return null;
  }
}

/**
 * The session's worktree a marker names, under the root this worker uses now, or null when the marker names another
 * folder. Only the folder's name is taken from the marker: a moved or copied relay home must not lead to the old path.
 */
export function markedWorktreePath(
  marker: HandoffWorktreeOwnerMarker,
  env: Record<string, string | undefined> = process.env,
): string | null {
  const name = basename(marker.worktree_dir);
  if (name !== marker.session_id && !name.startsWith(marker.session_id + '.epoch-')) return null;
  return join(resolveHandoffWorktreeDir(marker.session_id, env).worktreeRoot, name);
}

/**
 * Where a session works on this machine at `epoch`. A session starts at epoch 1 in the registered checkout and only a
 * handoff raises the epoch, so a later epoch without its activation record, or whose folder is gone, is `missing`: the
 * caller refuses instead of falling back to the user's own checkout.
 */
export function resolveSessionWorktree(
  sessionId: string,
  epoch: number,
  env: Record<string, string | undefined> = process.env,
): { state: 'registered' | 'missing' } | { state: 'found'; dir: string } {
  if (!(epoch > 1)) return { state: 'registered' };
  if (!SESSION_ID_SAFE_RE.test(sessionId)) return { state: 'missing' };
  const marker = readWorktreeOwnerMarker(sessionId, env);
  const active = [marker, marker?.previous].find((m) => m?.state === 'activated' && m.to_epoch === epoch);
  if (!active) return { state: 'missing' };
  // A transcript_only handoff works in the registered checkout; older versions recorded that checkout's path here.
  const dir = markedWorktreePath(active, env);
  if (!dir) return { state: 'registered' };
  return lstatOrNull(dir)?.isDirectory() ? { state: 'found', dir: realpathSync(dir) } : { state: 'missing' };
}

/**
 * Creates the folder a handoff is staged into: `<session_id>`, or `<session_id>.epoch-<n>` beside it when an earlier
 * visit left something there. That may hold work no handoff carried, so it is never moved, judged or deleted.
 */
export function createStagingWorktreeDir(
  sessionId: string,
  toEpoch: number,
  env: Record<string, string | undefined> = process.env,
): string {
  const { worktreeDir } = resolveHandoffWorktreeDir(sessionId, env);
  for (let n = 0; ; n++) {
    const dir = n === 0 ? worktreeDir : worktreeDir + '.epoch-' + Number(toEpoch) + (n === 1 ? '' : '-' + n);
    try {
      mkdirSync(dir, { mode: 0o700 });
      return dir;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }
  }
}

/** Records a handoff being staged and keeps the activation it would replace, which `releaseStagedHandoff` puts back. */
export function writeStagingMarker(
  marker: Omit<HandoffWorktreeOwnerMarker, 'state' | 'native_session_id' | 'activation_receipt_id' | 'updated_at' | 'previous'>,
  env: Record<string, string | undefined> = process.env,
): void {
  const existing = readWorktreeOwnerMarker(marker.session_id, env);
  const previous = existing?.state === 'activated' ? { ...existing, previous: null } : existing?.previous ?? null;
  writeWorktreeOwnerMarker(
    { ...marker, state: 'staging', native_session_id: null, activation_receipt_id: null, previous, updated_at: new Date().toISOString() },
    env,
  );
}

/** True while this handoff is the one being staged for the session. */
export function ownsStaging(sessionId: string, handoffId: string, env: Record<string, string | undefined> = process.env): boolean {
  const marker = readWorktreeOwnerMarker(sessionId, env);
  return marker?.state === 'staging' && marker.handoff_id === handoffId;
}

/** Undoes a stage that will not be activated: removes only the folder it created and puts the earlier activation back. */
export function releaseStagedHandoff(sessionId: string, handoffId: string, env: Record<string, string | undefined> = process.env): boolean {
  const marker = readWorktreeOwnerMarker(sessionId, env);
  if (!marker || marker.state !== 'staging' || marker.handoff_id !== handoffId) return false;
  const created = marker.created_worktree === true ? markedWorktreePath(marker, env) : null;
  if (created) {
    try { rmSync(created, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
  if (marker.previous) {
    writeWorktreeOwnerMarker(marker.previous, env);
  } else {
    try { unlinkSync(resolveHandoffWorktreeDir(sessionId, env).ownerMarkerPath); } catch { /* silent-read-ok */ }
  }
  return true;
}

export function writeWorktreeOwnerMarker(
  marker: HandoffWorktreeOwnerMarker,
  env: Record<string, string | undefined> = process.env,
): void {
  const { worktreeRoot, ownersDir, ownerMarkerPath } = resolveHandoffWorktreeDir(marker.session_id, env);
  ensurePrivateDir(worktreeRoot, 'relay worktrees root');
  ensurePrivateDir(ownersDir, 'relay worktree owners directory');
  const tmp = ownerMarkerPath + '.tmp.' + process.pid + '.' + randomBytes(6).toString('hex');
  writeFileSync(tmp, JSON.stringify(marker, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') chmodSync(tmp, 0o600);
  renameSync(tmp, ownerMarkerPath);
}

export function markWorktreeActivated(
  params: {
    sessionId: string;
    handoffId: string;
    toEpoch: number;
    nativeSessionId: string;
    activationReceiptId: string;
    env?: Record<string, string | undefined>;
  },
): HandoffWorktreeOwnerMarker | null {
  const existing = readWorktreeOwnerMarker(params.sessionId, params.env);
  if (!existing || existing.handoff_id !== params.handoffId) return null;
  const next: HandoffWorktreeOwnerMarker = {
    ...existing,
    state: 'activated',
    to_epoch: params.toEpoch,
    native_session_id: params.nativeSessionId,
    activation_receipt_id: params.activationReceiptId,
    transcript_summary: null,
    previous: null,
    updated_at: new Date().toISOString(),
  };
  writeWorktreeOwnerMarker(next, params.env);
  return next;
}

// ── Source Worktree Snapshot Digest & Preflight ─────────────────────────────

export interface StatusEntry {
  xy: string;
  path: string;
  origPath?: string;
  isUntracked: boolean;
}

export function parseGitStatusPorcelainZ(raw: Buffer): StatusEntry[] {
  const entries: StatusEntry[] = [];
  const text = raw.toString('utf8');
  let i = 0;
  while (i < text.length) {
    const nul = text.indexOf('\0', i);
    if (nul === -1) break;
    const rec = text.slice(i, nul);
    i = nul + 1;
    if (rec.length < 4) continue;
    const xy = rec.slice(0, 2);
    const path = rec.slice(3);
    let origPath: string | undefined;
    if (xy[0] === 'R' || xy[0] === 'C' || xy[1] === 'R' || xy[1] === 'C') {
      const nextNul = text.indexOf('\0', i);
      if (nextNul !== -1) {
        origPath = text.slice(i, nextNul);
        i = nextNul + 1;
      }
    }
    entries.push({ xy, path, ...(origPath ? { origPath } : {}), isUntracked: xy === '??' });
  }
  return entries;
}

interface StagedEntry { mode: string; oid: string; stage: string; path: string; }

export function parseLsFilesStageZ(raw: Buffer): StagedEntry[] {
  const out: StagedEntry[] = [];
  const parts = raw.toString('utf8').split('\0');
  for (const part of parts) {
    if (!part) continue;
    const tab = part.indexOf('\t');
    if (tab === -1) continue;
    const meta = part.slice(0, tab).trim().split(/\s+/);
    const path = part.slice(tab + 1);
    if (meta.length >= 3) {
      out.push({ mode: meta[0]!, oid: meta[1]!, stage: meta[2]!, path });
    }
  }
  return out;
}

export function parseLsTreeZ(raw: Buffer): Array<{ mode: string; type: string; oid: string; path: string }> {
  const out: Array<{ mode: string; type: string; oid: string; path: string }> = [];
  const parts = raw.toString('utf8').split('\0');
  for (const part of parts) {
    if (!part) continue;
    const tab = part.indexOf('\t');
    if (tab === -1) continue;
    const meta = part.slice(0, tab).trim().split(/\s+/);
    const path = part.slice(tab + 1);
    if (meta.length >= 3) {
      out.push({ mode: meta[0]!, type: meta[1]!, oid: meta[2]!, path });
    }
  }
  return out;
}

export function computeWorktreeDigest(
  repoRoot: string,
  baseEnv?: Record<string, string | undefined>,
  opts: { includeUncommitted?: boolean; maxFileBytes?: number } = {},
): string | null {
  const includeUncommitted = opts.includeUncommitted !== false;
  const maxFileBytes = opts.maxFileBytes ?? RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES;
  const headRes = runHardenedGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { baseEnv });
  if (!headRes.ok) return null;
  const headOid = headRes.stdout.toString('utf8').trim();
  const stageRes = runHardenedGit(repoRoot, ['ls-files', '--stage', '-z'], { baseEnv });
  if (!stageRes.ok) return null;
  const statusRes = runHardenedGit(
    repoRoot,
    includeUncommitted ? ['status', '--porcelain=v1', '-z', '-uall'] : ['status', '--porcelain=v1', '-z', '-uno'],
    { baseEnv },
  );
  if (!statusRes.ok) return null;
  const entries = parseGitStatusPorcelainZ(statusRes.stdout).sort((a, b) => a.path.localeCompare(b.path));

  const h = createHash('sha256');
  h.update('head:' + headOid + '\n');
  h.update('stage:');
  h.update(stageRes.stdout);
  h.update('\nworktree:\n');
  for (const e of entries) {
    if (!includeUncommitted && e.xy === '??') continue;
    h.update(e.xy + ':' + e.path + ':');
    const abs = resolve(join(repoRoot, e.path));
    const st = lstatOrNull(abs);
    if (!st) {
      h.update('missing\n');
    } else if (st.isSymbolicLink()) {
      h.update('symlink\n');
    } else if (st.isFile()) {
      if (st.size > maxFileBytes) {
        h.update('oversized:' + st.mode + ':' + st.size + ':' + st.mtimeMs + '\n');
      } else {
        const buf = readFileSync(abs);
        h.update('file:' + st.mode + ':' + sha256Text(buf) + '\n');
      }
    } else {
      h.update('other:' + st.mode + '\n');
    }
  }
  return h.digest('hex');
}

export function resolveRemoteBase(
  repoRoot: string,
  pushRemote: string | null,
  baseEnv?: Record<string, string | undefined>,
): string | null {
  const upSym = runHardenedGit(repoRoot, ['rev-parse', '--symbolic-full-name', '@{upstream}'], { baseEnv });
  if (upSym.ok) {
    const symName = upSym.stdout.toString('utf8').trim();
    const remoteScopedOk = !pushRemote || symName.startsWith('refs/remotes/' + pushRemote + '/');
    if (remoteScopedOk) {
      const mb = runHardenedGit(repoRoot, ['merge-base', 'HEAD', '@{upstream}'], { baseEnv });
      const oid = mb.stdout.toString('utf8').trim();
      if (mb.ok && GIT_OID_RE.test(oid)) return oid;
    }
  }
  const fallbackRemote = pushRemote ?? 'origin';
  if (validateRemoteName(fallbackRemote)) {
    const mbHead = runHardenedGit(repoRoot, ['merge-base', 'HEAD', 'refs/remotes/' + fallbackRemote + '/HEAD'], { baseEnv });
    const oid = mbHead.stdout.toString('utf8').trim();
    if (mbHead.ok && GIT_OID_RE.test(oid)) return oid;
  }
  return null;
}

export function collectVerifiedRemoteOids(
  repoRoot: string,
  pushRemote: string,
  pinnedRemoteUrl: string,
  allowLoopbackHttp: boolean,
  baseEnv?: Record<string, string | undefined>,
): { ok: true; oids: string[] } | { ok: false; stderr: string } {
  void pushRemote;
  const lsRes = runIsolatedNetworkGit(
    null,
    ['ls-remote', '--heads', '--tags', pinnedRemoteUrl],
    { baseEnv, allowLoopbackHttp, timeoutMs: 15_000 },
  );
  if (!lsRes.ok) {
    return { ok: false, stderr: lsRes.stderr.trim() || 'ls-remote failed' };
  }
  const candidates = new Set<string>();
  for (const line of lsRes.stdout.toString('utf8').split('\n')) {
    const m = line.match(/^([0-9a-f]{40})\t/);
    if (m) candidates.add(m[1]!);
  }
  if (candidates.size === 0) {
    return { ok: true, oids: [] };
  }
  const batchInput = [...candidates].map((oid) => oid + '^{commit}').join('\n') + '\n';
  const batchRes = runHardenedGit(
    repoRoot,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    { baseEnv, input: batchInput, maxBuffer: 16 * 1024 * 1024 },
  );
  if (!batchRes.ok) {
    return { ok: true, oids: [] };
  }
  const oids = new Set<string>();
  for (const line of batchRes.stdout.toString('utf8').split('\n')) {
    if (!line.startsWith('commit ')) continue;
    const oid = line.slice(7).trim();
    if (GIT_OID_RE.test(oid)) oids.add(oid);
  }
  return { ok: true, oids: [...oids] };
}

export async function collectVerifiedRemoteOidsAsync(
  repoRoot: string,
  pushRemote: string,
  pinnedRemoteUrl: string,
  allowLoopbackHttp: boolean,
  baseEnv?: Record<string, string | undefined>,
): Promise<{ ok: true; oids: string[] } | { ok: false; stderr: string }> {
  void pushRemote;
  const lsRes = await runIsolatedNetworkGitAsync(
    null,
    ['ls-remote', '--heads', '--tags', pinnedRemoteUrl],
    { baseEnv, allowLoopbackHttp, timeoutMs: 15_000 },
  );
  if (!lsRes.ok) {
    return { ok: false, stderr: lsRes.stderr.trim() || 'ls-remote failed' };
  }
  const candidates = new Set<string>();
  for (const line of lsRes.stdout.toString('utf8').split('\n')) {
    const m = line.match(/^([0-9a-f]{40})\t/);
    if (m) candidates.add(m[1]!);
  }
  if (candidates.size === 0) {
    return { ok: true, oids: [] };
  }
  const batchInput = [...candidates].map((oid) => oid + '^{commit}').join('\n') + '\n';
  const batchRes = await runHardenedGitAsync(
    repoRoot,
    ['cat-file', '--batch-check=%(objecttype) %(objectname)'],
    { baseEnv, input: batchInput, maxBuffer: 16 * 1024 * 1024 },
  );
  if (!batchRes.ok) {
    return { ok: true, oids: [] };
  }
  const oids = new Set<string>();
  for (const line of batchRes.stdout.toString('utf8').split('\n')) {
    if (!line.startsWith('commit ')) continue;
    const oid = line.slice(7).trim();
    if (GIT_OID_RE.test(oid)) oids.add(oid);
  }
  return { ok: true, oids: [...oids] };
}


// ── Patch Header Parsing & Pre-Checkout Git Tree Audit ──────────────────────

function unescapeGitQuotedPath(raw: string): string {
  const s = raw.trim();
  if (!(s.startsWith('"') && s.endsWith('"') && s.length >= 2)) return s;
  const inner = s.slice(1, -1);
  const bytes: number[] = [];
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === '\\' && i + 1 < inner.length) {
      const next = inner[i + 1]!;
      if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
        bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
        i += 3;
        continue;
      }
      const escMap: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34 };
      if (Object.hasOwn(escMap, next)) {
        bytes.push(escMap[next]!);
        i += 1;
        continue;
      }
    }
    const encoded = Buffer.from(ch, 'utf8');
    for (const b of encoded) bytes.push(b);
  }
  return Buffer.from(bytes).toString('utf8');
}

function stripDiffSidePrefix(rawPath: string): string {
  const beforeTab = rawPath.replace(/\t.*$/, '').trim();
  const unq = unescapeGitQuotedPath(beforeTab);
  if (unq === '/dev/null') return '';
  if (unq.startsWith('a/') || unq.startsWith('b/')) return unq.slice(2);
  return unq;
}

export function parseDiffGitHeaderPaths(rest: string): string[] {
  if (rest.includes('"')) {
    const tokens: string[] = [];
    let i = 0;
    while (i < rest.length && tokens.length < 2) {
      while (i < rest.length && rest[i] === ' ') i++;
      if (i >= rest.length) break;
      if (rest[i] === '"') {
        let j = i + 1;
        while (j < rest.length) {
          if (rest[j] === '\\') { j += 2; continue; }
          if (rest[j] === '"') { j++; break; }
          j++;
        }
        tokens.push(rest.slice(i, j));
        i = j;
      } else {
        const nextB = rest.indexOf(' b/', i);
        const nextQ = rest.indexOf(' "', i);
        const stop = nextB !== -1 && (nextQ === -1 || nextB < nextQ) ? nextB : nextQ;
        const end = stop === -1 ? rest.length : stop;
        tokens.push(rest.slice(i, end));
        i = end;
      }
    }
    return tokens.map(stripDiffSidePrefix).filter(Boolean);
  }
  if (rest.startsWith('a/')) {
    // Check exact midpoint first so filenames containing literal " b/" split accurately when unchanged.
    const len = rest.length;
    if ((len - 1) % 2 === 0) {
      const half = (len - 1) / 2;
      if (rest[half] === ' ' && rest.slice(half + 1, half + 3) === 'b/') {
        const left = rest.slice(2, half);
        const right = rest.slice(half + 3);
        if (left.length > 0 && left === right) return [left, right];
      }
    }
    const sepB = rest.lastIndexOf(' b/');
    if (sepB > 2) {
      return [rest.slice(2, sepB), rest.slice(sepB + 3)].filter(Boolean);
    }
  }
  return [];
}

export function extractPatchPaths(diffText: string): { ok: true; paths: string[] } | HandoffFailure {
  const paths = new Set<string>();
  const lines = diffText.split('\n');
  let oldRem = 0;
  let newRem = 0;
  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      if (line.startsWith(' ')) {
        if (oldRem > 0) oldRem--;
        if (newRem > 0) newRem--;
        continue;
      }
      if (line.startsWith('-')) {
        if (oldRem > 0) oldRem--;
        continue;
      }
      if (line.startsWith('+')) {
        if (newRem > 0) newRem--;
        continue;
      }
      if (line.startsWith('\\ No newline at end of file')) continue;
      oldRem = 0;
      newRem = 0;
    }
    const mHunk = line.match(/^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/);
    if (mHunk) {
      oldRem = mHunk[1] !== undefined ? Number.parseInt(mHunk[1], 10) : 1;
      newRem = mHunk[2] !== undefined ? Number.parseInt(mHunk[2], 10) : 1;
      continue;
    }
    if (/^(?:new|old) file mode 120000\b/.test(line) || /^new mode 120000\b/.test(line)) {
      return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Patch contains symlink mode 120000' };
    }
    if (/^(?:new|old) file mode 160000\b/.test(line) || /^new mode 160000\b/.test(line)) {
      return { ok: false, error_code: 'handoff_submodule_not_supported', message: 'Patch contains submodule mode 160000' };
    }
    if (line.startsWith('GIT binary patch') || line.startsWith('Binary files ')) {
      return { ok: false, error_code: 'handoff_binary_not_supported', message: 'Binary patch rejected during staging' };
    }
    if (line.startsWith('diff --git ')) {
      const hdrPaths = parseDiffGitHeaderPaths(line.slice('diff --git '.length).trim());
      if (hdrPaths.length === 0) {
        return { ok: false, error_code: 'handoff_unsafe_path', message: 'Malformed diff --git header in patch' };
      }
      for (const p of hdrPaths) paths.add(p);
      continue;
    }
    const mHdr = line.match(/^(?:\+\+\+ |--- |rename from |rename to |copy from |copy to )(.+)$/);
    if (mHdr) {
      const p = stripDiffSidePrefix(mHdr[1]!);
      if (p) paths.add(p);
    }
  }
  return { ok: true, paths: [...paths] };
}

export function auditGitTreeBeforeCheckout(
  gitDirCwd: string,
  treeOrCommitOid: string,
  allowSensitive: boolean,
  baseEnv?: Record<string, string | undefined>,
): { ok: true } | HandoffFailure {
  const lsRes = runHardenedGit(gitDirCwd, ['ls-tree', '-r', '-z', treeOrCommitOid], { baseEnv });
  if (!lsRes.ok) {
    return { ok: false, error_code: 'handoff_tree_audit_failed', message: lsRes.stderr.trim() || 'git ls-tree failed' };
  }
  for (const entry of parseLsTreeZ(lsRes.stdout)) {
    if (!isSafeRelativeRepoPath(entry.path)) {
      return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe path in git tree' };
    }
    if (entry.mode === '120000') {
      return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Symlink entry blocked in git tree: ' + entry.path };
    }
    if (entry.mode === '160000') {
      return { ok: false, error_code: 'handoff_submodule_not_supported', message: 'Submodule entry blocked in git tree: ' + entry.path };
    }
    if (isSecretGlobPath(entry.path)) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file blocked in git tree' };
    }
    if (!allowSensitive && isSensitiveConfigPath(entry.path)) {
      return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in destination tree: ' + entry.path };
    }
  }
  return { ok: true };
}

// ── Safe Owner-Keyed Abort & Exact-OID Remote Ref Deletion ──────────────────

export function deleteHandoffRemoteRef(params: {
  repoRoot: string;
  pinnedRemoteUrl: string;
  remoteRefName: string;
  expectedOid?: string | null;
  baseEnv?: Record<string, string | undefined>;
}): { ok: boolean; deleted: boolean; stderr: string } {
  if (!isValidHandoffRemoteRefName(params.remoteRefName)) {
    return { ok: false, deleted: false, stderr: 'Refusing non-canonical handoff ref delete' };
  }
  if (!params.expectedOid || !GIT_OID_RE.test(params.expectedOid)) {
    return { ok: false, deleted: false, stderr: 'Refusing remote ref delete without exact expectedOid' };
  }
  const urlCheck = validatePinnedGitRemoteUrl(params.pinnedRemoteUrl);
  if (!urlCheck.ok) {
    return { ok: false, deleted: false, stderr: urlCheck.reason };
  }
  const repoReal = realpathSync(resolve(params.repoRoot));
  const args = [
    'push',
    '--receive-pack=git-receive-pack',
    '--force-with-lease=' + params.remoteRefName + ':' + params.expectedOid,
    params.pinnedRemoteUrl,
    ':' + params.remoteRefName,
  ];
  const res = runIsolatedNetworkGit(repoReal, args, {
    baseEnv: params.baseEnv,
    allowLoopbackHttp: urlCheck.allowLoopbackHttp,
    timeoutMs: 15_000,
  });
  return { ok: res.ok, deleted: res.ok, stderr: res.stderr.trim() };
}

export async function deleteHandoffRemoteRefAsync(params: {
  repoRoot: string;
  pinnedRemoteUrl: string;
  remoteRefName: string;
  expectedOid?: string | null;
  baseEnv?: Record<string, string | undefined>;
}): Promise<{ ok: boolean; deleted: boolean; stderr: string }> {
  if (!isValidHandoffRemoteRefName(params.remoteRefName)) {
    return { ok: false, deleted: false, stderr: 'Refusing non-canonical handoff ref delete' };
  }
  if (!params.expectedOid || !GIT_OID_RE.test(params.expectedOid)) {
    return { ok: false, deleted: false, stderr: 'Refusing remote ref delete without exact expectedOid' };
  }
  const urlCheck = validatePinnedGitRemoteUrl(params.pinnedRemoteUrl);
  if (!urlCheck.ok) {
    return { ok: false, deleted: false, stderr: urlCheck.reason };
  }
  const repoReal = realpathSync(resolve(params.repoRoot));
  const args = [
    'push',
    '--receive-pack=git-receive-pack',
    '--force-with-lease=' + params.remoteRefName + ':' + params.expectedOid,
    params.pinnedRemoteUrl,
    ':' + params.remoteRefName,
  ];
  const res = await runIsolatedNetworkGitAsync(repoReal, args, {
    baseEnv: params.baseEnv,
    allowLoopbackHttp: urlCheck.allowLoopbackHttp,
    timeoutMs: 15_000,
  });
  return { ok: res.ok, deleted: res.ok, stderr: res.stderr.trim() };
}

export function abortHandoffWorkspace(params: {
  sessionId: string;
  handoffId: string;
  env?: Record<string, string | undefined>;
}): { removed: boolean; skippedReason?: string } {
  const marker = readWorktreeOwnerMarker(params.sessionId, params.env);
  if (!marker) {
    return { removed: false, skippedReason: 'no_owner_marker' };
  }
  if (marker.handoff_id !== params.handoffId) {
    return { removed: false, skippedReason: 'owned_by_different_handoff' };
  }
  if (!releaseStagedHandoff(params.sessionId, params.handoffId, params.env)) {
    return { removed: false, skippedReason: 'activated_without_stop_confirmation' };
  }
  return { removed: true };
}
