/**
 * Hardened destination staging & pre-/post-materialization audits for
 * GBrain Agent Relay v2 handoff (Fence C).
 *
 * Strictly engine-free; zero src/relay/ imports.
 */
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, posix, resolve } from 'node:path';
import { ensurePrivateDir, lstatOrNull } from './paths.ts';
import {
  GIT_OID_RE,
  SAFE_BRANCH_RE,
  UNICODE_FORMAT_RE,
  auditGitTreeBeforeCheckout,
  buildHandoffRemoteRefName,
  extractPatchPaths,
  isSafeRelativeRepoPath,
  isSecretGlobPath,
  isSensitiveConfigPath,
  isValidHandoffRemoteRefName,
  readWorktreeOwnerMarker,
  recordStagedWorktreeTrackingRefs,
  resolveGitCommonObjectsDir,
  resolveHandoffWorktreeDir,
  restoreCommitBundleIntoWorktree,
  runHardenedGit,
  runHardenedGitAsync,
  setAsideEarlierWorktree,
  sha256Text,
  validatePinnedGitRemoteUrl,
  validateRemoteName,
  writeWorktreeOwnerMarker,
  type HandoffFailure,
  type HandoffGitRefManifest,
  type HandoffManifest,
  type HandoffPatchBundleManifest,
} from './handoff-git.ts';

// ── Hardened Destination Staging & Pre-/Post-Materialization Audits ─────────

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
        return { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in destination tree' };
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
      /** Where the worktree of an earlier visit went, when there was one. */
      keptWorktreeDir?: string | null;
    }
  | HandoffFailure;

/**
 * PREPARE-ONLY destination staging (Fence C): validates manifest digest, checks
 * policy BEFORE checkout/apply, materializes isolated standalone .git repo into
 * <GBRAIN_HOME>/relay-worktrees/<session_id>/, and runs full-tree audit.
 * Never starts any harness.
 */
type PreparedStageWorktree =
  | { kind: 'done'; result: StageHandoffWorkspaceResult }
  | {
      kind: 'patch_bundle';
      manifest: HandoffPatchBundleManifest;
      worktreeDir: string;
      allowSensitive: boolean;
      cleanupOnFail: () => void;
      keptWorktreeDir: string | null;
      fetchMissingBase?: { url: string; allowLoopbackHttp: boolean };
    }
  | {
      kind: 'git_ref';
      manifest: HandoffGitRefManifest;
      worktreeDir: string;
      allowSensitive: boolean;
      cleanupOnFail: () => void;
      keptWorktreeDir: string | null;
      dstPinnedUrl: string;
      allowLoopbackHttp: boolean;
      localStageRef: string;
    };

function prepareStageWorktreeLocal(opts: StageHandoffWorkspaceOpts): PreparedStageWorktree {
  const actualSha = sha256Text(opts.manifestJson);
  if (opts.expectedManifestSha256 && actualSha !== opts.expectedManifestSha256.toLowerCase()) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_sha256_mismatch', message: 'Fetched handoff manifest SHA-256 mismatch' } };
  }

  let manifest: HandoffManifest;
  try {
    manifest = JSON.parse(opts.manifestJson) as HandoffManifest;
  } catch {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_invalid_json', message: 'Malformed handoff manifest JSON' } };
  }
  if (
    !manifest ||
    manifest.version !== 1 ||
    manifest.session_id !== opts.sessionId ||
    manifest.handoff_id !== opts.handoffId ||
    manifest.to_epoch !== opts.toEpoch
  ) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_binding_mismatch', message: 'Handoff manifest session/handoff/epoch binding mismatch' } };
  }

  const { worktreeRoot, worktreeDir, ownerMarkerPath } = resolveHandoffWorktreeDir(opts.sessionId, opts.env);
  const existingMarker = readWorktreeOwnerMarker(opts.sessionId, opts.env);
  if (existingMarker && existingMarker.state === 'activated') {
    const canSupersede = opts.allowSupersedePriorEpoch === true && existingMarker.to_epoch < opts.toEpoch;
    if (!canSupersede) {
      return { kind: 'done', result: { ok: false, error_code: 'handoff_worktree_active_conflict', message: 'Destination worktree is owned by an active activated handoff' } };
    }
  }

  ensurePrivateDir(worktreeRoot, 'relay worktrees root');
  const allowSensitive = opts.allowSensitiveConfigFiles === true;
  const ownHalfMade =
    existingMarker?.state === 'staging' && existingMarker.handoff_id === opts.handoffId && existingMarker.worktree_dir === worktreeDir;
  const makeWay = (): { ok: true; keptDir: string | null } | { ok: false; result: PreparedStageWorktree } => {
    if (ownHalfMade) {
      try { rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
      return { ok: true, keptDir: null };
    }
    const moved = setAsideEarlierWorktree(worktreeDir);
    return moved.ok ? moved : {
      ok: false,
      result: { kind: 'done', result: { ok: false, error_code: 'handoff_earlier_worktree_not_moved', message: 'The destination still has this session\'s earlier worktree and could not move it aside; nothing was changed' } },
    };
  };

  if (manifest.transport === 'transcript_only') {
    const targetDir = opts.dstRepoRoot ? realpathSync(resolve(opts.dstRepoRoot)) : worktreeDir;
    let keptWorktreeDir: string | null = null;
    if (!opts.dstRepoRoot) {
      const way = makeWay();
      if (!way.ok) return way.result;
      keptWorktreeDir = way.keptDir;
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
    return { kind: 'done', result: { ok: true, worktreeDir: targetDir, manifest, fileCount: 0, keptWorktreeDir } };
  }

  if (!opts.dstRepoRoot) {
    return { kind: 'done', result: { ok: false, error_code: 'unknown_workspace_handle', message: 'Destination target lacks registered workspace repo for handoff' } };
  }
  const dstRepoReal = realpathSync(resolve(opts.dstRepoRoot));
  const dstObjectsDir = resolveGitCommonObjectsDir(dstRepoReal, opts.env);
  if (!dstObjectsDir) {
    return { kind: 'done', result: { ok: false, error_code: 'handoff_dst_not_a_git_repo', message: 'Destination repo root is not a git repository' } };
  }

  // Pre-materialization validation for patch_bundle BEFORE touching disk.
  if (manifest.transport === 'patch_bundle') {
    if (!GIT_OID_RE.test(manifest.base_commit) || !GIT_OID_RE.test(manifest.head_commit)) {
      return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_invalid_oid', message: 'Invalid commit OID in patch_bundle manifest' } };
    }
    for (const diffText of [manifest.committed_diff, manifest.staged_diff, manifest.unstaged_diff]) {
      if (!diffText) continue;
      const extracted = extractPatchPaths(diffText);
      if (!extracted.ok) return { kind: 'done', result: extracted };
      for (const p of extracted.paths) {
        if (!isSafeRelativeRepoPath(p)) return { kind: 'done', result: { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe patch target path' } };
        if (isSecretGlobPath(p)) return { kind: 'done', result: { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in patch' } };
        if (!allowSensitive && isSensitiveConfigPath(p)) {
          return { kind: 'done', result: { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in patch: ' + p } };
        }
      }
    }
    for (const uf of manifest.untracked_files) {
      if (!isSafeRelativeRepoPath(uf.path)) return { kind: 'done', result: { ok: false, error_code: 'handoff_unsafe_path', message: 'Unsafe untracked path' } };
      if (isSecretGlobPath(uf.path)) return { kind: 'done', result: { ok: false, error_code: 'relay_secret_blocked', message: 'Secret file blocked in untracked files' } };
      if (!allowSensitive && isSensitiveConfigPath(uf.path)) {
        return { kind: 'done', result: { ok: false, error_code: 'handoff_sensitive_config_blocked', message: 'Sensitive config file blocked in untracked files: ' + uf.path } };
      }
    }
  } else {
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
      return { kind: 'done', result: { ok: false, error_code: 'handoff_manifest_invalid_oid', message: 'Invalid git_ref manifest OIDs, remote name, or remote_ref_name binding' } };
    }
  }

  const cleanupOnFail = () => {
    const curM = readWorktreeOwnerMarker(opts.sessionId, opts.env);
    if (curM && curM.handoff_id === opts.handoffId && curM.state === 'staging') {
      try { rmSync(worktreeDir, { recursive: true, force: true }); } catch { /* silent-read-ok */ }
      try { unlinkSync(ownerMarkerPath); } catch { /* silent-read-ok */ }
    }
  };

  const way = makeWay();
  if (!way.ok) return way.result;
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
    return { kind: 'done', result: { ok: false, error_code: 'handoff_stage_init_failed', message: initRes.stderr.trim() || 'git init failed' } };
  }
  try { rmSync(join(worktreeDir, '.git', 'hooks'), { recursive: true, force: true }); } catch { /* silent-read-ok */ }
  mkdirSync(join(worktreeDir, '.git', 'objects', 'info'), { recursive: true, mode: 0o700 });
  writeFileSync(join(worktreeDir, '.git', 'objects', 'info', 'alternates'), dstObjectsDir + '\n', 'utf8');

  if (manifest.transport === 'patch_bundle') {
    const hasBase = runHardenedGit(worktreeDir, ['cat-file', '-e', manifest.base_commit + '^{commit}'], { baseEnv: opts.env }).ok;
    let fetchMissingBase: { url: string; allowLoopbackHttp: boolean } | undefined;
    if (!hasBase && opts.dstPinnedPushRemotes) {
      const firstRemote = Object.values(opts.dstPinnedPushRemotes)[0];
      if (firstRemote) {
        const urlCheck = validatePinnedGitRemoteUrl(firstRemote);
        if (urlCheck.ok) fetchMissingBase = { url: firstRemote, allowLoopbackHttp: urlCheck.allowLoopbackHttp };
      }
    }
    return { kind: 'patch_bundle', manifest, worktreeDir, allowSensitive, cleanupOnFail, keptWorktreeDir: way.keptDir, fetchMissingBase };
  }

  const dstPinnedUrl = opts.dstPinnedPushRemotes?.[manifest.push_remote] ?? Object.values(opts.dstPinnedPushRemotes ?? {})[0];
  if (!dstPinnedUrl) {
    cleanupOnFail();
    return { kind: 'done', result: { ok: false, error_code: 'handoff_dst_remote_not_configured', message: 'Destination target has no pinned remote configured for ' + manifest.push_remote } };
  }
  const urlCheck = validatePinnedGitRemoteUrl(dstPinnedUrl);
  if (!urlCheck.ok) {
    cleanupOnFail();
    return { kind: 'done', result: { ok: false, error_code: 'handoff_dst_remote_invalid', message: urlCheck.reason } };
  }
  return {
    kind: 'git_ref',
    manifest,
    worktreeDir,
    allowSensitive,
    cleanupOnFail,
    keptWorktreeDir: way.keptDir,
    dstPinnedUrl,
    allowLoopbackHttp: urlCheck.allowLoopbackHttp,
    localStageRef: 'refs/gbrain-handoff-stage/' + opts.handoffId,
  };
}

function finishStagePatchBundle(
  opts: StageHandoffWorkspaceOpts,
  prep: Extract<PreparedStageWorktree, { kind: 'patch_bundle' }>,
): StageHandoffWorkspaceResult {
  const { manifest, worktreeDir, allowSensitive, cleanupOnFail } = prep;
  const hasBase = runHardenedGit(worktreeDir, ['cat-file', '-e', manifest.base_commit + '^{commit}'], { baseEnv: opts.env }).ok;
  if (!hasBase) {
    cleanupOnFail();
    return { ok: false, error_code: 'relay_target_missing_base_commit', message: 'Destination target is missing base commit ' + manifest.base_commit };
  }

  const baseAudit = auditGitTreeBeforeCheckout(worktreeDir, manifest.base_commit, allowSensitive, opts.env);
  if (!baseAudit.ok) {
    cleanupOnFail();
    return baseAudit;
  }

  const hasCommitBundle = typeof manifest.commit_bundle_base64 === 'string' && manifest.commit_bundle_base64.length > 0;
  let checkoutTarget = manifest.base_commit;
  if (hasCommitBundle) {
    const restored = restoreCommitBundleIntoWorktree(worktreeDir, manifest.commit_bundle_base64!, manifest.base_commit, manifest.head_commit, opts.env);
    if (!restored.ok) {
      cleanupOnFail();
      return restored;
    }
    const headAudit = auditGitTreeBeforeCheckout(worktreeDir, manifest.head_commit, allowSensitive, opts.env);
    if (!headAudit.ok) {
      cleanupOnFail();
      return headAudit;
    }
    checkoutTarget = manifest.head_commit;
  }

  const shouldRestoreBranch = (hasCommitBundle || manifest.base_commit === manifest.head_commit) && manifest.branch && SAFE_BRANCH_RE.test(manifest.branch);
  const updHead = shouldRestoreBranch
    ? (runHardenedGit(worktreeDir, ['update-ref', 'refs/heads/' + manifest.branch!, checkoutTarget], { baseEnv: opts.env }).ok
        ? runHardenedGit(worktreeDir, ['symbolic-ref', 'HEAD', 'refs/heads/' + manifest.branch!], { baseEnv: opts.env })
        : { ok: false, stderr: 'branch ref update failed' })
    : runHardenedGit(worktreeDir, ['update-ref', '--no-deref', 'HEAD', checkoutTarget], { baseEnv: opts.env });
  const rtBase = runHardenedGit(worktreeDir, ['read-tree', checkoutTarget], { baseEnv: opts.env });
  const coBase = runHardenedGit(worktreeDir, ['checkout-index', '-a', '-f'], { baseEnv: opts.env });
  if (!updHead.ok || !rtBase.ok || !coBase.ok) {
    cleanupOnFail();
    return { ok: false, error_code: 'handoff_stage_checkout_failed', message: coBase.stderr.trim() || 'Base checkout failed' };
  }

  if (!hasCommitBundle && manifest.committed_diff.trim().length > 0) {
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

  recordStagedWorktreeTrackingRefs(worktreeDir, manifest.base_commit, Object.keys(opts.dstPinnedPushRemotes ?? {}), opts.env);
  const fullAudit = auditStagedWorktreeFullTree(worktreeDir, { allowSensitiveConfigFiles: allowSensitive });
  if (!fullAudit.ok) {
    cleanupOnFail();
    return fullAudit;
  }
  return { ok: true, worktreeDir, manifest, fileCount: fullAudit.fileCount, keptWorktreeDir: prep.keptWorktreeDir };
}

function finishStageGitRef(
  opts: StageHandoffWorkspaceOpts,
  prep: Extract<PreparedStageWorktree, { kind: 'git_ref' }>,
): StageHandoffWorkspaceResult {
  const { manifest, worktreeDir, allowSensitive, cleanupOnFail, localStageRef } = prep;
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

  for (const treeOid of [manifest.head_commit, manifest.index_tree_oid, manifest.worktree_tree_oid]) {
    const audit = auditGitTreeBeforeCheckout(worktreeDir, treeOid, allowSensitive, opts.env);
    if (!audit.ok) {
      cleanupOnFail();
      return audit;
    }
  }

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
  runHardenedGit(worktreeDir, ['update-ref', '-d', localStageRef], { baseEnv: opts.env });
  recordStagedWorktreeTrackingRefs(
    worktreeDir,
    manifest.base_commit,
    [manifest.push_remote, ...Object.keys(opts.dstPinnedPushRemotes ?? {})],
    opts.env,
  );

  const fullAudit = auditStagedWorktreeFullTree(worktreeDir, { allowSensitiveConfigFiles: allowSensitive });
  if (!fullAudit.ok) {
    cleanupOnFail();
    return fullAudit;
  }
  return { ok: true, worktreeDir, manifest, fileCount: fullAudit.fileCount, keptWorktreeDir: prep.keptWorktreeDir };
}

export function stageHandoffWorkspace(opts: StageHandoffWorkspaceOpts): StageHandoffWorkspaceResult {
  const prep = prepareStageWorktreeLocal(opts);
  if (prep.kind === 'done') return prep.result;
  if (prep.kind === 'patch_bundle') {
    if (prep.fetchMissingBase) {
      runHardenedGit(
        prep.worktreeDir,
        ['fetch', '--upload-pack=git-upload-pack', '--no-tags', prep.fetchMissingBase.url, prep.manifest.base_commit],
        { baseEnv: opts.env, allowLoopbackHttp: prep.fetchMissingBase.allowLoopbackHttp },
      );
    }
    return finishStagePatchBundle(opts, prep);
  }
  const fetchRes = runHardenedGit(
    prep.worktreeDir,
    ['fetch', '--upload-pack=git-upload-pack', '--no-tags', prep.dstPinnedUrl, '+' + prep.manifest.remote_ref_name + ':' + prep.localStageRef],
    { baseEnv: opts.env, allowLoopbackHttp: prep.allowLoopbackHttp, timeoutMs: 25_000 },
  );
  if (!fetchRes.ok) {
    prep.cleanupOnFail();
    return { ok: false, error_code: 'handoff_git_fetch_failed', message: fetchRes.stderr.trim() || 'git fetch handoff ref failed' };
  }
  return finishStageGitRef(opts, prep);
}

export async function stageHandoffWorkspaceAsync(opts: StageHandoffWorkspaceOpts): Promise<StageHandoffWorkspaceResult> {
  const prep = prepareStageWorktreeLocal(opts);
  if (prep.kind === 'done') return prep.result;
  if (prep.kind === 'patch_bundle') {
    if (prep.fetchMissingBase) {
      await runHardenedGitAsync(
        prep.worktreeDir,
        ['fetch', '--upload-pack=git-upload-pack', '--no-tags', prep.fetchMissingBase.url, prep.manifest.base_commit],
        { baseEnv: opts.env, allowLoopbackHttp: prep.fetchMissingBase.allowLoopbackHttp },
      );
    }
    return finishStagePatchBundle(opts, prep);
  }
  const fetchRes = await runHardenedGitAsync(
    prep.worktreeDir,
    ['fetch', '--upload-pack=git-upload-pack', '--no-tags', prep.dstPinnedUrl, '+' + prep.manifest.remote_ref_name + ':' + prep.localStageRef],
    { baseEnv: opts.env, allowLoopbackHttp: prep.allowLoopbackHttp, timeoutMs: 25_000 },
  );
  if (!fetchRes.ok) {
    prep.cleanupOnFail();
    return { ok: false, error_code: 'handoff_git_fetch_failed', message: fetchRes.stderr.trim() || 'git fetch handoff ref failed' };
  }
  return finishStageGitRef(opts, prep);
}

