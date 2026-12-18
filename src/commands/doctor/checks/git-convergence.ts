/**
 * #5063: `git_convergence`, whether each Git checkout the brain syncs from has
 * reached its upstream. Probes every non-archived filesystem source root plus
 * `sync.repo_path` (connector sources and roots without an upstream are
 * skipped and listed; with no upstream anywhere the check emits nothing) with `git status --porcelain` and ahead/behind against
 * the local `@{u}` ref. It never fetches, so it is only as fresh as the last
 * fetch, and every git call is time-bounded so doctor stays fast and offline.
 *
 * Commits not on the upstream warn once the oldest is older than 6 hours and
 * fail past 24 hours. Uncommitted changes warn once the oldest changed file is
 * older than 6 hours, never fail (they may be deliberate work in progress).
 * Being behind is reported, not judged: sync pulls.
 *
 * #7089: a managed canonical checkout this host owns, with Git durability on,
 * whose commits are not on the upstream while no Git effect of its worktree is
 * queued, running or parked, warns at once (`stranded`): nothing will push
 * them, so the fix pushes them with the keep-checkout publish. #7091: so does
 * one with tracked files modified under its source root (a root below the
 * toplevel included): no effect will commit them, so the fix asks the user to
 * commit them, then pushes.
 *
 * GST-2634: a read-only mirror (every source at the root has sync off, which autopilot's git-reconcile skips, and the
 * upstream remote has no publishable push URL, such as a disabled sentinel, or every source is `mirror_read_only`) whose
 * commits ahead of upstream touch only the access policy files (`.gbrain/access.yml`, `.gbrain/access.approved`) can never
 * publish them: the root is reported as info (`policy_only_mirror`), not warn or fail. On a `mirror_read_only` root
 * the fix text never suggests a push or `git-durability --enable`: its remote is authoritative.
 *
 * The same entry emits `tracked_ownership_marker` (#5186) for the same roots.
 */
import { execFileSync } from '../../../core/spawn.ts';
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import type { Action } from '../../../core/agent-output.ts';
import { parseSourceConfig } from '../../../core/sources-load.ts';
import { isConnectorSourceKind } from '../../../core/persistence/connector-identity.ts';
import { isPhysicalRootMetadata } from '../../../core/persistence/root-metadata.ts';
import { isManagedFilesystemPath } from '../../../core/persistence/filesystem-guard.ts';
import { existingLocalHostId } from '../../../core/persistence/identity.ts';
import { gitDurabilityPolicy } from '../../../core/persistence/git-durability-policy.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { doctorVerify } from '../check-fix.ts';
import { readPorcelain, readSkipWorktreeDirty, readUnpushedCommits, type CheckoutCommit, type CheckoutPorcelain } from '../../../core/persistence/checkout-state.ts';
import { getLastPushOutcome } from '../../../core/brain-repo-durability.ts';
import { boundUnknownDetails } from '../bounded-unknown.ts';
import { isSyncDisabledConfig } from '../../../core/sync-policy.ts';
import { sourceMirrorReadOnly } from '../../../core/persistence/mirror-read-only.ts';
import { APPROVED_FILE, POLICY_FILE } from '../../../core/access/policy-git.ts';
import { readCredentialRefusal } from '../../../core/git/commit-push.ts';
import { CREDENTIAL_HELPER_KEYS_WHY, credentialHelperKeysArgv, describeHelpers, type CredentialRefusalState } from '../../../core/git/push-credential.ts';
import { OperationError } from '../../../core/ops/contract.ts';
import { FORBIDDEN_SKILL_FILE_RE, isAllowedSharedSkillFilePath, skillName, skillPath } from '../../../core/shared-skills/manifest.ts';

export const GIT_CONVERGENCE_WARN_MS = 6 * 3_600_000;
export const GIT_CONVERGENCE_FAIL_MS = 24 * 3_600_000;
const PUSH_LOG_RECENCY_MS = 7 * 24 * 3_600_000;
const GIT_TIMEOUT_MS = 5_000;
const MAX_ROOTS = 50;
const MAX_DIRTY_PATHS = 200;
const MAX_COMMIT_PATHS = 500;
const MAX_SKILLPACK_MANIFEST_BYTES = 2 * 1024 * 1024;

function validSkillName(value: unknown): string | null {
  try { return skillName(value); } catch (error) {
    if (error instanceof OperationError && error.code === 'invalid_params') return null;
    throw error;
  }
}

function validSharedSkillFilePath(value: unknown, expectedSkill: string): string | null {
  try {
    const normalized = skillPath(value);
    return isAllowedSharedSkillFilePath(normalized, expectedSkill) ? normalized : null;
  } catch (error) {
    if (error instanceof OperationError && error.code === 'invalid_params') return null;
    throw error;
  }
}

function isSafeLegacySkillPath(rel: string): boolean {
  if (!rel.startsWith('skills/') || /[\x00-\x1f\x7f]/.test(rel) || FORBIDDEN_SKILL_FILE_RE.test(rel)) return false;
  return rel.split('/').every(seg => seg.length > 0 && seg !== '.' && seg !== '..');
}

interface SkillpackBundleDiscovery { hasManifest: boolean; files: string[]; incomplete: boolean }

/**
 * #11177: when tracked uncommitted pages include a skillpack.json, include untracked canonical
 * bundle files declared by that manifest under skills/ so doctor never proposes a partial commit
 * that publishes skillpack.json without the new skill files it references.
 */
function isRegularNonSymlinkFile(abs: string): boolean {
  try {
    const st = lstatSync(abs);
    return st.isFile() && !st.isSymbolicLink();
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function collectExplicitSkillFiles(root: string, prefix: string, explicitSpecs: readonly string[], timedOut: Set<string>, extra: string[]): boolean {
  if (!explicitSpecs.length) return true;
  const specSet = new Set(explicitSpecs);
  for (const spec of specSet) {
    if (!isRegularNonSymlinkFile(join(root, spec))) return false;
  }
  const trackedOut = git(root, ['ls-files', '-z', '--', ...specSet], timedOut);
  const listed = git(root, ['status', '--porcelain', '-uall', '-z', '--', ...specSet], timedOut);
  if (trackedOut === null || listed === null) return false;
  const trackedSet = new Set(trackedOut.split('\0').filter(Boolean));
  const untrackedSet = new Set<string>();
  const skillsPrefix = `${prefix}skills/`;
  for (const entry of listed.split('\0')) {
    if (!entry.startsWith('?? ')) continue;
    const file = entry.slice(3);
    if (!specSet.has(file) || !file.startsWith(skillsPrefix) || FORBIDDEN_SKILL_FILE_RE.test(file.slice(prefix.length))) return false;
    untrackedSet.add(file);
    extra.push(file);
  }
  for (const spec of specSet) {
    if (!trackedSet.has(spec) && !untrackedSet.has(spec)) return false;
  }
  return true;
}

function untrackedSkillpackFiles(root: string, pages: readonly string[], timedOut: Set<string>): SkillpackBundleDiscovery {
  const extra: string[] = [];
  let hasManifest = false;
  let incomplete = false;
  for (const manifestPath of pages) {
    if (manifestPath !== 'skillpack.json' && !manifestPath.endsWith('/skillpack.json')) continue;
    hasManifest = true;
    const abs = join(root, manifestPath);
    if (!existsSync(abs)) { incomplete = true; continue; }
    let parsed: { skills?: unknown; shared_deps?: unknown; shared_skills?: { skills?: unknown } } | null = null;
    try {
      const st = lstatSync(abs);
      if (!st.isFile() || st.isSymbolicLink() || st.size > MAX_SKILLPACK_MANIFEST_BYTES) { incomplete = true; continue; }
      const raw = JSON.parse(readFileSync(abs, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) parsed = raw;
    } catch (error) {
      if (error instanceof SyntaxError || ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EISDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) { incomplete = true; continue; }
      throw error;
    }
    if (!parsed) { incomplete = true; continue; }
    const dir = manifestPath.includes('/') ? manifestPath.slice(0, manifestPath.lastIndexOf('/')) : '';
    const prefix = dir ? `${dir}/` : '';
    const explicitSpecs: string[] = [];
    const legacyDirSpecs: string[] = [];
    const explicitSkills = new Set<string>();
    const sharedSkills = parsed.shared_skills && typeof parsed.shared_skills === 'object' && Array.isArray(parsed.shared_skills.skills)
      ? parsed.shared_skills.skills : null;
    if (sharedSkills) {
      for (const entry of sharedSkills) {
        if (!entry || typeof entry !== 'object') { incomplete = true; continue; }
        const name = validSkillName((entry as { name?: unknown }).name);
        const files = (entry as { files?: unknown }).files;
        if (!name || !Array.isArray(files)) { incomplete = true; continue; }
        explicitSkills.add(`skills/${name}`);
        for (const file of files) {
          const fp = validSharedSkillFilePath((file as { path?: unknown } | null)?.path, name);
          if (!fp) { incomplete = true; continue; }
          explicitSpecs.push(`${prefix}${fp}`);
        }
      }
    }
    if (Array.isArray(parsed.skills)) {
      for (const entry of parsed.skills) {
        if (typeof entry !== 'string' || !entry.startsWith('skills/')) { incomplete = true; continue; }
        const name = validSkillName(entry.slice('skills/'.length));
        if (!name) { incomplete = true; continue; }
        if (!explicitSkills.has(`skills/${name}`)) legacyDirSpecs.push(`${prefix}skills/${name}/`);
      }
    }
    if (Array.isArray(parsed.shared_deps)) {
      for (const dep of parsed.shared_deps) {
        if (typeof dep !== 'string' || !isSafeLegacySkillPath(dep)) { incomplete = true; continue; }
        const depAbs = join(root, `${prefix}${dep}`);
        if (!existsSync(depAbs)) continue;
        legacyDirSpecs.push(`${prefix}${dep}`);
      }
    }
    if (!collectExplicitSkillFiles(root, prefix, explicitSpecs, timedOut, extra)) incomplete = true;
    const skillsPrefix = `${prefix}skills/`;
    if (legacyDirSpecs.length) {
      const listed = git(root, ['status', '--porcelain', '-uall', '-z', '--', ...legacyDirSpecs], timedOut);
      if (listed === null) { incomplete = true; continue; }
      for (const entry of listed.split('\0')) {
        if (!entry.startsWith('?? ')) continue;
        const file = entry.slice(3);
        if (!file.startsWith(skillsPrefix) || !isSafeLegacySkillPath(file.slice(prefix.length)) || !isRegularNonSymlinkFile(join(root, file))) { incomplete = true; continue; }
        extra.push(file);
      }
    }
  }
  return { hasManifest, files: [...new Set(extra)].sort(), incomplete };
}

interface RootReport { root: string; source_ids: string[]; branch: string | null; ahead: number; behind: number; dirty: number;
  oldest_unpushed_at: string | null; oldest_dirty_at: string | null; status: 'ok' | 'warn' | 'fail'; stranded?: true; uncommitted_pages?: string[];
  uncommitted_pages_total?: number;
  managed?: true; diverged?: true; unpushed_commits?: CheckoutCommit[]; porcelain?: CheckoutPorcelain; mirror_read_only?: true; policy_only_mirror?: true;
  /** GST-2961: the last push was refused for the credential git used, and no push has landed since. */
  credential_refused?: CredentialRefusalState;
  /** GST-7048: registered source checkout has Git sparse-checkout enabled (`core.sparseCheckout=true`). */
  sparse_checkout?: true;
  /** GST-7048: disk-present files hidden by skip-worktree or lying outside the sparse-checkout cone. */
  skip_worktree_dirty?: string[];
  /** GST-7048: most recent unsettled push failure recorded in `$GBRAIN_HOME/brain-push.log` for this branch. */
  push_log_failure?: { at?: string; detail: string };
  /** #12284: uncommitted changes past the first MAX_DIRTY_PATHS, whose age was not read (a bound of the check). */
  undated_dirty?: number }

const canonicalPath = (path: string) => { try { return realpathSync(path); } catch { return path; } };

/**
 * #7089: the canonical checkouts this host owns with Git durability on and no Git effect of their worktree queued,
 * running or parked: commits there that are not on the upstream have no effect left to push them. Keyed by the
 * checkout's toplevel (#7091: a binding's local_path may sit below it), each with its source roots' toplevel-relative prefixes.
 */
async function unwatchedDurableRoots(engine: BrainEngine): Promise<Map<string, string[]>> {
  const hostId = existingLocalHostId();
  if (!hostId) return new Map();
  const bindings = await engine.executeRaw<{ local_path: string; git_durability: 'enabled' | 'disabled' | null; relative_paths: string[] | null }>(
    `SELECT h.local_path,h.git_durability,
       (SELECT array_agg(b.relative_path) FROM persistence_source_bindings b WHERE b.worktree_id=h.worktree_id) AS relative_paths
     FROM persistence_host_bindings h JOIN persistence_worktrees w ON w.id=h.worktree_id
     WHERE h.host_id=$1::uuid AND w.owner_host_id=$1::uuid AND w.state='active' AND NOT EXISTS (
       SELECT 1 FROM persistence_effects e WHERE e.worktree_id=h.worktree_id AND e.kind='git' AND e.state IN ('queued','running','failed') AND NOT (e.data ? 'settled'))`,
    [hostId]).catch(() => []);
  const roots = new Map<string, string[]>();
  for (const binding of bindings) {
    const durable = await gitDurabilityPolicy(binding, binding.local_path).then(policy => policy.durable, () => false);
    const top = durable ? git(binding.local_path, ['rev-parse', '--show-toplevel'])?.trim() : undefined;
    if (!top) continue;
    const prefixes = (binding.relative_paths?.length ? binding.relative_paths : ['']).map(path =>
      relative(canonicalPath(top), canonicalPath(join(binding.local_path, path))).split(sep).join('/'));
    roots.set(canonicalPath(top), [...roots.get(canonicalPath(top)) ?? [], ...prefixes]);
  }
  return roots;
}

/** GST-2634: whether the upstream remote of `branch` has a push URL a push could reach (a URL, an scp-style host path or an existing local path). */
function publishableRemote(top: string, branch: string | null): boolean {
  const remote = branch ? git(top, ['config', '--get', `branch.${branch}.remote`])?.trim() : null;
  const url = remote ? git(top, ['remote', 'get-url', '--push', remote])?.trim() : null;
  if (!url) return false;
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(url) || /^[^\s/]+:/.test(url) || existsSync(resolve(top, url));
}

/**
 * GST-2634: marks each root whose sources are all read-only mirrors (mirror_read_only), and exempts the unpushed commits of
 * a root that can never publish them: every source has sync off, there is no publishable remote or every source is
 * mirror_read_only, and what HEAD adds over its fork point with upstream (merge commits included) is only a source's
 * access policy files.
 */
async function markReadOnlyMirrors(engine: BrainEngine, reports: RootReport[], now: number): Promise<void> {
  const sources = new Map((await engine.executeRaw<{ id: string; local_path: string | null; config: unknown }>('SELECT id, local_path, config FROM sources')
    .catch(() => [])).map(row => [row.id, row]));
  for (const report of reports) {
    const rows = report.source_ids.map(id => sources.get(id));
    if (!rows.length || rows.some(row => !row)) continue;
    const readOnly = (await Promise.all(report.source_ids.map(id => sourceMirrorReadOnly(engine, id).catch(() => false)))).every(Boolean);
    if (readOnly) report.mirror_read_only = true;
    if (!report.ahead || !rows.every(row => isSyncDisabledConfig(row!.config)) || (!readOnly && publishableRemote(report.root, report.branch))) continue;
    const policyPaths = new Set(rows.flatMap(row => {
      const prefix = relative(canonicalPath(report.root), canonicalPath(row!.local_path ?? report.root)).split(sep).join('/');
      return [POLICY_FILE, APPROVED_FILE].map(file => prefix ? `${prefix}/${file}` : file);
    }));
    const paths = git(report.root, ['diff', '--name-only', '--no-renames', '@{u}...HEAD']);
    if (paths === null || !paths.split('\n').filter(Boolean).every(path => policyPaths.has(path))) continue;
    report.policy_only_mirror = true;
    const hasSparseIssue = Boolean(report.sparse_checkout || report.skip_worktree_dirty?.length);
    report.status = (hasSparseIssue || (report.oldest_dirty_at && now - Date.parse(report.oldest_dirty_at) > GIT_CONVERGENCE_WARN_MS)) ? 'warn' : 'ok';
  }
}

/** `timedOut` collects the roots where a git call ran past GIT_TIMEOUT_MS (#7145: a timeout is not an empty answer). */
function git(root: string, args: string[], timedOut?: Set<string>, input?: string): string | null {
  try {
    return execFileSync('git', ['-C', root, ...args], {
      stdio: [input !== undefined ? 'pipe' : 'ignore', 'pipe', 'ignore'],
      ...(input !== undefined ? { input } : {}),
      timeout: GIT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024,
    }).toString();
  } catch (error) {
    if ((error as { code?: string }).code === 'ETIMEDOUT') timedOut?.add(root);
    return null;
  }
}

/** #7145: what a bounded probe could not read, as a sentence, plus the matching unknown-health details. */
function boundReport(timedOut: Set<string>, notProbed: number, total: number, undated: RootReport[] = []) {
  if (!timedOut.size && !notProbed && !undated.length) return null;
  const parts = [timedOut.size ? `git did not answer within ${GIT_TIMEOUT_MS / 1000} s in ${[...timedOut].join(', ')}` : '',
    notProbed ? `only the first ${MAX_ROOTS} of ${total} source checkouts were probed` : '',
    ...undated.map(r => `${r.undated_dirty} uncommitted change(s) in ${r.root} past the first ${MAX_DIRTY_PATHS} were not dated`)].filter(Boolean);
  return { note: `${parts.join('; ')} (no setting), so what those checkouts hold was not read`,
    details: { ...boundUnknownDetails(timedOut.size ? 'time' : notProbed ? 'roots' : 'paths'), limit: timedOut.size ? GIT_TIMEOUT_MS : notProbed ? MAX_ROOTS : MAX_DIRTY_PATHS, timed_out: [...timedOut] } };
}

/** `tracked` collects each probed toplevel's modified tracked paths (toplevel-relative). */
function probe(root: string, sourceIds: string[], now: number, tracked: Map<string, string[]>, timedOut: Set<string>): RootReport | { root: string; source_ids: string[]; skipped: string } {
  const top = git(root, ['rev-parse', '--show-toplevel'], timedOut)?.trim();
  if (!top) return { root, source_ids: sourceIds, skipped: timedOut.has(root) ? 'git timed out' : 'not a git checkout' };
  const counts = git(top, ['rev-list', '--left-right', '--count', '@{u}...HEAD'], timedOut)?.trim().split(/\s+/).map(Number);
  if (!counts || counts.length !== 2 || counts.some(n => !Number.isFinite(n))) return { root: top, source_ids: sourceIds, skipped: timedOut.has(top) ? 'git timed out' : 'no upstream branch' };
  const [behind, ahead] = counts as [number, number];
  const oldestUnpushed = ahead > 0 ? Number(git(top, ['log', '@{u}..HEAD', '--reverse', '--format=%ct'], timedOut)?.split('\n')[0]) * 1000 : NaN;
  const changed: string[] = [];
  const entries = (git(top, ['status', '--porcelain', '-z'], timedOut) ?? '').split('\0');
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].length < 4) continue;
    changed.push(entries[i].slice(3));
    if (!entries[i].startsWith('??') && !entries[i].startsWith('!!')) tracked.set(top, [...tracked.get(top) ?? [], entries[i].slice(3)]);
    if (/^[RC]/.test(entries[i])) i++;
  }
  const mtimes = changed.slice(0, MAX_DIRTY_PATHS).flatMap(path => { try { return [statSync(join(top, path)).mtimeMs]; } catch { return []; } });
  const sparseBool = git(top, ['config', '--type', 'bool', '--get', 'core.sparseCheckout'], timedOut);
  const sparse = sparseBool !== null ? sparseBool.trim() === 'true' : git(top, ['config', '--get', 'core.sparseCheckout'], timedOut)?.trim().toLowerCase() === 'true';
  // GST-7048: only scan ls-files / sparse rules when status did not already time out (#7145 preserves bounded probe latency).
  const skipDirty = timedOut.has(top) ? [] : readSkipWorktreeDirty(top, { sparse, changedPaths: changed, max: MAX_DIRTY_PATHS, runGit: (args, input) => git(top, args, timedOut, input), onTruncated: () => { timedOut.add(top); } });
  const oldestDirty = mtimes.length ? Math.min(...mtimes) : NaN;
  const unpushedAge = Number.isFinite(oldestUnpushed) ? now - oldestUnpushed : 0;
  const dirtyAge = Number.isFinite(oldestDirty) ? now - oldestDirty : 0;
  const status = unpushedAge > GIT_CONVERGENCE_FAIL_MS ? 'fail'
    : unpushedAge > GIT_CONVERGENCE_WARN_MS || dirtyAge > GIT_CONVERGENCE_WARN_MS || sparse || skipDirty.length > 0 ? 'warn' : 'ok';
  return { root: top, source_ids: sourceIds, branch: git(top, ['branch', '--show-current'])?.trim() || null, ahead, behind, dirty: changed.length,
    oldest_unpushed_at: Number.isFinite(oldestUnpushed) ? new Date(oldestUnpushed).toISOString() : null,
    oldest_dirty_at: Number.isFinite(oldestDirty) ? new Date(oldestDirty).toISOString() : null, status,
    ...(sparse ? { sparse_checkout: true as const } : {}), ...(skipDirty.length ? { skip_worktree_dirty: skipDirty } : {}),
    ...(changed.length > MAX_DIRTY_PATHS ? { undated_dirty: changed.length - MAX_DIRTY_PATHS } : {}) };
}

/** Every non-archived filesystem source root plus `sync.repo_path`, with the source ids that name each root. */
export async function sourceRoots(engine: BrainEngine): Promise<Map<string, string[]>> {
  const sources = await engine.executeRaw<{ id: string; local_path: string | null; config: unknown }>(
    'SELECT id, local_path, config FROM sources WHERE archived IS NOT TRUE AND local_path IS NOT NULL ORDER BY id');
  const roots = new Map<string, string[]>();
  for (const source of sources) {
    if (!source.local_path || isConnectorSourceKind(parseSourceConfig(source.config).kind)) continue;
    roots.set(source.local_path, [...(roots.get(source.local_path) ?? []), source.id]);
  }
  const repoPath = await engine.getConfig('sync.repo_path').catch(() => null);
  if (repoPath && !roots.has(repoPath)) roots.set(repoPath, []);
  return roots;
}

export async function gitConvergenceCheck(engine: BrainEngine, now = Date.now()): Promise<Check | null> {
  const roots = await sourceRoots(engine);
  if (!roots.size) return null;
  const byTop = new Map<string, RootReport | { root: string; source_ids: string[]; skipped: string }>();
  const tracked = new Map<string, string[]>();
  const timedOut = new Set<string>();
  for (const [root, ids] of [...roots].slice(0, MAX_ROOTS)) {
    const report = probe(root, ids, now, tracked, timedOut);
    const prior = byTop.get(report.root);
    byTop.set(report.root, prior ? { ...prior, source_ids: [...prior.source_ids, ...ids] } : report);
  }
  const reports = [...byTop.values()].filter((r): r is RootReport => !('skipped' in r));
  await markReadOnlyMirrors(engine, reports, now);
  const unwatched = reports.some(r => r.ahead > 0 || tracked.has(r.root)) ? await unwatchedDurableRoots(engine) : new Map<string, string[]>();
  // Q1 (shape A): on a managed canonical checkout, name each commit the upstream lacks and break the porcelain down; a
  // diverged one blocks gbrain sources refresh (refresh_diverged), so it warns at once.
  for (const report of reports) {
    if (!isManagedFilesystemPath(report.root)) continue;
    report.managed = true;
    if (report.ahead) report.unpushed_commits = readUnpushedCommits(report.root);
    if (report.dirty) report.porcelain = readPorcelain(report.root);
    if (report.ahead && report.behind) { report.diverged = true; if (report.status === 'ok') report.status = 'warn'; }
  }
  const commitTargets = new Map<string, string[] | 'closure_incomplete'>();
  for (const report of reports) {
    const prefixes = unwatched.get(canonicalPath(report.root));
    if (!prefixes) continue;
    const allTracked = [...new Set(tracked.get(report.root) ?? [])].filter(path => prefixes.some(prefix => !prefix || path.startsWith(`${prefix}/`)));
    const bundle = untrackedSkillpackFiles(report.root, allTracked, timedOut);
    const allPages = bundle.files.length ? [...new Set([...allTracked, ...bundle.files])] : allTracked;
    if (report.ahead === 0 && !allPages.length) continue;
    report.stranded = true;
    if (allPages.length) {
      report.uncommitted_pages = allPages.slice(0, MAX_DIRTY_PATHS);
      if (allPages.length > MAX_DIRTY_PATHS) report.uncommitted_pages_total = allPages.length;
      commitTargets.set(report.root, bundle.hasManifest
        ? (!bundle.incomplete && allPages.length <= MAX_COMMIT_PATHS ? allPages : 'closure_incomplete')
        : report.uncommitted_pages);
    }
    if (report.status === 'ok') report.status = 'warn';
  }
  // GST-2961: a push the host refused for the credential git used is reported at once; no retry will land it.
  // GST-7048: also surface recent unsettled failures from `$GBRAIN_HOME/brain-push.log` so silent hook/helper failures surface in doctor.
  for (const report of reports) {
    const refused = readCredentialRefusal(report.root);
    if (refused) {
      report.credential_refused = refused;
      if (report.status === 'ok') report.status = 'warn';
      continue;
    }
    if (!report.branch || report.mirror_read_only) continue;
    const outcome = getLastPushOutcome(report.branch, report.root);
    if (outcome.status !== 'needs_attention') continue;
    if (outcome.source !== 'integrate_conflict') {
      if (report.managed) continue;
      const atMs = outcome.at ? Date.parse(outcome.at) : NaN;
      if (Number.isFinite(atMs) && (now - atMs < -60_000 || now - atMs > PUSH_LOG_RECENCY_MS)) continue;
    }
    report.push_log_failure = { ...(outcome.at ? { at: outcome.at } : {}), detail: outcome.detail };
    if (report.status === 'ok') report.status = 'warn';
  }
  const skipped = [...byTop.values()].filter((r): r is { root: string; source_ids: string[]; skipped: string } => 'skipped' in r);
  const details = { roots: reports, skipped, ...(roots.size > MAX_ROOTS ? { not_probed: roots.size - MAX_ROOTS } : {}),
    warn_after_hours: GIT_CONVERGENCE_WARN_MS / 3_600_000, fail_after_hours: GIT_CONVERGENCE_FAIL_MS / 3_600_000, fetched: false };
  // #12284: only the first MAX_DIRTY_PATHS changes of a checkout are dated, so a stale change past them is a bound, not a pass.
  const bound = boundReport(timedOut, Math.max(0, roots.size - MAX_ROOTS), roots.size, reports.filter(r => r.undated_dirty));
  if (!reports.length && !bound) return null;
  const bad = reports.filter(r => r.status !== 'ok');
  if (!bad.length && bound) {
    return { name: 'git_convergence', status: 'warn', details: { ...details, ...bound.details },
      message: `Git convergence unknown: ${bound.note}; ${reports.filter(r => !timedOut.has(r.root) && !r.undated_dirty).length} other checkout(s) have no unpushed commits or stale uncommitted changes. `
        + 'Run git status and git log @{u}..HEAD in each checkout named here to read what it holds.' };
  }
  const policyOnly = reports.filter(r => r.policy_only_mirror && r.status === 'ok');
  if (!bad.length && policyOnly.length) {
    return { name: 'git_convergence', status: 'ok', severity: 'info', details,
      message: `${policyOnly.map(r => `${r.root}${r.source_ids.length ? ` (${r.source_ids.join(', ')})` : ''}`).join(', ')}: a read-only mirror whose only local commits are its access policy (${POLICY_FILE}, ${APPROVED_FILE}); `
        + 'its sync is off and it has no publishable remote, so they stay local by design and nothing needs to be done. '
        + `${reports.length - policyOnly.length} other Git checkout(s) have no unpushed commits or stale uncommitted changes (compared with the last fetched upstream).` };
  }
  if (!bad.length) {
    return { name: 'git_convergence', status: 'ok', details,
      message: `${reports.length} Git checkout(s) have no unpushed commits or stale uncommitted changes (compared with the last fetched upstream).` };
  }
  const boundNote = bound ? ` Not every checkout was read: ${bound.note}.` : '';
  if (bound) Object.assign(details, { exact: false, limit: bound.details.limit, timed_out: bound.details.timed_out });
  const lines = bad.map(r => `${r.root}${r.source_ids.length ? ` (${r.source_ids.join(', ')})` : ''}: `
    + [r.ahead ? `${r.ahead} commit(s) not on the upstream since ${r.oldest_unpushed_at}` : '', r.diverged ? `diverged (${r.behind} upstream commit(s) not in HEAD)` : '',
      r.unpushed_commits?.length ? `newest ${r.unpushed_commits[0]!.sha.slice(0, 7)} by ${r.unpushed_commits[0]!.author} at ${r.unpushed_commits[0]!.date} (${r.unpushed_commits[0]!.paths.slice(0, 3).join(', ') || 'no files'})` : '',
      r.dirty && r.oldest_dirty_at ? `${r.dirty} uncommitted change(s), oldest from ${r.oldest_dirty_at}` : '',
      r.sparse_checkout ? 'sparse checkout enabled (core.sparseCheckout=true)' : '',
      r.skip_worktree_dirty?.length ? `${r.skip_worktree_dirty.length} hidden/out-of-cone dirty file(s): ${r.skip_worktree_dirty.slice(0, 5).join(', ')}${r.skip_worktree_dirty.length > 5 ? ', ...' : ''}` : '',
      r.push_log_failure ? `unsettled push log failure${r.push_log_failure.at ? ` (${r.push_log_failure.at})` : ''}: ${r.push_log_failure.detail.slice(0, 160)}` : '']
      .filter(Boolean).join('; '));
  // #5808 (#5606 residue): a managed canonical worktree has no bulk push; its owner pushes page writes and the operator pushes the rest.
  const publishable = bad.filter(r => !r.mirror_read_only);
  const mirrors = bad.filter(r => r.mirror_read_only);
  const mirrorNote = mirrors.length ? `${mirrors.map(r => r.root).join(', ')} ${mirrors.length === 1 ? 'is a read-only mirror' : 'are read-only mirrors'} (gbrain sources mirror-readonly): gbrain never publishes ${mirrors.length === 1 ? 'it' : 'them'} and the remote is authoritative, so make these changes in the upstream repository instead, or run gbrain sources mirror-writable <source> if this checkout should publish` : '';
  const remedy = [!publishable.length ? '' : publishable.some(r => isManagedFilesystemPath(r.root))
    ? 'Commit and push them: on a managed canonical worktree the persistence owner commits and pushes page writes (gbrain sources writer status <source> --json shows parked pushes; gbrain sources writer git-durability <source> --enable turns them on), and files that are not pages are committed with gbrain git commit-push -m <msg> -- <paths> in the checkout, never pulled or rebased; elsewhere gbrain sources push --path <root> for a bootstrap workspace, or git push in the checkout'
    : 'Commit and push them (gbrain sources push --path <root> for a bootstrap workspace, or git push in the checkout)', mirrorNote].filter(Boolean).join('. ');
  const status = bad.some(r => r.status === 'fail') ? 'fail' : 'warn';
  const refused = bad.find(r => r.credential_refused);
  if (refused) {
    const c = refused.credential_refused!;
    const answered = c.helpers.find(h => h.answered);
    const who = answered ? `the credential from ${answered.helper}${answered.scope ? ` (${answered.scope} config)` : ''}${c.username ? ` for ${c.username}` : ''}` : 'the credential git used';
    const others = bad.filter(r => r.credential_refused && r !== refused).length;
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${refused.root}: ${c.url} has refused every push since ${c.since} (${c.attempts} attempt(s), push_credential_refused: ${c.kind === 'not_found' ? '"Repository not found", HTTP 404' : 'HTTP 403'}) for ${who}, so its commits stay on this machine until git uses a credential for an account that can push there. ${describeHelpers(c)}${others ? ` ${others} other checkout(s) are refused the same way, see details.roots (credential_refused).` : ''} This compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { actor: 'user', consent: [], requires_exclusive: false,
        argv: credentialHelperKeysArgv(refused.root),
        why: CREDENTIAL_HELPER_KEYS_WHY,
        user_message: `Pushes from ${refused.root} to ${c.url} have been refused since ${c.since} for ${who}, so ${refused.ahead} commit(s) are only on this machine (nothing is lost). ${describeHelpers(c)} Please make git use a credential for an account that can push to this repository: the read-only command in this fix lists each credential helper key (such as credential.helper) with the file that sets it, so change the key in the file whose helper answered, then run gbrain git commit-push --push-only --path ${refused.root}.`,
        verify: doctorVerify('git_convergence') } };
  }
  const stranded = publishable.filter(r => r.stranded);
  const uncommitted = stranded.find(r => r.uncommitted_pages);
  if (uncommitted) {
    const target = commitTargets.get(uncommitted.root) ?? uncommitted.uncommitted_pages!;
    if (target === 'closure_incomplete') {
      const total = uncommitted.uncommitted_pages_total ?? uncommitted.uncommitted_pages!.length;
      return { name: 'git_convergence', status, details, fix_unavailable_reason: 'no_safe_automatic_fix',
        message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${uncommitted.root} has ${total} uncommitted file(s) including skillpack.json whose declared skills/ bundle closure could not be safely auto-committed (forbidden/unsafe path, incomplete enumeration, or exceeds the ${MAX_COMMIT_PATHS}-file automatic commit bound), so no partial commit command was generated. Review the checkout and commit skillpack.json together with its valid skills/ files using gbrain git commit-push, then push. ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}` };
    }
    const pages = target;
    const push: Action = { argv: ['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', uncommitted.root], consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Publishes the commit just made without moving the checkout, after scanning what the unpublished commits add for secrets.', verify: doctorVerify('git_convergence') };
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${uncommitted.root} is a managed checkout with Git durability on, ${pages.length} tracked file(s) modified under its source root (${pages.slice(0, 5).join(', ')}${pages.length > 5 ? ', ...' : ''}) and no Git effect queued, running or parked, so no effect will commit them (#7091: earlier releases committed no edits to tracked pages when the source root sits below the repository top). Review them and commit them with gbrain git commit-push, then push with the keep-checkout publish. ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { ask_user: true, argv: ['gbrain', 'git', 'commit-push', '--path', uncommitted.root, '-m', 'gbrain: persist canonical memory update', '--', ...pages], consent: [], actor: 'user', requires_exclusive: false,
        why: `These tracked files under a durable managed source root differ from the last commit and no Git effect will commit them; committing writes them to the checkout's history, so the user reviews them first.${stranded.length > 1 ? ` ${stranded.length - 1} other checkout(s) are stranded too, see details.roots (stranded).` : ''}`,
        user_message: `${pages.length} page file(s) in ${uncommitted.root} were edited but never committed (${pages.slice(0, 5).join(', ')}${pages.length > 5 ? ', ...' : ''}), so they are not on the remote. Commit them and push?`,
        verify: doctorVerify('git_convergence'), then: push } };
  }
  if (stranded.length) {
    const first = stranded[0]!;
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${stranded.map(r => r.root).join(', ')} ${stranded.length === 1 ? 'is a managed checkout' : 'are managed checkouts'} with Git durability on and no Git effect queued, running or parked, so no effect will push ${stranded.length === 1 ? 'its' : 'their'} commits; push them with the keep-checkout publish, which merges a moved remote in memory and never moves the checkout. ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { argv: ['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', first.root], consent: [], actor: 'agent', requires_exclusive: false,
        why: `${first.root} has ${first.ahead} commit(s) not on its upstream and no Git effect left to push them (#7089); this publishes the commits already on the branch and commits nothing, refusing with publish_secret_found when what they add looks like a secret. A conflict with the remote is reported with the user's choice as its fix.${stranded.length > 1 ? ` ${stranded.length - 1} other checkout(s) need the same, see details.roots (stranded).` : ''}`,
        verify: doctorVerify('git_convergence') } };
  }
  const diverged = publishable.find(r => r.diverged);
  if (diverged) {
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${diverged.root} is a managed checkout that diverged from its upstream, so gbrain sources refresh refuses (refresh_diverged) until its local commits are published merged with the upstream; details.roots lists each one (sha, author, date, paths). ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { ask_user: true, argv: ['gbrain', 'git', 'commit-push', '--push-only', '--keep-checkout', '--scan-secrets', '--path', diverged.root, '--json'], consent: [], actor: 'user', requires_exclusive: false,
        why: `${diverged.root} holds ${diverged.ahead} commit(s) its upstream lacks while the upstream moved on; this merges the upstream into HEAD in memory, refuses on a conflict, pushes the merge and never moves the checkout, after which gbrain sources refresh fast-forwards. It publishes those commits, so the user reviews them first.`,
        user_message: `${diverged.root} has ${diverged.ahead} local commit(s) that were never pushed (newest ${diverged.unpushed_commits?.[0]?.sha.slice(0, 7) ?? 'unknown'} by ${diverged.unpushed_commits?.[0]?.author ?? 'unknown'}) while its remote moved on. Push them, merged with the remote, so gbrain can bring the checkout up to date?`,
        verify: doctorVerify('git_convergence') } };
  }
  const sparseOrHidden = bad.find(r => r.sparse_checkout || r.skip_worktree_dirty?.length);
  if (sparseOrHidden) {
    const argv = ['git', '-C', sparseOrHidden.root, ...(sparseOrHidden.sparse_checkout ? ['sparse-checkout', 'list'] : ['ls-files', '-v'])];
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${sparseOrHidden.root} ${sparseOrHidden.sparse_checkout ? 'uses Git sparse-checkout, which can hide or refuse commits to files outside the cone' : 'has disk-present files flagged skip-worktree whose edits git status hides'}. Inspect the checkout and move writes to a full canonical checkout (or confirm expanding the sparse cone / clearing skip-worktree flags with the user). ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { actor: 'user', consent: [], requires_exclusive: false, argv,
        why: 'Read-only: inspects the checkout sparse-checkout cone or skip-worktree index flags so you can compare against the canonical source root.',
        user_message: `${sparseOrHidden.root} ${sparseOrHidden.sparse_checkout ? 'is a sparse checkout' : 'has modified files hidden by skip-worktree'}. Run the read-only inspection command shown, then switch writes to the full canonical checkout or confirm updating the checkout rules.`,
        verify: doctorVerify('git_convergence') } };
  }
  const pushFailed = bad.find(r => r.push_log_failure);
  if (pushFailed) {
    return { name: 'git_convergence', status, details,
      message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${pushFailed.root}: the most recent push log entry for branch ${pushFailed.branch} needs attention (${pushFailed.push_log_failure!.detail}). ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}`,
      fix: { actor: 'agent', consent: [], requires_exclusive: false, argv: ['gbrain', 'git', 'commit-push', '--dry-run', '--path', pushFailed.root],
        why: 'Read-only: checks the checkout branch, lock and canonical worktree state before retrying or repairing the failed push.',
        verify: doctorVerify('git_convergence') } };
  }
  return { name: 'git_convergence', status, details,
    message: `Git checkouts have not converged with their upstream: ${lines.join(' | ')}. ${remedy}; this compares with the last fetched upstream and does not fetch.${boundNote}` };
}

/**
 * #5186: `tracked_ownership_marker`, whether a source checkout has an ownership
 * marker (`.gbrain-owner.json`, the reservation beside the root, a staged stamp)
 * in its Git index. Stamping excludes the markers and `sources push` denies
 * them, but neither un-tracks a file already committed, so the fix is
 * `git rm --cached` run by the user. Markers that are merely on disk are fine.
 */
export async function trackedOwnershipMarkerCheck(engine: BrainEngine): Promise<Check | null> {
  const roots = await sourceRoots(engine);
  if (!roots.size) return null;
  const tracked: Array<{ root: string; source_ids: string[]; paths: string[] }> = [];
  let checkouts = 0;
  const seen = new Set<string>();
  const timedOut = new Set<string>();
  for (const [root, ids] of [...roots].slice(0, MAX_ROOTS)) {
    const top = git(root, ['rev-parse', '--show-toplevel'], timedOut)?.trim();
    if (!top || seen.has(top)) continue;
    seen.add(top);
    checkouts++;
    const paths = (git(top, ['ls-files', '-z', '--cached'], timedOut) ?? '').split('\0').filter(path => path && isPhysicalRootMetadata(path.slice(path.lastIndexOf('/') + 1)));
    if (paths.length) tracked.push({ root: top, source_ids: ids, paths });
  }
  const details = { checkouts, tracked, ...(roots.size > MAX_ROOTS ? { not_probed: roots.size - MAX_ROOTS } : {}) };
  const bound = boundReport(timedOut, Math.max(0, roots.size - MAX_ROOTS), roots.size);
  if (!tracked.length && bound) {
    return { name: 'tracked_ownership_marker', status: 'warn', details: { ...details, ...bound.details },
      message: `Tracked ownership markers unknown: ${bound.note}. Run git ls-files in each checkout named here to read its index.` };
  }
  if (!tracked.length) {
    return { name: 'tracked_ownership_marker', status: 'ok', details,
      message: `${checkouts} Git checkout(s) track no ownership marker (markers on disk stay untracked and are denied on push).` };
  }
  const first = tracked[0]!;
  return { name: 'tracked_ownership_marker', status: 'warn', details,
    message: `Ownership marker file(s) are tracked by Git: ${tracked.map(t => `${t.root}: ${t.paths.join(', ')}`).join(' | ')}. `
      + 'They hold this machine\'s claim on the checkout and are not content; gbrain sources push refuses them, and an ignore rule cannot un-track a file already in the index.',
    fix: { argv: ['git', '-C', first.root, 'rm', '--cached', ...first.paths], consent: [], actor: 'user', requires_exclusive: false,
      why: 'Removes the marker from the Git index and the next commit while leaving the file on disk, where gbrain still reads it.',
      user_message: `${first.root} tracks ownership marker file(s) (${first.paths.join(', ')}). Please run the command shown, commit, and push; `
        + `the files stay on disk.${tracked.length > 1 ? ` ${tracked.length - 1} other checkout(s) need the same, see details.tracked.` : ''}`,
      verify: doctorVerify('tracked_ownership_marker') } };
}

async function runGitConvergence(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  const engine = connectedEngine(ctx);
  ctx.progress.heartbeat('git_convergence');
  const check = await gitConvergenceCheck(engine);
  if (check) checks.push(check);
  ctx.progress.heartbeat('tracked_ownership_marker');
  const markers = await trackedOwnershipMarkerCheck(engine);
  if (markers) checks.push(markers);
  return checks;
}

export const gitConvergenceEntry: DoctorEntry = {
  name: 'git_convergence',
  emits: ['git_convergence', 'tracked_ownership_marker'],
  run: runGitConvergence,
};
