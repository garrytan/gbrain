/**
 * Quiescence-first two-phase local<->remote handoff protocol for
 * GBrain Agent Relay v2 (Section 6): preflight, post-quiesce export/push,
 * hardened destination staging, and full-tree post-materialization audit.
 *
 * Strictly engine-free; zero src/relay/ imports.
 */
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { lstatOrNull } from './paths.ts';
import type { RelayV2SanitizeOpts } from './sanitize.ts';
import type { RelayV2HandoffStrategy, RelayV2HandoffTransport } from './types.ts';
import {
  GIT_OID_RE,
  RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES,
  RELAY_V2_HANDOFF_MAX_COMMIT_LOG_LINES,
  RELAY_V2_HANDOFF_MAX_DISCLOSED_OBJECTS,
  RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES,
  SAFE_BRANCH_RE,
  UNICODE_FORMAT_RE,
  auditGitTreeBeforeCheckout,
  buildHandoffRemoteRefName,
  collectVerifiedRemoteOids,
  collectVerifiedRemoteOidsAsync,
  computeWorktreeDigest,
  createBoundedCommitBundleBase64,
  isBinaryBuffer,
  isSafeRelativeRepoPath,
  isSecretGlobPath,
  isSensitiveConfigPath,
  parseGitStatusPorcelainZ,
  parseLsFilesStageZ,
  parseLsTreeZ,
  parseRawGitTreeEntries,
  resolveRemoteBase,
  runHardenedGit,
  runIsolatedNetworkGit,
  runIsolatedNetworkGitAsync,
  scanHandoffTextNoRewrite,
  sha256Text,
  validatePinnedGitRemoteUrl,
  validateRemoteName,
  type HandoffExportPreflightOk,
  type HandoffFailure,
  type HandoffGitRefManifest,
  type HandoffPatchBundleManifest,
  type HandoffPreflightResult,
  type HandoffTranscriptOnlyManifest,
} from './handoff-git.ts';

export * from './handoff-git.ts';
export * from './handoff-stage.ts';

export interface PreflightHandoffExportOpts {
  repoRoot: string;
  sessionId: string;
  handoffId: string;
  fromEpoch: number;
  toEpoch: number;
  strategy: RelayV2HandoffStrategy;
  includeUncommitted?: boolean;
  allowSensitiveConfigFiles?: boolean;
  /** Pinned remote-name -> remote-URL map from worker-v2.config.json (never read untrusted .git/config URLs unpinned). */
  pinnedPushRemotes?: Readonly<Record<string, string>>;
  sanitizeOpts?: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}

/**
 * Run ALL preflight & secret/binary/upstream/blob gates BEFORE quiescing Src
 * and BEFORE creating any git object or pushing any ref.
 */
function scanDirtyWorkspaceForPreflight(params: {
  repoReal: string;
  stagedEntries: ReturnType<typeof parseLsFilesStageZ>;
  statusEntries: ReturnType<typeof parseGitStatusPorcelainZ>;
  headOidsByPath: ReadonlyMap<string, string>;
  allowSensitive: boolean;
  sanOpts: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}): { ok: true; untrackedFiles: Array<{ path: string; content: string }> } | HandoffFailure {
  const { repoReal, stagedEntries, statusEntries, headOidsByPath, allowSensitive, sanOpts, baseEnv } = params;
  const untrackedFiles: Array<{ path: string; content: string }> = [];

  for (const se of stagedEntries) {
    if (se.stage !== '0') {
      return { ok: false, error_code: 'handoff_unmerged_index', message: 'Unmerged index conflict entry blocks handoff: ' + se.path };
    }
    if (!isSafeRelativeRepoPath(se.path)) {
      return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe staged path: ' + se.path };
    }
    if (se.mode === '160000') {
      if (headOidsByPath.get(se.path) !== se.oid) {
        return { ok: false, error_code: 'handoff_submodule_not_supported', message: 'Dirty submodule not supported in handoff: ' + se.path };
      }
      continue;
    }
    if (headOidsByPath.get(se.path) === se.oid) continue;
    if (se.mode === '120000') {
      return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Dirty symlink not supported in handoff: ' + se.path };
    }
    if (isSecretGlobPath(se.path)) {
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in staged index' };
    }
    if (!allowSensitive && isSensitiveConfigPath(se.path)) {
      return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked without explicit approval: ' + se.path };
    }
    const blobRes = runHardenedGit(repoReal, ['cat-file', 'blob', se.oid], { baseEnv });
    if (!blobRes.ok) {
      return { ok: false, error_code: 'handoff_index_read_failed', message: 'Failed reading staged blob for ' + se.path };
    }
    if (blobRes.stdout.byteLength > RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES) {
      return { ok: false, error_code: 'handoff_manifest_too_large', message: 'Staged file exceeds 2 MiB scan cap: ' + se.path };
    }
    if (isBinaryBuffer(blobRes.stdout)) {
      return { ok: false, error_code: 'handoff_binary_not_supported', message: 'Dirty staged binary file not supported: ' + se.path };
    }
    if (!scanHandoffTextNoRewrite(blobRes.stdout.toString('utf8'), sanOpts)) {
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in staged file' };
    }
  }

  const sortedEntries = [...statusEntries].sort((a, b) => a.path.localeCompare(b.path));
  for (const e of sortedEntries) {
    const checkPaths = e.origPath ? [e.path, e.origPath] : [e.path];
    for (const cp of checkPaths) {
      if (!isSafeRelativeRepoPath(cp)) {
        return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe working-tree path: ' + cp };
      }
      if (isSecretGlobPath(cp)) {
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in working tree' };
      }
      if (!allowSensitive && isSensitiveConfigPath(cp)) {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked without explicit approval: ' + cp };
      }
    }
    const abs = resolve(join(repoReal, e.path));
    const relFromRoot = relative(repoReal, abs);
    if (!relFromRoot || relFromRoot === '..' || relFromRoot.startsWith('..' + sep) || isAbsolute(relFromRoot)) {
      return { ok: false, error_code: 'handoff_unsafe_path', message: 'Working-tree path escapes repo root: ' + e.path };
    }
    const st = lstatOrNull(abs);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Symlink not supported in handoff: ' + e.path };
    }
    if (st.isDirectory()) {
      return { ok: false, error_code: 'handoff_submodule_not_supported', message: 'Dirty directory/submodule not supported in handoff: ' + e.path };
    }
    if (!st.isFile()) {
      return { ok: false, error_code: 'handoff_unsupported_file_type', message: 'Non-regular file in working tree: ' + e.path };
    }
    if (st.size > RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES) {
      return { ok: false, error_code: 'handoff_manifest_too_large', message: 'Dirty file exceeds 2 MiB cap: ' + e.path };
    }
    const buf = readFileSync(abs);
    if (isBinaryBuffer(buf)) {
      return { ok: false, error_code: 'handoff_binary_not_supported', message: 'Dirty binary file not supported: ' + e.path };
    }
    const content = buf.toString('utf8');
    if (!scanHandoffTextNoRewrite(content, sanOpts)) {
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in working-tree file' };
    }
    if (e.isUntracked) untrackedFiles.push({ path: e.path, content });
  }
  return { ok: true, untrackedFiles };
}

function checkTreeEntryNamePolicy(
  entryName: string,
  fullPath: string,
  allowSensitive: boolean,
  sanOpts: RelayV2SanitizeOpts,
): HandoffFailure | null {
  if (isSecretGlobPath(entryName) || isSecretGlobPath(fullPath)) {
    return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file path found in newly disclosed commits' };
  }
  if (!allowSensitive && (isSensitiveConfigPath(entryName) || isSensitiveConfigPath(fullPath))) {
    return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file found in newly disclosed commits' };
  }
  if (!scanHandoffTextNoRewrite(entryName, sanOpts) || !scanHandoffTextNoRewrite(fullPath, sanOpts)) {
    return { ok: false, error_code: 'relay_secret_blocked', message: 'Credential detected in newly disclosed git tree entry name' };
  }
  return null;
}

function scanDisclosedTreeEntries(params: {
  repoReal: string;
  treeOids: Array<{ oid: string; size: number; prefix: string }>;
  allowSensitive: boolean;
  sanOpts: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}): HandoffFailure | { ok: true } {
  const { repoReal, treeOids, allowSensitive, sanOpts, baseEnv } = params;
  if (treeOids.length === 0) return { ok: true };
  const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
  let idx = 0;
  while (idx < treeOids.length) {
    const chunk: Array<{ oid: string; prefix: string }> = [];
    let chunkBytes = 0;
    while (idx < treeOids.length) {
      const item = treeOids[idx]!;
      if (chunk.length > 0 && chunkBytes + item.size > MAX_CHUNK_BYTES) break;
      chunk.push({ oid: item.oid, prefix: item.prefix });
      chunkBytes += item.size + 64;
      idx++;
    }
    const batchRead = runHardenedGit(
      repoReal,
      ['cat-file', '--batch'],
      { baseEnv, input: chunk.map((c) => c.oid).join('\n') + '\n', maxBuffer: Math.max(16 * 1024 * 1024, chunkBytes + 1024 * 1024) },
    );
    if (!batchRead.ok) {
      return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'git cat-file --batch failed on newly disclosed trees' };
    }
    const raw = batchRead.stdout;
    let pos = 0;
    for (const item of chunk) {
      const nl = raw.indexOf(0x0a, pos);
      if (nl === -1) return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Truncated cat-file --batch tree header for ' + item.oid };
      const parts = raw.slice(pos, nl).toString('utf8').trim().split(' ');
      if (parts[1] !== 'tree') return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Unexpected batch tree object type for ' + item.oid };
      const byteLen = Number.parseInt(parts[2] ?? '-1', 10);
      pos = nl + 1;
      if (!Number.isFinite(byteLen) || byteLen < 0 || pos + byteLen > raw.length) {
        return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Truncated cat-file --batch tree payload for ' + item.oid };
      }
      const treeBuf = raw.subarray(pos, pos + byteLen);
      pos += byteLen + 1;
      const entries = parseRawGitTreeEntries(treeBuf);
      if (!entries) {
        return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Malformed git tree object ' + item.oid };
      }
      for (const entry of entries) {
        const fullPath = item.prefix ? item.prefix + '/' + entry.name : entry.name;
        const hit = checkTreeEntryNamePolicy(entry.name, fullPath, allowSensitive, sanOpts);
        if (hit) return hit;
        // Guard against newly-added .kube/.docker directory pointing to an already-pushed tree containing config/config.json.
        const normName = entry.name.replace(UNICODE_FORMAT_RE, '').toLowerCase();
        if (entry.mode === '40000' && (normName === '.kube' || normName === '.docker')) {
          const subRes = runHardenedGit(repoReal, ['ls-tree', '-z', entry.oid], { baseEnv });
          if (!subRes.ok) {
            return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Failed inspecting subtree for sensitive directory' };
          }
          for (const sub of parseLsTreeZ(subRes.stdout)) {
            const subPath = fullPath + '/' + sub.path;
            const subHit = checkTreeEntryNamePolicy(sub.path, subPath, allowSensitive, sanOpts);
            if (subHit) return subHit;
          }
        }
      }
    }
  }
  return { ok: true };
}

function scanDisclosedGitObjectsWithOids(params: {
  repoReal: string;
  commitish: string;
  remoteOids: readonly string[];
  allowSensitive: boolean;
  sanOpts: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}): HandoffFailure | { ok: true } {
  const { repoReal, commitish, remoteOids, allowSensitive, sanOpts, baseEnv } = params;
  // Never fall back to local tracking refs (--remotes=...): if the remote is empty, scan ALL reachable objects.
  const revStdin = [commitish, ...(remoteOids.length > 0 ? ['--not', ...remoteOids] : [])].join('\n') + '\n';

  const revRes = runHardenedGit(repoReal, ['rev-list', '--objects', '--stdin'], { baseEnv, input: revStdin });
  if (!revRes.ok) {
    return { ok: false, error_code: 'handoff_rev_list_failed', message: revRes.stderr.trim() || 'git rev-list failed' };
  }
  const lines = revRes.stdout.toString('utf8').split('\n').filter(Boolean);
  if (lines.length > RELAY_V2_HANDOFF_MAX_DISCLOSED_OBJECTS) {
    return { ok: false, error_code: 'handoff_too_many_unpushed_objects', message: 'Too many newly disclosed git objects to scan safely' };
  }
  const uniqueOids: string[] = [];
  const seenOids = new Set<string>();
  const pathByOid = new Map<string, string>();
  for (const line of lines) {
    const sp = line.indexOf(' ');
    const oid = sp === -1 ? line.trim() : line.slice(0, sp).trim();
    const objPath = sp === -1 ? '' : line.slice(sp + 1);
    if (objPath) {
      const hit = checkTreeEntryNamePolicy(objPath, objPath, allowSensitive, sanOpts);
      if (hit) return hit;
    }
    if (GIT_OID_RE.test(oid) && !seenOids.has(oid)) {
      seenOids.add(oid);
      uniqueOids.push(oid);
      if (objPath) pathByOid.set(oid, objPath);
    }
  }

  // Scan 100% of newly disclosed commit messages and author/committer headers.
  const logRes = runHardenedGit(repoReal, ['log', '--format=raw', '--no-textconv', '--stdin'], { baseEnv, input: revStdin });
  if (!logRes.ok) {
    return { ok: false, error_code: 'handoff_commit_scan_failed', message: 'git log raw scan failed' };
  }
  if (!scanHandoffTextNoRewrite(logRes.stdout.toString('utf8'), sanOpts)) {
    return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in newly disclosed commit headers or messages' };
  }

  if (uniqueOids.length === 0) return { ok: true };

  // Partition unique OIDs into trees (for deduplication-proof path scanning) and blobs via one cat-file --batch-check.
  const batchCheck = runHardenedGit(
    repoReal,
    ['cat-file', '--batch-check=%(objecttype) %(objectsize) %(objectname)'],
    { baseEnv, input: uniqueOids.join('\n') + '\n' },
  );
  if (!batchCheck.ok) {
    return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'git cat-file --batch-check failed' };
  }
  const blobOids: Array<{ oid: string; size: number }> = [];
  const treeOids: Array<{ oid: string; size: number; prefix: string }> = [];
  for (const line of batchCheck.stdout.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const [objType, sizeStr, oid] = line.trim().split(' ');
    if (!oid || !GIT_OID_RE.test(oid)) continue;
    const size = Number.parseInt(sizeStr ?? '0', 10);
    if (objType === 'tree') {
      if (!Number.isFinite(size) || size > RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES) {
        return { ok: false, error_code: 'handoff_tree_audit_failed', message: 'Oversized tree object in newly disclosed commits: ' + oid };
      }
      treeOids.push({ oid, size, prefix: pathByOid.get(oid) ?? '' });
      continue;
    }
    if (objType !== 'blob') continue;
    if (!Number.isFinite(size) || size > RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Unscannable oversized blob in newly disclosed commits: ' + oid };
    }
    blobOids.push({ oid, size });
  }

  // Enumerate EVERY entry of EVERY newly-disclosed tree so secret/credential filenames pointing to already-pushed blobs cannot bypass rev-list deduplication!
  const treeScan = scanDisclosedTreeEntries({ repoReal, treeOids, allowSensitive, sanOpts, baseEnv });
  if (!treeScan.ok) return treeScan;

  // Batch blob reads in <= 8 MiB groups to avoid huge maxBuffer allocations while eliminating per-blob subprocess storms.
  const MAX_CHUNK_BYTES = 8 * 1024 * 1024;
  let idx = 0;
  while (idx < blobOids.length) {
    const chunk: string[] = [];
    let chunkBytes = 0;
    while (idx < blobOids.length) {
      const item = blobOids[idx]!;
      if (chunk.length > 0 && chunkBytes + item.size > MAX_CHUNK_BYTES) break;
      chunk.push(item.oid);
      chunkBytes += item.size + 64;
      idx++;
    }
    const batchRead = runHardenedGit(
      repoReal,
      ['cat-file', '--batch'],
      { baseEnv, input: chunk.join('\n') + '\n', maxBuffer: Math.max(16 * 1024 * 1024, chunkBytes + 1024 * 1024) },
    );
    if (!batchRead.ok) {
      return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'git cat-file --batch failed' };
    }
    const raw = batchRead.stdout;
    let pos = 0;
    for (const expectedOid of chunk) {
      const nl = raw.indexOf(0x0a, pos);
      if (nl === -1) return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'Truncated cat-file --batch header for ' + expectedOid };
      const hdr = raw.slice(pos, nl).toString('utf8').trim();
      const parts = hdr.split(' ');
      if (parts[1] !== 'blob') return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'Unexpected batch object type for ' + expectedOid };
      const byteLen = Number.parseInt(parts[2] ?? '-1', 10);
      pos = nl + 1;
      if (!Number.isFinite(byteLen) || byteLen < 0 || pos + byteLen > raw.length) {
        return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'Truncated cat-file --batch payload for ' + expectedOid };
      }
      const blobBuf = raw.subarray(pos, pos + byteLen);
      pos += byteLen + 1;
      if (isBinaryBuffer(blobBuf)) {
        return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Unscannable binary blob in newly disclosed commits: ' + expectedOid };
      }
      if (!scanHandoffTextNoRewrite(blobBuf.toString('utf8'), sanOpts)) {
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in newly disclosed commit blob: ' + expectedOid };
      }
    }
  }
  return { ok: true };
}

function scanDisclosedGitObjects(params: {
  repoReal: string;
  commitish: string;
  pushRemote: string;
  pinnedRemoteUrl: string;
  allowLoopbackHttp: boolean;
  allowSensitive: boolean;
  sanOpts: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
  preVerifiedRemoteOids?: { ok: true; oids: string[] } | { ok: false; stderr: string };
}): HandoffFailure | { ok: true } {
  const remoteRes =
    params.preVerifiedRemoteOids ??
    collectVerifiedRemoteOids(params.repoReal, params.pushRemote, params.pinnedRemoteUrl, params.allowLoopbackHttp, params.baseEnv);
  if (!remoteRes.ok) {
    return {
      ok: false,
      error_code: 'handoff_ls_remote_failed',
      message: 'Failed verifying destination remote OIDs before export: ' + remoteRes.stderr,
    };
  }
  return scanDisclosedGitObjectsWithOids({
    repoReal: params.repoReal,
    commitish: params.commitish,
    remoteOids: remoteRes.oids,
    allowSensitive: params.allowSensitive,
    sanOpts: params.sanOpts,
    baseEnv: params.baseEnv,
  });
}

async function scanDisclosedGitObjectsAsync(params: {
  repoReal: string;
  commitish: string;
  pushRemote: string;
  pinnedRemoteUrl: string;
  allowLoopbackHttp: boolean;
  allowSensitive: boolean;
  sanOpts: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}): Promise<HandoffFailure | { ok: true }> {
  const remoteRes = await collectVerifiedRemoteOidsAsync(
    params.repoReal,
    params.pushRemote,
    params.pinnedRemoteUrl,
    params.allowLoopbackHttp,
    params.baseEnv,
  );
  if (!remoteRes.ok) {
    return {
      ok: false,
      error_code: 'handoff_ls_remote_failed',
      message: 'Failed verifying destination remote OIDs before export: ' + remoteRes.stderr,
    };
  }
  return scanDisclosedGitObjectsWithOids({
    repoReal: params.repoReal,
    commitish: params.commitish,
    remoteOids: remoteRes.oids,
    allowSensitive: params.allowSensitive,
    sanOpts: params.sanOpts,
    baseEnv: params.baseEnv,
  });
}

function selectPinnedPushRemote(
  pinnedPushRemotes?: Readonly<Record<string, string>>,
): { ok: true; pushRemote: string | null; pinnedRemoteUrl: string | null; allowLoopbackHttp: boolean } | HandoffFailure {
  const pinnedEntries = Object.entries(pinnedPushRemotes ?? {}).filter(([name]) => validateRemoteName(name));
  if (pinnedEntries.length === 0) {
    return { ok: true, pushRemote: null, pinnedRemoteUrl: null, allowLoopbackHttp: false };
  }
  const preferred = pinnedEntries.find(([n]) => n === 'origin') ?? pinnedEntries[0]!;
  const urlCheck = validatePinnedGitRemoteUrl(preferred[1]);
  if (!urlCheck.ok) {
    return { ok: false, error_code: 'handoff_push_remote_invalid', message: 'Pinned push remote URL failed validation: ' + urlCheck.reason };
  }
  return { ok: true, pushRemote: preferred[0], pinnedRemoteUrl: preferred[1].trim(), allowLoopbackHttp: urlCheck.allowLoopbackHttp };
}

type PreflightInternalResult =
  | HandoffPreflightResult
  | {
      ok: 'needs_async_git_ref';
      repoReal: string;
      remoteBase: string;
      headCommit: string;
      branch: string | null;
      pushRemote: string;
      pinnedRemoteUrl: string;
      allowLoopbackHttp: boolean;
      allowSensitive: boolean;
      sanOpts: RelayV2SanitizeOpts;
      worktreeDigest: string;
    };

function preflightHandoffExportCore(
  opts: PreflightHandoffExportOpts,
  mode: {
    deferGitRefScan?: boolean;
    preVerifiedRemoteOids?: { ok: true; oids: string[] } | { ok: false; stderr: string };
  } = {},
): PreflightInternalResult {
  if (opts.strategy === 'transcript_only') {
    return {
      ok: true,
      resolved_transport: 'transcript_only',
      remote_base: null,
      head_commit: null,
      branch: null,
      push_remote: null,
      pinned_remote_url: null,
      remote_ref_name: null,
      worktree_digest: null,
    };
  }

  const repoReal = realpathSync(resolve(opts.repoRoot));
  const sanOpts: RelayV2SanitizeOpts = { ...(opts.sanitizeOpts ?? {}), allowedWorkspaceRoots: [repoReal], detectOnly: true };

  const headRes = runHardenedGit(repoReal, ['rev-parse', '--verify', 'HEAD'], { baseEnv: opts.baseEnv });
  if (!headRes.ok) {
    return { ok: false, error_code: 'handoff_not_a_git_repo', message: 'Source workspace has no valid HEAD commit' };
  }
  const headCommit = headRes.stdout.toString('utf8').trim();
  const branchRes = runHardenedGit(repoReal, ['symbolic-ref', '--short', '-q', 'HEAD'], { baseEnv: opts.baseEnv });
  const rawBranch = branchRes.ok ? branchRes.stdout.toString('utf8').trim() : '';
  const branch = rawBranch && SAFE_BRANCH_RE.test(rawBranch) ? rawBranch : null;

  const pinnedSel = selectPinnedPushRemote(opts.pinnedPushRemotes);
  if (!pinnedSel.ok) return pinnedSel;
  const { pushRemote, pinnedRemoteUrl, allowLoopbackHttp } = pinnedSel;
  if (opts.strategy === 'git_ref' && (!pushRemote || !pinnedRemoteUrl)) {
    return { ok: false, error_code: 'handoff_push_remote_not_allowlisted', message: 'git_ref handoff requires an operator-allowlisted pinned push remote' };
  }

  // Resolve remote_base BEFORE quiescing Src.
  const remoteBase = resolveRemoteBase(repoReal, pushRemote, opts.baseEnv);
  if (!remoteBase) {
    return { ok: false, error_code: 'handoff_missing_upstream', message: 'Missing upstream or remote HEAD merge-base; push branch or use transcript_only' };
  }

  const includeUncommitted = opts.includeUncommitted !== false;
  const allowSensitive = opts.allowSensitiveConfigFiles === true;

  // Step 1: Scan working-tree dirty/untracked files directly from disk AND staged index entries BEFORE creating any git object.
  const statusRes = runHardenedGit(repoReal, ['status', '--porcelain=v1', '-z', '-uall'], { baseEnv: opts.baseEnv });
  if (!statusRes.ok) {
    return { ok: false, error_code: 'handoff_git_status_failed', message: statusRes.stderr.trim() || 'git status failed' };
  }
  const statusEntries = parseGitStatusPorcelainZ(statusRes.stdout);
  const untrackedFiles: Array<{ path: string; content: string }> = [];

  const stageRes = runHardenedGit(repoReal, ['ls-files', '--stage', '-z'], { baseEnv: opts.baseEnv });
  if (!stageRes.ok) {
    return { ok: false, error_code: 'handoff_git_index_failed', message: stageRes.stderr.trim() || 'git ls-files failed' };
  }
  const stagedEntries = parseLsFilesStageZ(stageRes.stdout);
  const headTreeRes = runHardenedGit(repoReal, ['ls-tree', '-r', '-z', 'HEAD'], { baseEnv: opts.baseEnv });
  const headOidsByPath = new Map<string, string>();
  if (headTreeRes.ok) {
    for (const te of parseLsTreeZ(headTreeRes.stdout)) {
      headOidsByPath.set(te.path, te.oid);
    }
  }

  // Audit the committed HEAD tree BEFORE quiescing Src so symlinks, submodules, and sensitive configs fail before stopping Src!
  const headTreeAudit = auditGitTreeBeforeCheckout(repoReal, 'HEAD', allowSensitive, opts.baseEnv);
  if (!headTreeAudit.ok) return headTreeAudit;

  if (includeUncommitted) {
    const dirtyScan = scanDirtyWorkspaceForPreflight({
      repoReal,
      stagedEntries,
      statusEntries,
      headOidsByPath,
      allowSensitive,
      sanOpts,
      baseEnv: opts.baseEnv,
    });
    if (!dirtyScan.ok) return dirtyScan;
    untrackedFiles.push(...dirtyScan.untrackedFiles);
  }

  const runGitRefDisclosureScan = (): HandoffFailure | { ok: true } => {
    if (!pushRemote || !pinnedRemoteUrl) {
      return { ok: false, error_code: 'handoff_push_remote_not_allowlisted', message: 'git_ref handoff requires an allowlisted push remote' };
    }
    return scanDisclosedGitObjects({
      repoReal,
      commitish: 'HEAD',
      pushRemote,
      pinnedRemoteUrl,
      allowLoopbackHttp,
      allowSensitive,
      sanOpts,
      baseEnv: opts.baseEnv,
      preVerifiedRemoteOids: mode.preVerifiedRemoteOids,
    });
  };

  // Capture worktree digest BEFORE quiesce so post-quiesce drift is caught deterministically.
  const worktreeDigest = computeWorktreeDigest(repoReal, opts.baseEnv, { includeUncommitted });
  if (!worktreeDigest) {
    return { ok: false, error_code: 'handoff_digest_failed', message: 'Failed to compute source worktree digest' };
  }

  const returnGitRefFallback = (): PreflightInternalResult => {
    if (!pushRemote || !pinnedRemoteUrl) {
      return { ok: false, error_code: 'handoff_manifest_too_large', message: 'Handoff patch_bundle manifest exceeds 2 MiB cap' };
    }
    if (mode.deferGitRefScan) {
      return {
        ok: 'needs_async_git_ref',
        repoReal,
        remoteBase,
        headCommit,
        branch,
        pushRemote,
        pinnedRemoteUrl,
        allowLoopbackHttp,
        allowSensitive,
        sanOpts,
        worktreeDigest,
      };
    }
    const gate = runGitRefDisclosureScan();
    if (!gate.ok) return gate;
    return {
      ok: true,
      resolved_transport: 'git_ref',
      remote_base: remoteBase,
      head_commit: headCommit,
      branch,
      push_remote: pushRemote,
      pinned_remote_url: pinnedRemoteUrl,
      remote_ref_name: buildHandoffRemoteRefName(opts.sessionId, opts.toEpoch),
      worktree_digest: worktreeDigest,
    };
  };

  if (opts.strategy === 'git_ref') {
    return returnGitRefFallback();
  }

  // patch_bundle (or auto trying patch_bundle first): check committed secret paths & binary diffs.
  const committedNames = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', remoteBase, 'HEAD'], { baseEnv: opts.baseEnv });
  if (!committedNames.ok) {
    return { ok: false, error_code: 'handoff_diff_failed', message: committedNames.stderr.trim() || 'git diff name-only failed' };
  }
  for (const p of committedNames.stdout.toString('utf8').split('\n').filter(Boolean)) {
    if (isSecretGlobPath(p)) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file path in unpushed commits' };
    }
  }
  const committedNumstat = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv', '--numstat', remoteBase, 'HEAD'], { baseEnv: opts.baseEnv });
  if (committedNumstat.ok) {
    for (const line of committedNumstat.stdout.toString('utf8').split('\n')) {
      if (line.startsWith('-\t-\t')) {
        return { ok: false, error_code: 'handoff_binary_not_supported', message: 'Binary file diff not supported in patch_bundle handoff' };
      }
    }
  }
  const committedDiffRes = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv', remoteBase, 'HEAD'], { baseEnv: opts.baseEnv });
  if (!committedDiffRes.ok) {
    return { ok: false, error_code: 'handoff_diff_failed', message: committedDiffRes.stderr.trim() || 'committed diff failed' };
  }
  let stagedDiff = '';
  let unstagedDiff = '';
  if (includeUncommitted) {
    const stagedRes = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv', '--cached'], { baseEnv: opts.baseEnv });
    const unstagedRes = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv'], { baseEnv: opts.baseEnv });
    if (!stagedRes.ok || !unstagedRes.ok) {
      return { ok: false, error_code: 'handoff_diff_failed', message: 'Failed computing staged/unstaged diff' };
    }
    stagedDiff = stagedRes.stdout.toString('utf8');
    unstagedDiff = unstagedRes.stdout.toString('utf8');
  }
  const logSummaryRes = runHardenedGit(
    repoReal,
    ['log', '--no-textconv', '-n', String(RELAY_V2_HANDOFF_MAX_COMMIT_LOG_LINES), '--format=%H%x09%s', remoteBase + '..HEAD'],
    { baseEnv: opts.baseEnv },
  );
  const commitLog = logSummaryRes.ok
    ? logSummaryRes.stdout.toString('utf8').split('\n').filter(Boolean)
    : [];

  const committedDiffText = committedDiffRes.stdout.toString('utf8');
  // Scan ALL plain-text diffs and commit messages BEFORE JSON escaping (JSON escaping " breaks labelled-secret regexes).
  for (const [label, plainText] of [
    ['committed_diff', committedDiffText],
    ['staged_diff', stagedDiff],
    ['unstaged_diff', unstagedDiff],
    ['commit_log', commitLog.join('\n')],
  ] as const) {
    if (plainText && !scanHandoffTextNoRewrite(plainText, sanOpts)) {
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in handoff patch_bundle ' + label + ' before quiesce' };
    }
  }
  let commitBundleBase64: string | undefined;
  if (remoteBase !== headCommit) {
    // Scan 100% of intermediate commits/trees/blobs in remoteBase..HEAD locally before bundling so deleted secrets/binaries cannot ride in the bundle!
    const localDisclosure = scanDisclosedGitObjectsWithOids({
      repoReal,
      commitish: 'HEAD',
      remoteOids: [remoteBase],
      allowSensitive,
      sanOpts,
      baseEnv: opts.baseEnv,
    });
    if (!localDisclosure.ok) return localDisclosure;
    const bundleRes = createBoundedCommitBundleBase64(repoReal, remoteBase, headCommit, opts.baseEnv);
    if (!bundleRes.ok) {
      if (bundleRes.stderr === 'bundle_too_large') {
        if (opts.strategy === 'auto' && pushRemote && pinnedRemoteUrl) return returnGitRefFallback();
        return { ok: false, error_code: 'handoff_manifest_too_large', message: 'Handoff patch_bundle commit bundle exceeds 2 MiB cap' };
      }
      return { ok: false, error_code: 'handoff_bundle_create_failed', message: bundleRes.stderr };
    }
    commitBundleBase64 = bundleRes.bundleBase64;
  }

  const manifest: HandoffPatchBundleManifest = {
    version: 1,
    transport: 'patch_bundle',
    session_id: opts.sessionId,
    handoff_id: opts.handoffId,
    from_epoch: opts.fromEpoch,
    to_epoch: opts.toEpoch,
    base_commit: remoteBase,
    head_commit: headCommit,
    branch,
    commit_log: commitLog,
    ...(commitBundleBase64 ? { commit_bundle_base64: commitBundleBase64 } : {}),
    committed_diff: committedDiffText,
    staged_diff: stagedDiff,
    unstaged_diff: unstagedDiff,
    untracked_files: includeUncommitted ? untrackedFiles : [],
    worktree_digest: worktreeDigest,
  };
  const manifestJson = JSON.stringify(manifest);
  if (!scanHandoffTextNoRewrite(manifestJson, sanOpts)) {
    return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in handoff patch_bundle manifest before quiesce' };
  }
  if (Buffer.byteLength(manifestJson, 'utf8') > RELAY_V2_HANDOFF_MAX_MANIFEST_BYTES) {
    if (opts.strategy === 'auto' && pushRemote && pinnedRemoteUrl) {
      return returnGitRefFallback();
    }
    return { ok: false, error_code: 'handoff_manifest_too_large', message: 'Handoff patch_bundle manifest exceeds 2 MiB cap' };
  }

  return {
    ok: true,
    resolved_transport: 'patch_bundle',
    remote_base: remoteBase,
    head_commit: headCommit,
    branch,
    push_remote: pushRemote,
    pinned_remote_url: pinnedRemoteUrl,
    remote_ref_name: null,
    worktree_digest: worktreeDigest,
    patch_manifest: manifest,
    patch_manifest_json: manifestJson,
    patch_manifest_sha256: sha256Text(manifestJson),
  };
}

export function preflightHandoffExport(opts: PreflightHandoffExportOpts): HandoffPreflightResult {
  const res = preflightHandoffExportCore(opts);
  if (res.ok === 'needs_async_git_ref') {
    return { ok: false, error_code: 'handoff_internal_error', message: 'Unexpected deferred git_ref scan in sync preflight' };
  }
  return res;
}

export async function preflightHandoffExportAsync(opts: PreflightHandoffExportOpts): Promise<HandoffPreflightResult> {
  const res = preflightHandoffExportCore(opts, { deferGitRefScan: true });
  if (res.ok !== 'needs_async_git_ref') return res;
  const gate = await scanDisclosedGitObjectsAsync({
    repoReal: res.repoReal,
    commitish: 'HEAD',
    pushRemote: res.pushRemote,
    pinnedRemoteUrl: res.pinnedRemoteUrl,
    allowLoopbackHttp: res.allowLoopbackHttp,
    allowSensitive: res.allowSensitive,
    sanOpts: res.sanOpts,
    baseEnv: opts.baseEnv,
  });
  if (!gate.ok) return gate;
  return {
    ok: true,
    resolved_transport: 'git_ref',
    remote_base: res.remoteBase,
    head_commit: res.headCommit,
    branch: res.branch,
    push_remote: res.pushRemote,
    pinned_remote_url: res.pinnedRemoteUrl,
    remote_ref_name: buildHandoffRemoteRefName(opts.sessionId, opts.toEpoch),
    worktree_digest: res.worktreeDigest,
  };
}

// ── Post-Quiesce Finalization & Non-Mutating GIT_INDEX_FILE Push ────────────

export interface FinalizeHandoffExportResultOk {
  ok: true;
  resolved_transport: RelayV2HandoffTransport;
  manifest_json: string;
  manifest_sha256: string;
  remote_ref_name: string | null;
  handoff_commit_oid: string | null;
}

export interface FinalizeHandoffExportParams {
  repoRoot: string;
  sessionId: string;
  handoffId: string;
  fromEpoch: number;
  toEpoch: number;
  preflight: HandoffExportPreflightOk;
  includeUncommitted?: boolean;
  allowSensitiveConfigFiles?: boolean;
  sanitizeOpts?: RelayV2SanitizeOpts;
  baseEnv?: Record<string, string | undefined>;
}

type PreparedGitRefFinalize =
  | { kind: 'done'; result: FinalizeHandoffExportResultOk | HandoffFailure }
  | {
      kind: 'push_git_ref';
      repoReal: string;
      postDigest: string;
      pushRemote: string;
      pinnedRemoteUrl: string;
      allowLoopbackHttp: boolean;
      remoteBase: string;
      headCommit: string;
      remoteRefName: string;
      indexTreeOid: string;
      worktreeTreeOid: string;
      handoffCommitOid: string;
      allowSensitive: boolean;
      sanOpts: RelayV2SanitizeOpts;
    };

function prepareFinalizeHandoffLocal(params: FinalizeHandoffExportParams): PreparedGitRefFinalize {
  const { preflight } = params;
  if (preflight.resolved_transport === 'transcript_only') {
    const m: HandoffTranscriptOnlyManifest = {
      version: 1,
      transport: 'transcript_only',
      session_id: params.sessionId,
      handoff_id: params.handoffId,
      from_epoch: params.fromEpoch,
      to_epoch: params.toEpoch,
    };
    const json = JSON.stringify(m);
    return {
      kind: 'done',
      result: {
        ok: true,
        resolved_transport: 'transcript_only',
        manifest_json: json,
        manifest_sha256: sha256Text(json),
        remote_ref_name: null,
        handoff_commit_oid: null,
      },
    };
  }

  const repoReal = realpathSync(resolve(params.repoRoot));
  const postDigest = computeWorktreeDigest(repoReal, params.baseEnv, { includeUncommitted: params.includeUncommitted !== false });
  if (!postDigest || postDigest !== preflight.worktree_digest) {
    return {
      kind: 'done',
      result: {
        ok: false,
        error_code: 'handoff_post_quiesce_drift',
        message: 'Source worktree changed between pre-quiesce scan and post-quiesce verification',
      },
    };
  }

  if (preflight.resolved_transport === 'patch_bundle') {
    if (!preflight.patch_manifest_json || !preflight.patch_manifest_sha256) {
      return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_missing', message: 'Missing preflight patch_bundle manifest' } };
    }
    return {
      kind: 'done',
      result: {
        ok: true,
        resolved_transport: 'patch_bundle',
        manifest_json: preflight.patch_manifest_json,
        manifest_sha256: preflight.patch_manifest_sha256,
        remote_ref_name: null,
        handoff_commit_oid: null,
      },
    };
  }

  // git_ref: Construct non-mutating git stash-style commit via temporary GIT_INDEX_FILE.
  if (!preflight.push_remote || !preflight.pinned_remote_url || !preflight.head_commit || !preflight.remote_base || !preflight.remote_ref_name) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_git_ref_incomplete', message: 'Incomplete git_ref preflight metadata' } };
  }
  const urlCheck = validatePinnedGitRemoteUrl(preflight.pinned_remote_url);
  if (!urlCheck.ok) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_push_remote_invalid', message: urlCheck.reason } };
  }

  const gitDirRes = runHardenedGit(repoReal, ['rev-parse', '--absolute-git-dir'], { baseEnv: params.baseEnv });
  if (!gitDirRes.ok) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_git_dir_failed', message: 'Failed to resolve .git directory' } };
  }
  const gitDir = gitDirRes.stdout.toString('utf8').trim();
  const realIndexPath = join(gitDir, 'index');
  const tmpDir = mkdtempSync(join(tmpdir(), 'gbrain-ho-idx-'));
  if (process.platform !== 'win32') chmodSync(tmpDir, 0o700);

  let indexTreeOid = '';
  let worktreeTreeOid = '';
  let handoffCommitOid = '';
  try {
    const stagedIdxPath = join(tmpDir, 'index_staged');
    const worktreeIdxPath = join(tmpDir, 'index_worktree');
    if (existsSync(realIndexPath)) {
      copyFileSync(realIndexPath, stagedIdxPath);
      copyFileSync(realIndexPath, worktreeIdxPath);
    }

    const includeUncommitted = params.includeUncommitted !== false;
    if (includeUncommitted) {
      const wtIndexRes = runHardenedGit(repoReal, ['write-tree'], { baseEnv: params.baseEnv, gitIndexFile: stagedIdxPath });
      if (!wtIndexRes.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_write_tree_failed', message: wtIndexRes.stderr.trim() || 'write-tree failed' } };
      indexTreeOid = wtIndexRes.stdout.toString('utf8').trim();

      const addRes = runHardenedGit(repoReal, ['add', '-A'], { baseEnv: params.baseEnv, gitIndexFile: worktreeIdxPath });
      if (!addRes.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_temp_index_add_failed', message: addRes.stderr.trim() || 'temp index add failed' } };
      const wtWorkRes = runHardenedGit(repoReal, ['write-tree'], { baseEnv: params.baseEnv, gitIndexFile: worktreeIdxPath });
      if (!wtWorkRes.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_write_tree_failed', message: wtWorkRes.stderr.trim() || 'worktree write-tree failed' } };
      worktreeTreeOid = wtWorkRes.stdout.toString('utf8').trim();
    } else {
      const headTree = runHardenedGit(repoReal, ['rev-parse', preflight.head_commit + '^{tree}'], { baseEnv: params.baseEnv });
      if (!headTree.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_write_tree_failed', message: 'Failed resolving HEAD tree' } };
      indexTreeOid = headTree.stdout.toString('utf8').trim();
      worktreeTreeOid = indexTreeOid;
    }

    const idxCommitRes = runHardenedGit(
      repoReal,
      ['commit-tree', indexTreeOid, '-p', preflight.head_commit, '-m', 'gbrain-handoff-index ' + params.handoffId],
      { baseEnv: params.baseEnv },
    );
    if (!idxCommitRes.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_commit_tree_failed', message: idxCommitRes.stderr.trim() || 'index commit-tree failed' } };
    const idxCommitOid = idxCommitRes.stdout.toString('utf8').trim();

    const hoCommitRes = runHardenedGit(
      repoReal,
      [
        'commit-tree',
        worktreeTreeOid,
        '-p', preflight.head_commit,
        '-p', idxCommitOid,
        '-m', 'gbrain-handoff v1 session=' + params.sessionId + ' epoch=' + params.toEpoch + ' handoff=' + params.handoffId,
      ],
      { baseEnv: params.baseEnv },
    );
    if (!hoCommitRes.ok) return { kind: 'done', result: { ok: false, error_code: 'handoff_commit_tree_failed', message: hoCommitRes.stderr.trim() || 'handoff commit-tree failed' } };
    handoffCommitOid = hoCommitRes.stdout.toString('utf8').trim();
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }

  const allowSensitive = params.allowSensitiveConfigFiles === true;
  const sanOpts: RelayV2SanitizeOpts = { ...(params.sanitizeOpts ?? {}), allowedWorkspaceRoots: [repoReal], detectOnly: true };
  for (const treeOid of [indexTreeOid, worktreeTreeOid]) {
    const tAudit = auditGitTreeBeforeCheckout(repoReal, treeOid, allowSensitive, params.baseEnv);
    if (!tAudit.ok) return { kind: 'done', result: tAudit };
  }

  return {
    kind: 'push_git_ref',
    repoReal,
    postDigest,
    pushRemote: preflight.push_remote,
    pinnedRemoteUrl: preflight.pinned_remote_url,
    allowLoopbackHttp: urlCheck.allowLoopbackHttp,
    remoteBase: preflight.remote_base,
    headCommit: preflight.head_commit,
    remoteRefName: preflight.remote_ref_name,
    indexTreeOid,
    worktreeTreeOid,
    handoffCommitOid,
    allowSensitive,
    sanOpts,
  };
}

function buildFinalizedGitRefResult(
  params: FinalizeHandoffExportParams,
  prep: Extract<PreparedGitRefFinalize, { kind: 'push_git_ref' }>,
): FinalizeHandoffExportResultOk {
  const manifest: HandoffGitRefManifest = {
    version: 1,
    transport: 'git_ref',
    session_id: params.sessionId,
    handoff_id: params.handoffId,
    from_epoch: params.fromEpoch,
    to_epoch: params.toEpoch,
    base_commit: prep.remoteBase,
    head_commit: prep.headCommit,
    branch: params.preflight.branch,
    push_remote: prep.pushRemote,
    remote_ref_name: prep.remoteRefName,
    handoff_commit_oid: prep.handoffCommitOid,
    index_tree_oid: prep.indexTreeOid,
    worktree_tree_oid: prep.worktreeTreeOid,
    worktree_digest: prep.postDigest,
  };
  const manifestJson = JSON.stringify(manifest);
  return {
    ok: true,
    resolved_transport: 'git_ref',
    manifest_json: manifestJson,
    manifest_sha256: sha256Text(manifestJson),
    remote_ref_name: prep.remoteRefName,
    handoff_commit_oid: prep.handoffCommitOid,
  };
}

export function finalizeHandoffExportAfterQuiesce(
  params: FinalizeHandoffExportParams,
): FinalizeHandoffExportResultOk | HandoffFailure {
  const prep = prepareFinalizeHandoffLocal(params);
  if (prep.kind === 'done') return prep.result;
  const finalDisclosure = scanDisclosedGitObjects({
    repoReal: prep.repoReal,
    commitish: prep.handoffCommitOid,
    pushRemote: prep.pushRemote,
    pinnedRemoteUrl: prep.pinnedRemoteUrl,
    allowLoopbackHttp: prep.allowLoopbackHttp,
    allowSensitive: prep.allowSensitive,
    sanOpts: prep.sanOpts,
    baseEnv: params.baseEnv,
  });
  if (!finalDisclosure.ok) return finalDisclosure;
  const pushRes = runIsolatedNetworkGit(
    prep.repoReal,
    ['push', '--receive-pack=git-receive-pack', '--no-follow-tags', prep.pinnedRemoteUrl, prep.handoffCommitOid + ':' + prep.remoteRefName],
    { baseEnv: params.baseEnv, allowLoopbackHttp: prep.allowLoopbackHttp, timeoutMs: 25_000 },
  );
  if (!pushRes.ok) {
    return { ok: false, error_code: 'handoff_git_push_failed', message: pushRes.stderr.trim() || 'git push failed' };
  }
  return buildFinalizedGitRefResult(params, prep);
}

export async function finalizeHandoffExportAfterQuiesceAsync(
  params: FinalizeHandoffExportParams,
): Promise<FinalizeHandoffExportResultOk | HandoffFailure> {
  const prep = prepareFinalizeHandoffLocal(params);
  if (prep.kind === 'done') return prep.result;
  const finalDisclosure = await scanDisclosedGitObjectsAsync({
    repoReal: prep.repoReal,
    commitish: prep.handoffCommitOid,
    pushRemote: prep.pushRemote,
    pinnedRemoteUrl: prep.pinnedRemoteUrl,
    allowLoopbackHttp: prep.allowLoopbackHttp,
    allowSensitive: prep.allowSensitive,
    sanOpts: prep.sanOpts,
    baseEnv: params.baseEnv,
  });
  if (!finalDisclosure.ok) return finalDisclosure;
  const pushRes = await runIsolatedNetworkGitAsync(
    prep.repoReal,
    ['push', '--receive-pack=git-receive-pack', '--no-follow-tags', prep.pinnedRemoteUrl, prep.handoffCommitOid + ':' + prep.remoteRefName],
    { baseEnv: params.baseEnv, allowLoopbackHttp: prep.allowLoopbackHttp, timeoutMs: 25_000 },
  );
  if (!pushRes.ok) {
    return { ok: false, error_code: 'handoff_git_push_failed', message: pushRes.stderr.trim() || 'git push failed' };
  }
  return buildFinalizedGitRefResult(params, prep);
}
