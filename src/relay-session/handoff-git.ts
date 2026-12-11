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
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { spawnSync } from '../core/spawn.ts';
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

export function abortHandoffWorkspace(params: {
  sessionId: string;
  handoffId: string;
  forceIfStopConfirmed?: boolean;
  env?: Record<string, string | undefined>;
}): { removed: boolean; skippedReason?: string } {
  const { worktreeDir, ownerMarkerPath } = resolveHandoffWorktreeDir(params.sessionId, params.env);
  const marker = readWorktreeOwnerMarker(params.sessionId, params.env);
  if (!marker) {
    return { removed: false, skippedReason: 'no_owner_marker' };
  }
  if (marker.handoff_id !== params.handoffId) {
    return { removed: false, skippedReason: 'owned_by_different_handoff' };
  }
  if (marker.state === 'activated' && !params.forceIfStopConfirmed) {
    return { removed: false, skippedReason: 'activated_without_stop_confirmation' };
  }
  if (marker.worktree_dir === worktreeDir) {
    try { rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }
  try { unlinkSync(ownerMarkerPath); } catch { /* silent-read-ok */ }
  return { removed: true };
}
