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
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { ensurePrivateDir, lstatOrNull } from './paths.ts';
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
  buildHandoffRemoteRefName,
  collectVerifiedRemoteOids,
  computeWorktreeDigest,
  isBinaryBuffer,
  isSafeRelativeRepoPath,
  isSecretGlobPath,
  isSensitiveConfigPath,
  parseGitStatusPorcelainZ,
  parseLsFilesStageZ,
  parseLsTreeZ,
  readWorktreeOwnerMarker,
  isValidHandoffRemoteRefName,
  resolveGitCommonObjectsDir,
  resolveHandoffWorktreeDir,
  resolveRemoteBase,
  runHardenedGit,
  runIsolatedNetworkGit,
  scanHandoffTextNoRewrite,
  sha256Text,
  validatePinnedGitRemoteUrl,
  validateRemoteName,
  writeWorktreeOwnerMarker,
  type HandoffExportPreflightOk,
  type HandoffFailure,
  type HandoffGitRefManifest,
  type HandoffManifest,
  type HandoffPatchBundleManifest,
  type HandoffPreflightResult,
  type HandoffTranscriptOnlyManifest,
} from './handoff-git.ts';

export * from './handoff-git.ts';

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
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in staged index: ' + se.path };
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
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in staged file: ' + se.path };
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
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in working tree: ' + cp };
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
      return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret detected in working-tree file: ' + e.path };
    }
    if (e.isUntracked) untrackedFiles.push({ path: e.path, content });
  }
  return { ok: true, untrackedFiles };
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
}): HandoffFailure | { ok: true } {
  const { repoReal, commitish, pushRemote, pinnedRemoteUrl, allowLoopbackHttp, allowSensitive, sanOpts, baseEnv } = params;
  const remoteRes = collectVerifiedRemoteOids(repoReal, pushRemote, pinnedRemoteUrl, allowLoopbackHttp, baseEnv);
  if (!remoteRes.ok) {
    return {
      ok: false,
      error_code: 'handoff_ls_remote_failed',
      message: 'Failed verifying destination remote OIDs before export: ' + remoteRes.stderr,
    };
  }
  // Never fall back to local tracking refs (--remotes=...): if the remote is empty, scan ALL reachable objects.
  const revStdin = [commitish, ...(remoteRes.oids.length > 0 ? ['--not', ...remoteRes.oids] : [])].join('\n') + '\n';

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
  for (const line of lines) {
    const sp = line.indexOf(' ');
    const oid = sp === -1 ? line.trim() : line.slice(0, sp).trim();
    const objPath = sp === -1 ? '' : line.slice(sp + 1);
    if (objPath) {
      if (isSecretGlobPath(objPath)) {
        return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file path found in newly disclosed commits' };
      }
      if (!allowSensitive && isSensitiveConfigPath(objPath)) {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file found in newly disclosed commits' };
      }
      if (!scanHandoffTextNoRewrite(objPath, sanOpts)) {
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Credential detected in newly disclosed git tree entry name' };
      }
    }
    if (GIT_OID_RE.test(oid) && !seenOids.has(oid)) {
      seenOids.add(oid);
      uniqueOids.push(oid);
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

  // Filter unique blob OIDs via a single cat-file --batch-check, then read them in bounded cat-file --batch chunks.
  const batchCheck = runHardenedGit(
    repoReal,
    ['cat-file', '--batch-check=%(objecttype) %(objectsize) %(objectname)'],
    { baseEnv, input: uniqueOids.join('\n') + '\n' },
  );
  if (!batchCheck.ok) {
    return { ok: false, error_code: 'handoff_blob_scan_failed', message: 'git cat-file --batch-check failed' };
  }
  const blobOids: Array<{ oid: string; size: number }> = [];
  for (const line of batchCheck.stdout.toString('utf8').split('\n')) {
    if (!line.trim()) continue;
    const [objType, sizeStr, oid] = line.trim().split(' ');
    if (objType !== 'blob' || !oid || !GIT_OID_RE.test(oid)) continue;
    const size = Number.parseInt(sizeStr ?? '0', 10);
    if (!Number.isFinite(size) || size > RELAY_V2_HANDOFF_MAX_BLOB_SCAN_BYTES) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Unscannable oversized blob in newly disclosed commits: ' + oid };
    }
    blobOids.push({ oid, size });
  }
  // Batch reads in <= 8 MiB groups to avoid huge maxBuffer allocations while eliminating per-blob subprocess storms.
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
      pos += byteLen + 1; // trailing LF after each object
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

export function preflightHandoffExport(opts: PreflightHandoffExportOpts): HandoffPreflightResult {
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

  // Select allowlisted push remote from pinned worker-v2.config.json map.
  const pinnedEntries = Object.entries(opts.pinnedPushRemotes ?? {}).filter(([name]) => validateRemoteName(name));
  let pushRemote: string | null = null;
  let pinnedRemoteUrl: string | null = null;
  let allowLoopbackHttp = false;
  if (pinnedEntries.length > 0) {
    const preferred = pinnedEntries.find(([n]) => n === 'origin') ?? pinnedEntries[0]!;
    const urlCheck = validatePinnedGitRemoteUrl(preferred[1]);
    if (!urlCheck.ok) {
      return { ok: false, error_code: 'handoff_push_remote_invalid', message: 'Pinned push remote URL failed validation: ' + urlCheck.reason };
    }
    pushRemote = preferred[0];
    pinnedRemoteUrl = preferred[1].trim();
    allowLoopbackHttp = urlCheck.allowLoopbackHttp;
  }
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
    });
  };

  // Capture worktree digest BEFORE quiesce so post-quiesce drift is caught deterministically.
  const worktreeDigest = computeWorktreeDigest(repoReal, opts.baseEnv, { includeUncommitted });
  if (!worktreeDigest) {
    return { ok: false, error_code: 'handoff_digest_failed', message: 'Failed to compute source worktree digest' };
  }

  if (opts.strategy === 'git_ref') {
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
  }

  // patch_bundle (or auto trying patch_bundle first): check committed secret paths & binary diffs.
  const committedNames = runHardenedGit(repoReal, ['diff', '--no-ext-diff', '--no-textconv', '--name-only', remoteBase, 'HEAD'], { baseEnv: opts.baseEnv });
  if (!committedNames.ok) {
    return { ok: false, error_code: 'handoff_diff_failed', message: committedNames.stderr.trim() || 'git diff name-only failed' };
  }
  for (const p of committedNames.stdout.toString('utf8').split('\n').filter(Boolean)) {
    if (isSecretGlobPath(p)) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file path in unpushed commits: ' + p };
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

// ── Post-Quiesce Finalization & Non-Mutating GIT_INDEX_FILE Push ────────────

export interface FinalizeHandoffExportResultOk {
  ok: true;
  resolved_transport: RelayV2HandoffTransport;
  manifest_json: string;
  manifest_sha256: string;
  remote_ref_name: string | null;
  handoff_commit_oid: string | null;
}

export function finalizeHandoffExportAfterQuiesce(params: {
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
}): FinalizeHandoffExportResultOk | HandoffFailure {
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
      ok: true,
      resolved_transport: 'transcript_only',
      manifest_json: json,
      manifest_sha256: sha256Text(json),
      remote_ref_name: null,
      handoff_commit_oid: null,
    };
  }

  const repoReal = realpathSync(resolve(params.repoRoot));
  const postDigest = computeWorktreeDigest(repoReal, params.baseEnv, { includeUncommitted: params.includeUncommitted !== false });
  if (!postDigest || postDigest !== preflight.worktree_digest) {
    return {
      ok: false,
      error_code: 'handoff_post_quiesce_drift',
      message: 'Source worktree changed between pre-quiesce scan and post-quiesce verification',
    };
  }

  if (preflight.resolved_transport === 'patch_bundle') {
    if (!preflight.patch_manifest_json || !preflight.patch_manifest_sha256) {
      return { ok: false, error_code: 'handoff_manifest_missing', message: 'Missing preflight patch_bundle manifest' };
    }
    return {
      ok: true,
      resolved_transport: 'patch_bundle',
      manifest_json: preflight.patch_manifest_json,
      manifest_sha256: preflight.patch_manifest_sha256,
      remote_ref_name: null,
      handoff_commit_oid: null,
    };
  }

  // git_ref: Construct non-mutating git stash-style commit via temporary GIT_INDEX_FILE.
  if (!preflight.push_remote || !preflight.pinned_remote_url || !preflight.head_commit || !preflight.remote_base || !preflight.remote_ref_name) {
    return { ok: false, error_code: 'handoff_git_ref_incomplete', message: 'Incomplete git_ref preflight metadata' };
  }
  const urlCheck = validatePinnedGitRemoteUrl(preflight.pinned_remote_url);
  if (!urlCheck.ok) {
    return { ok: false, error_code: 'handoff_push_remote_invalid', message: urlCheck.reason };
  }

  const gitDirRes = runHardenedGit(repoReal, ['rev-parse', '--absolute-git-dir'], { baseEnv: params.baseEnv });
  if (!gitDirRes.ok) {
    return { ok: false, error_code: 'handoff_git_dir_failed', message: 'Failed to resolve .git directory' };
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
      if (!wtIndexRes.ok) return { ok: false, error_code: 'handoff_write_tree_failed', message: wtIndexRes.stderr.trim() || 'write-tree failed' };
      indexTreeOid = wtIndexRes.stdout.toString('utf8').trim();

      const addRes = runHardenedGit(repoReal, ['add', '-A'], { baseEnv: params.baseEnv, gitIndexFile: worktreeIdxPath });
      if (!addRes.ok) return { ok: false, error_code: 'handoff_temp_index_add_failed', message: addRes.stderr.trim() || 'temp index add failed' };
      const wtWorkRes = runHardenedGit(repoReal, ['write-tree'], { baseEnv: params.baseEnv, gitIndexFile: worktreeIdxPath });
      if (!wtWorkRes.ok) return { ok: false, error_code: 'handoff_write_tree_failed', message: wtWorkRes.stderr.trim() || 'worktree write-tree failed' };
      worktreeTreeOid = wtWorkRes.stdout.toString('utf8').trim();
    } else {
      const headTree = runHardenedGit(repoReal, ['rev-parse', preflight.head_commit + '^{tree}'], { baseEnv: params.baseEnv });
      if (!headTree.ok) return { ok: false, error_code: 'handoff_write_tree_failed', message: 'Failed resolving HEAD tree' };
      indexTreeOid = headTree.stdout.toString('utf8').trim();
      worktreeTreeOid = indexTreeOid;
    }

    const idxCommitRes = runHardenedGit(
      repoReal,
      ['commit-tree', indexTreeOid, '-p', preflight.head_commit, '-m', 'gbrain-handoff-index ' + params.handoffId],
      { baseEnv: params.baseEnv },
    );
    if (!idxCommitRes.ok) return { ok: false, error_code: 'handoff_commit_tree_failed', message: idxCommitRes.stderr.trim() || 'index commit-tree failed' };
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
    if (!hoCommitRes.ok) return { ok: false, error_code: 'handoff_commit_tree_failed', message: hoCommitRes.stderr.trim() || 'handoff commit-tree failed' };
    handoffCommitOid = hoCommitRes.stdout.toString('utf8').trim();
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  }

  // Audit & scan the EXACT immutable snapshot commit and trees BEFORE pushing any bytes to the remote!
  const allowSensitive = params.allowSensitiveConfigFiles === true;
  const sanOpts: RelayV2SanitizeOpts = { ...(params.sanitizeOpts ?? {}), allowedWorkspaceRoots: [repoReal], detectOnly: true };
  for (const treeOid of [indexTreeOid, worktreeTreeOid]) {
    const tAudit = auditGitTreeBeforeCheckout(repoReal, treeOid, allowSensitive, params.baseEnv);
    if (!tAudit.ok) return tAudit;
  }
  const finalDisclosure = scanDisclosedGitObjects({
    repoReal,
    commitish: handoffCommitOid,
    pushRemote: preflight.push_remote,
    pinnedRemoteUrl: preflight.pinned_remote_url,
    allowLoopbackHttp: urlCheck.allowLoopbackHttp,
    allowSensitive,
    sanOpts,
    baseEnv: params.baseEnv,
  });
  if (!finalDisclosure.ok) return finalDisclosure;

  // Push from an isolated empty bare repo (alternates -> src objects) with ZERO source .git/config so repo-local url.*.insteadOf/pushInsteadOf cannot redirect the push!
  const pushRes = runIsolatedNetworkGit(
    repoReal,
    [
      'push',
      '--receive-pack=git-receive-pack',
      '--no-follow-tags',
      preflight.pinned_remote_url,
      handoffCommitOid + ':' + preflight.remote_ref_name,
    ],
    { baseEnv: params.baseEnv, allowLoopbackHttp: urlCheck.allowLoopbackHttp, timeoutMs: 25_000 },
  );
  if (!pushRes.ok) {
    return { ok: false, error_code: 'handoff_git_push_failed', message: pushRes.stderr.trim() || 'git push failed' };
  }

  const manifest: HandoffGitRefManifest = {
    version: 1,
    transport: 'git_ref',
    session_id: params.sessionId,
    handoff_id: params.handoffId,
    from_epoch: params.fromEpoch,
    to_epoch: params.toEpoch,
    base_commit: preflight.remote_base,
    head_commit: preflight.head_commit,
    branch: preflight.branch,
    push_remote: preflight.push_remote,
    remote_ref_name: preflight.remote_ref_name,
    handoff_commit_oid: handoffCommitOid,
    index_tree_oid: indexTreeOid,
    worktree_tree_oid: worktreeTreeOid,
    worktree_digest: postDigest,
  };
  const manifestJson = JSON.stringify(manifest);
  return {
    ok: true,
    resolved_transport: 'git_ref',
    manifest_json: manifestJson,
    manifest_sha256: sha256Text(manifestJson),
    remote_ref_name: preflight.remote_ref_name,
    handoff_commit_oid: handoffCommitOid,
  };
}

// ── Hardened Destination Staging & Pre-/Post-Materialization Audits ─────────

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
  // Strip optional trailing tab-delimited timestamp BEFORE unquoting so quoted paths containing escaped \t keep their full path!
  const beforeTab = rawPath.replace(/\t.*$/, '').trim();
  const unq = unescapeGitQuotedPath(beforeTab);
  if (unq === '/dev/null') return '';
  if (unq.startsWith('a/') || unq.startsWith('b/')) return unq.slice(2);
  return unq;
}

function parseDiffGitHeaderPaths(rest: string): string[] {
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
  // Unquoted git diff header: split safely on ' b/' even when filenames contain spaces!
  if (rest.startsWith('a/')) {
    const sepB = rest.lastIndexOf(' b/');
    if (sepB > 2) {
      return [rest.slice(2, sepB), rest.slice(sepB + 3)].filter(Boolean);
    }
  }
  return [];
}

function extractPatchPaths(diffText: string): { ok: true; paths: string[] } | HandoffFailure {
  const paths = new Set<string>();
  const lines = diffText.split('\n');
  let oldRem = 0;
  let newRem = 0;
  for (const line of lines) {
    if (oldRem > 0 || newRem > 0) {
      // Inside a unified diff hunk: NEVER parse content lines (e.g. deleted '-- comment' or added '++ x') as file headers!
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
      // Fallback: if a malformed patch exits the hunk early with diff --git, fall through to header parsing.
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
      for (const p of parseDiffGitHeaderPaths(line.slice('diff --git '.length).trim())) {
        paths.add(p);
      }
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

function auditGitTreeBeforeCheckout(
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
      return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe path in git tree: ' + entry.path };
    }
    if (entry.mode === '120000') {
      return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Symlink entry blocked in git tree: ' + entry.path };
    }
    if (entry.mode === '160000') {
      return { ok: false, error_code: 'handoff_submodule_not_supported', message: 'Submodule entry blocked in git tree: ' + entry.path };
    }
    if (isSecretGlobPath(entry.path)) {
      return { ok: false, error_code: 'secret_file_in_unpushed_commits', message: 'Secret file blocked in git tree: ' + entry.path };
    }
    if (!allowSensitive && isSensitiveConfigPath(entry.path)) {
      return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in destination tree: ' + entry.path };
    }
  }
  return { ok: true };
}

/** Walk ENTIRE materialized destination directory (BOTH same_uid_advisory AND os_isolated!). */
export function auditStagedWorktreeFullTree(
  worktreeDir: string,
  opts: { allowSensitiveConfigFiles?: boolean } = {},
): { ok: true; fileCount: number } | HandoffFailure {
  const allowSensitive = opts.allowSensitiveConfigFiles === true;
  const rootAbs = resolve(worktreeDir);
  const rootSt = lstatOrNull(rootAbs);
  if (!rootSt || !rootSt.isDirectory() || rootSt.isSymbolicLink()) {
    return { ok: false, error_code: 'handoff_worktree_missing', message: 'Staged worktree directory missing or invalid' };
  }

  // Verify isolated .git/hooks contains zero hook scripts.
  const hooksDir = join(rootAbs, '.git', 'hooks');
  const hooksSt = lstatOrNull(hooksDir);
  if (hooksSt && hooksSt.isDirectory()) {
    for (const hName of readdirSync(hooksDir)) {
      if (!hName.endsWith('.sample')) {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Non-sample hook found in staged .git/hooks: ' + hName };
      }
    }
  }

  let fileCount = 0;
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootAbs, rel: '' }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const name of readdirSync(cur.abs)) {
      if (cur.rel === '' && name === '.git') continue;
      const childRel = cur.rel ? posix.join(cur.rel, name) : name;
      const childAbs = join(cur.abs, name);
      const st = lstatSync(childAbs);
      if (st.isSymbolicLink()) {
        return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Symlink blocked in staged worktree: ' + childRel };
      }
      const normName = name.replace(UNICODE_FORMAT_RE, '').toLowerCase();
      if (normName === '.git') {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Nested .git entry blocked in staged worktree: ' + childRel };
      }
      if (isSecretGlobPath(childRel)) {
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in destination tree: ' + childRel };
      }
      if (!allowSensitive && isSensitiveConfigPath(childRel)) {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in destination tree: ' + childRel };
      }
      if (st.isDirectory()) {
        stack.push({ abs: childAbs, rel: childRel });
      } else if (st.isFile()) {
        fileCount++;
      } else {
        return { ok: false, error_code: 'handoff_unsupported_file_type', message: 'Non-regular file blocked in staged worktree: ' + childRel };
      }
    }
  }
  return { ok: true, fileCount };
}

function writeSafeUntrackedFile(worktreeDir: string, relPath: string, content: string): { ok: true } | HandoffFailure {
  if (!isSafeRelativeRepoPath(relPath)) {
    return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe untracked file path: ' + relPath };
  }
  const rootAbs = resolve(worktreeDir);
  const parts = relPath.split('/');
  let cur = rootAbs;
  for (let i = 0; i < parts.length - 1; i++) {
    cur = join(cur, parts[i]!);
    const st = lstatOrNull(cur);
    if (st) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Symlink or non-directory parent for untracked file: ' + relPath };
      }
    } else {
      mkdirSync(cur, { mode: 0o700 });
    }
  }
  const dest = join(cur, parts[parts.length - 1]!);
  const existing = lstatOrNull(dest);
  if (existing && existing.isSymbolicLink()) {
    return { ok: false, error_code: 'handoff_symlink_not_supported', message: 'Refusing to write through symlink: ' + relPath };
  }
  writeFileSync(dest, content, 'utf8');
  return { ok: true };
}

export interface StageHandoffWorkspaceOpts {
  sessionId: string;
  handoffId: string;
  toEpoch: number;
  manifestJson: string;
  expectedManifestSha256?: string | null;
  /** Dst operator-registered local repo root (may be omitted for transcript_only). */
  dstRepoRoot?: string | null;
  /** Dst operator-pinned remote URLs (never read from source manifest!). */
  dstPinnedPushRemotes?: Readonly<Record<string, string>>;
  /** Strictly from Core handoff_stage payload, NEVER from manifest. */
  allowSensitiveConfigFiles?: boolean;
  /** True when the caller verified no live child for this session is running on this worker, permitting re-handoff back to a target that activated an earlier epoch. */
  allowSupersedePriorEpoch?: boolean;
  env?: Record<string, string | undefined>;
}

export type StageHandoffWorkspaceResult =
  | {
      ok: true;
      worktreeDir: string;
      manifest: HandoffManifest;
      fileCount: number;
    }
  | HandoffFailure;

/**
 * PREPARE-ONLY destination staging (Fence C): validates manifest digest, checks
 * policy BEFORE checkout/apply, materializes isolated standalone .git repo into
 * <GBRAIN_HOME>/relay-worktrees/<session_id>/, and runs full-tree audit.
 * Never starts any harness.
 */
export function stageHandoffWorkspace(opts: StageHandoffWorkspaceOpts): StageHandoffWorkspaceResult {
  const actualSha = sha256Text(opts.manifestJson);
  if (opts.expectedManifestSha256 && actualSha !== opts.expectedManifestSha256.toLowerCase()) {
    return { ok: false, error_code: 'handoff_manifest_sha256_mismatch', message: 'Fetched handoff manifest SHA-256 mismatch' };
  }

  let manifest: HandoffManifest;
  try {
    manifest = JSON.parse(opts.manifestJson) as HandoffManifest;
  } catch {
    return { ok: false, error_code: 'handoff_manifest_invalid_json', message: 'Malformed handoff manifest JSON' };
  }
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.session_id !== opts.sessionId ||
    manifest.handoff_id !== opts.handoffId ||
    manifest.to_epoch !== opts.toEpoch
  ) {
    return { ok: false, error_code: 'handoff_manifest_binding_mismatch', message: 'Handoff manifest session/handoff/epoch binding mismatch' };
  }

  const { worktreeRoot, worktreeDir, ownerMarkerPath } = resolveHandoffWorktreeDir(opts.sessionId, opts.env);
  const existingMarker = readWorktreeOwnerMarker(opts.sessionId, opts.env);
  if (existingMarker && existingMarker.state === 'activated' && existingMarker.handoff_id !== opts.handoffId) {
    const canSupersede = opts.allowSupersedePriorEpoch === true && existingMarker.to_epoch < opts.toEpoch;
    if (!canSupersede) {
      return { ok: false, error_code: 'handoff_worktree_active_conflict', message: 'Destination worktree is owned by an active activated handoff' };
    }
  }

  ensurePrivateDir(worktreeRoot, 'relay worktrees root');
  const allowSensitive = opts.allowSensitiveConfigFiles === true;

  if (manifest.transport === 'transcript_only') {
    const targetDir = opts.dstRepoRoot ? realpathSync(resolve(opts.dstRepoRoot)) : worktreeDir;
    if (!opts.dstRepoRoot) {
      mkdirSync(worktreeDir, { recursive: true, mode: 0o700 });
    }
    writeWorktreeOwnerMarker({
      handoff_id: opts.handoffId,
      session_id: opts.sessionId,
      to_epoch: opts.toEpoch,
      state: 'staging',
      worktree_dir: targetDir,
      remote_ref_name: null,
      handoff_commit_oid: null,
      push_remote: null,
      native_session_id: null,
      activation_receipt_id: null,
      updated_at: new Date().toISOString(),
    }, opts.env);
    return { ok: true, worktreeDir: targetDir, manifest, fileCount: 0 };
  }

  if (!opts.dstRepoRoot) {
    return { ok: false, error_code: 'unknown_workspace_handle', message: 'Destination target lacks registered workspace repo for handoff' };
  }
  const dstRepoReal = realpathSync(resolve(opts.dstRepoRoot));
  const dstObjectsDir = resolveGitCommonObjectsDir(dstRepoReal, opts.env);
  if (!dstObjectsDir) {
    return { ok: false, error_code: 'handoff_dst_not_a_git_repo', message: 'Destination repo root is not a git repository' };
  }

  // Pre-materialization validation for patch_bundle BEFORE touching disk.
  if (manifest.transport === 'patch_bundle') {
    if (!GIT_OID_RE.test(manifest.base_commit) || !GIT_OID_RE.test(manifest.head_commit)) {
      return { ok: false, error_code: 'handoff_manifest_invalid_oid', message: 'Invalid commit OID in patch_bundle manifest' };
    }
    for (const diffText of [manifest.committed_diff, manifest.staged_diff, manifest.unstaged_diff]) {
      if (!diffText) continue;
      const extracted = extractPatchPaths(diffText);
      if (!extracted.ok) return extracted;
      for (const p of extracted.paths) {
        if (!isSafeRelativeRepoPath(p)) return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe patch target path: ' + p };
        if (isSecretGlobPath(p)) return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in patch: ' + p };
        if (!allowSensitive && isSensitiveConfigPath(p)) {
          return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in patch: ' + p };
        }
      }
    }
    for (const uf of manifest.untracked_files) {
      if (!isSafeRelativeRepoPath(uf.path)) return { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe untracked path: ' + uf.path };
      if (!allowSensitive && isSensitiveConfigPath(uf.path)) {
        return { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in untracked files: ' + uf.path };
      }
    }
  }

  // Clean any prior unactivated staging dir and initialize an isolated standalone .git repo.
  const cleanupOnFail = () => {
    try { rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
    const curM = readWorktreeOwnerMarker(opts.sessionId, opts.env);
    if (curM && curM.handoff_id === opts.handoffId) {
      try { unlinkSync(ownerMarkerPath); } catch { /* silent-read-ok */ }
    }
  };

  try { rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  mkdirSync(worktreeDir, { recursive: true, mode: 0o700 });
  writeWorktreeOwnerMarker({
    handoff_id: opts.handoffId,
    session_id: opts.sessionId,
    to_epoch: opts.toEpoch,
    state: 'staging',
    worktree_dir: worktreeDir,
    remote_ref_name: manifest.transport === 'git_ref' ? manifest.remote_ref_name : null,
    handoff_commit_oid: manifest.transport === 'git_ref' ? manifest.handoff_commit_oid : null,
    push_remote: manifest.transport === 'git_ref' ? manifest.push_remote : null,
    native_session_id: null,
    activation_receipt_id: null,
    updated_at: new Date().toISOString(),
  }, opts.env);

  const initRes = runHardenedGit(worktreeDir, ['init', '--quiet'], { baseEnv: opts.env });
  if (!initRes.ok) {
    cleanupOnFail();
    return { ok: false, error_code: 'handoff_stage_init_failed', message: initRes.stderr.trim() || 'git init failed' };
  }
  // Strip default sample hooks & link read-only object alternates to Dst registered repo objects.
  try { rmSync(join(worktreeDir, '.git', 'hooks'), { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  mkdirSync(join(worktreeDir, '.git', 'objects', 'info'), { recursive: true, mode: 0o700 });
  writeFileSync(join(worktreeDir, '.git', 'objects', 'info', 'alternates'), dstObjectsDir + '\n', 'utf8');

  if (manifest.transport === 'patch_bundle') {
    // Verify base_commit exists on Dst (attempt fetch from Dst pinned remote if missing).
    let hasBase = runHardenedGit(worktreeDir, ['cat-file', '-e', manifest.base_commit + '^{commit}'], { baseEnv: opts.env }).ok;
    if (!hasBase && opts.dstPinnedPushRemotes) {
      const firstRemote = Object.values(opts.dstPinnedPushRemotes)[0];
      if (firstRemote) {
        const urlCheck = validatePinnedGitRemoteUrl(firstRemote);
        if (urlCheck.ok) {
          runHardenedGit(worktreeDir, ['fetch', '--upload-pack=git-upload-pack', '--no-tags', firstRemote, manifest.base_commit], { baseEnv: opts.env, allowLoopbackHttp: urlCheck.allowLoopbackHttp });
          hasBase = runHardenedGit(worktreeDir, ['cat-file', '-e', manifest.base_commit + '^{commit}'], { baseEnv: opts.env }).ok;
        }
      }
    }
    if (!hasBase) {
      cleanupOnFail();
      return { ok: false, error_code: 'relay_target_missing_base_commit', message: 'Destination target is missing base commit ' + manifest.base_commit };
    }

    // Pre-checkout tree audit on base_commit (catches symlinks/submodules/sensitive configs BEFORE checkout!).
    const baseAudit = auditGitTreeBeforeCheckout(worktreeDir, manifest.base_commit, allowSensitive, opts.env);
    if (!baseAudit.ok) {
      cleanupOnFail();
      return baseAudit;
    }

    const updHead = runHardenedGit(worktreeDir, ['update-ref', '--no-deref', 'HEAD', manifest.base_commit], { baseEnv: opts.env });
    const rtBase = runHardenedGit(worktreeDir, ['read-tree', manifest.base_commit], { baseEnv: opts.env });
    const coBase = runHardenedGit(worktreeDir, ['checkout-index', '-a', '-f'], { baseEnv: opts.env });
    if (!updHead.ok || !rtBase.ok || !coBase.ok) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_stage_checkout_failed', message: coBase.stderr.trim() || 'Base checkout failed' };
    }

    if (manifest.committed_diff.trim().length > 0) {
      const appC = runHardenedGit(worktreeDir, ['apply', '--index', '--whitespace=nowarn'], { baseEnv: opts.env, input: manifest.committed_diff });
      if (!appC.ok) {
        cleanupOnFail();
        return { ok: false, error_code: 'handoff_patch_apply_failed', message: 'committed_diff apply failed: ' + appC.stderr.trim() };
      }
    }
    if (manifest.staged_diff.trim().length > 0) {
      const appS = runHardenedGit(worktreeDir, ['apply', '--index', '--whitespace=nowarn'], { baseEnv: opts.env, input: manifest.staged_diff });
      if (!appS.ok) {
        cleanupOnFail();
        return { ok: false, error_code: 'handoff_patch_apply_failed', message: 'staged_diff apply failed: ' + appS.stderr.trim() };
      }
    }
    if (manifest.unstaged_diff.trim().length > 0) {
      const appU = runHardenedGit(worktreeDir, ['apply', '--whitespace=nowarn'], { baseEnv: opts.env, input: manifest.unstaged_diff });
      if (!appU.ok) {
        cleanupOnFail();
        return { ok: false, error_code: 'handoff_patch_apply_failed', message: 'unstaged_diff apply failed: ' + appU.stderr.trim() };
      }
    }
    for (const uf of manifest.untracked_files) {
      const wr = writeSafeUntrackedFile(worktreeDir, uf.path, uf.content);
      if (!wr.ok) {
        cleanupOnFail();
        return wr;
      }
    }
  } else {
    // git_ref staging: strictly bind remote_ref_name to canonical refs/gbrain-handoff/<session_id>/<to_epoch> and fetch from Dst's OWN pinned remote URL.
    const expectedRefName = buildHandoffRemoteRefName(opts.sessionId, opts.toEpoch);
    if (
      manifest.remote_ref_name !== expectedRefName ||
      !isValidHandoffRemoteRefName(manifest.remote_ref_name) ||
      !validateRemoteName(manifest.push_remote) ||
      !GIT_OID_RE.test(manifest.handoff_commit_oid) ||
      !GIT_OID_RE.test(manifest.head_commit) ||
      !GIT_OID_RE.test(manifest.index_tree_oid) ||
      !GIT_OID_RE.test(manifest.worktree_tree_oid)
    ) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_manifest_invalid_oid', message: 'Invalid git_ref manifest OIDs, remote name, or remote_ref_name binding' };
    }
    const dstPinnedUrl = opts.dstPinnedPushRemotes?.[manifest.push_remote] ?? Object.values(opts.dstPinnedPushRemotes ?? {})[0];
    if (!dstPinnedUrl) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_dst_remote_not_configured', message: 'Destination target has no pinned remote configured for ' + manifest.push_remote };
    }
    const urlCheck = validatePinnedGitRemoteUrl(dstPinnedUrl);
    if (!urlCheck.ok) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_dst_remote_invalid', message: urlCheck.reason };
    }
    const localStageRef = 'refs/gbrain-handoff-stage/' + opts.handoffId;
    const fetchRes = runHardenedGit(
      worktreeDir,
      ['fetch', '--upload-pack=git-upload-pack', '--no-tags', dstPinnedUrl, '+' + manifest.remote_ref_name + ':' + localStageRef],
      { baseEnv: opts.env, allowLoopbackHttp: urlCheck.allowLoopbackHttp, timeoutMs: 25_000 },
    );
    if (!fetchRes.ok) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_git_fetch_failed', message: fetchRes.stderr.trim() || 'git fetch handoff ref failed' };
    }
    const fetchedOid = runHardenedGit(worktreeDir, ['rev-parse', '--verify', localStageRef], { baseEnv: opts.env }).stdout.toString('utf8').trim();
    const p1Oid = runHardenedGit(worktreeDir, ['rev-parse', '--verify', localStageRef + '^1'], { baseEnv: opts.env }).stdout.toString('utf8').trim();
    const idxTreeActual = runHardenedGit(worktreeDir, ['rev-parse', '--verify', localStageRef + '^2^{tree}'], { baseEnv: opts.env }).stdout.toString('utf8').trim();
    const wtTreeActual = runHardenedGit(worktreeDir, ['rev-parse', '--verify', localStageRef + '^{tree}'], { baseEnv: opts.env }).stdout.toString('utf8').trim();
    if (
      fetchedOid !== manifest.handoff_commit_oid ||
      p1Oid !== manifest.head_commit ||
      idxTreeActual !== manifest.index_tree_oid ||
      wtTreeActual !== manifest.worktree_tree_oid
    ) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_git_oid_mismatch', message: 'Fetched git_ref commit/tree OIDs do not match signed manifest' };
    }

    // Pre-materialization audit on ALL 3 trees BEFORE writing a single file to disk!
    for (const treeOid of [manifest.head_commit, manifest.index_tree_oid, manifest.worktree_tree_oid]) {
      const audit = auditGitTreeBeforeCheckout(worktreeDir, treeOid, allowSensitive, opts.env);
      if (!audit.ok) {
        cleanupOnFail();
        return audit;
      }
    }

    // Materialize worktree_tree into EMPTY worktreeDir via temp index (zero deleted-file resurrection!).
    const tmpIdxDir = mkdtempSync(join(tmpdir(), 'gbrain-ho-co-'));
    if (process.platform !== 'win32') chmodSync(tmpIdxDir, 0o700);
    try {
      const tmpIdx = join(tmpIdxDir, 'index');
      const rtWt = runHardenedGit(worktreeDir, ['read-tree', manifest.worktree_tree_oid], { baseEnv: opts.env, gitIndexFile: tmpIdx });
      const coWt = runHardenedGit(worktreeDir, ['checkout-index', '-a', '-f'], { baseEnv: opts.env, gitIndexFile: tmpIdx });
      if (!rtWt.ok || !coWt.ok) {
        cleanupOnFail();
        return { ok: false, error_code: 'handoff_stage_checkout_failed', message: coWt.stderr.trim() || 'worktree checkout-index failed' };
      }
    } finally {
      try { rmSync(tmpIdxDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
    }

    // Point HEAD to real head_commit (on original branch when valid) and load real staged index_tree.
    if (manifest.branch && SAFE_BRANCH_RE.test(manifest.branch)) {
      runHardenedGit(worktreeDir, ['update-ref', 'refs/heads/' + manifest.branch, manifest.head_commit], { baseEnv: opts.env });
      runHardenedGit(worktreeDir, ['symbolic-ref', 'HEAD', 'refs/heads/' + manifest.branch], { baseEnv: opts.env });
    } else {
      runHardenedGit(worktreeDir, ['update-ref', '--no-deref', 'HEAD', manifest.head_commit], { baseEnv: opts.env });
    }
    const rtIdx = runHardenedGit(worktreeDir, ['read-tree', manifest.index_tree_oid], { baseEnv: opts.env });
    if (!rtIdx.ok) {
      cleanupOnFail();
      return { ok: false, error_code: 'handoff_stage_index_failed', message: rtIdx.stderr.trim() || 'read-tree index failed' };
    }
    // Clean up local stage ref inside isolated worktree.
    runHardenedGit(worktreeDir, ['update-ref', '-d', localStageRef], { baseEnv: opts.env });
  }

  // Mandatory full-tree post-materialization audit on EVERY destination target.
  const fullAudit = auditStagedWorktreeFullTree(worktreeDir, { allowSensitiveConfigFiles: allowSensitive });
  if (!fullAudit.ok) {
    cleanupOnFail();
    return fullAudit;
  }

  return { ok: true, worktreeDir, manifest, fileCount: fullAudit.fileCount };
}

