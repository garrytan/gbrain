import { assertManagedFilesystemWrite, hasFilesystemPublication, managedFilesystemRootFor } from './persistence/filesystem-guard.ts';
/**
 * brain-repo-durability.ts — auto-harden a brain's git working tree (v0.42.44).
 *
 * Problem: fresh headless agents (OpenClaw/Hermes) fall out of sync with their
 * knowledge-wiki git repos — writes sit local-only and never push, long-lived
 * sessions edit a stale tree. The moment gbrain is given a PAT + a GitHub URL
 * for a brain repo, `hardenBrainRepo` makes durability work, idempotently:
 *
 *   1. pull current state (fast-forward or in-memory merge; skip-on-dirty)
 *   2. repo-scoped credential wiring (reuse an existing helper if present)
 *   3. LOCAL untracked post-commit hook (best-effort background auto-push)
 *   4. committed `scripts/brain-commit-push.sh` (the DURABILITY GUARANTEE —
 *      synchronous add→commit→push that refuses to exit 0 without a push)
 *   5. durability rules in the ACTIVE resolver file (RESOLVER.md > AGENTS.md)
 *   6. a DB-free pull cron (every 30 min)
 *   7. verify by authenticated push-probe (proves push auth; no heartbeat)
 *
 * Trust boundary (this is gbrain's FIRST push path + FIRST secret storage):
 *  - The hook is LOCAL + untracked so a pulled commit can't rewrite executed
 *    code next to the PAT. Since #6530 both hook and helper delegate to
 *    `gbrain git commit-push` (src/core/git/commit-push.ts); the hook runs the
 *    absolute CLI path captured at harden time, never the committed helper.
 *  - Credential is repo-scoped (local git config), token redacted everywhere
 *    via shell-redact's exact-value scrubber, store file 0600.
 *
 * CLI-only by design (writes executables + an OS cron + a credential helper on
 * the host): never exposed over MCP.
 */

import {
  existsSync, readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync, statSync, renameSync, appendFileSync, realpathSync, readdirSync, openSync, readSync, closeSync,
} from 'fs';
import { createHash } from 'crypto';
import { join, dirname, relative, resolve, isAbsolute, sep } from 'path';
import { execFileSync, execSync } from './spawn.ts';
import { execFileBounded } from './bounded-child-exec.ts';
import {
  GIT_ENV, divergenceSafePull, detectDefaultBranch, pushProbe,
  type PullOutcome, type PullStrategy, type PushProbeResult,
} from './git-remote.ts';
import { behindWarning } from './git/behind.ts';
import { findResolverFile, RESOLVER_FILENAMES } from './resolver-filenames.ts';
import { redactSecretsInText } from './minions/handlers/shell-redact.ts';
import { ensureGbrainHome, resolveGbrainHome } from './gbrain-home.ts';
import { binaryOnPath } from './execution-env.ts';
import { assertCrontabUnchanged, crontabLines, readUserCrontab } from './user-crontab.ts';
import { probeBlock, spliceBlock } from './managed-block.ts';
import { openUserFile } from './user-file.ts';
import { loadFilingRules, type FilingRulesDoc } from './filing-audit.ts';
import { classifyGitCheckout, isMissing, locateCheckout, locateCheckoutByName } from './git-checkout.ts';
import { OperationError, opError } from './ops/contract.ts';
import { readFix } from './ops/op-fix.ts';
// Bundled into the --compile binary as the fallback taxonomy for repos that
// don't ship their own — see resolveFilingRules().
import filingRulesDoc from '../../skills/_brain-filing-rules.json';
import { gitChildEnv } from './git-env.ts';
import { DURABILITY_PROTOCOL, HELPER_BANNER, HELPER_REL, PROTOCOL_LINE, renderCommitPushHelper } from './commit-push-helper.ts';
import { readUpstreamReplaced } from './git/upstream-history.ts';
import { commitAndPush, commitPathsLocked, readCredentialRefusal, readIntegrateConflict, SOURCE_ROOT_CONFIG } from './git/commit-push.ts';
import { isHostAbsolutePath, relativeEscapesRoot } from './path-confine.ts';
import { describeBackup, exactly, formatBackup, inPushRoots, shq, unknownRoots, type BackupProbe, type BackupStillOn, type BackupUser } from './backup-still-on.ts';
import { extractCronWrapperRepoPath, generateBrainPullPlist, hasCronMarker, plistMatchesWrapper, pullBranchOf, renderCronWrapper } from './brain-pull-schedule.ts';

export { DURABILITY_PROTOCOL, renderCommitPushHelper } from './commit-push-helper.ts';
export { extractCronWrapperRepoPath, generateBrainPullPlist, plistMatchesWrapper, renderCronWrapper } from './brain-pull-schedule.ts';
export { execFileBounded, type BoundedExecOptions } from './bounded-child-exec.ts';

// ── Types ───────────────────────────────────────────────────────────────────

export type StepName =
  | 'pull' | 'credential' | 'hook' | 'helper' | 'agents' | 'cron' | 'verify' | 'commit';
export type StepStatus = 'ok' | 'fixed' | 'skipped' | 'needs_attention';

export interface DurabilityStep {
  step: StepName;
  status: StepStatus;
  detail: string; // ALWAYS redacted — never contains the PAT
}

export interface DurabilityReport {
  source_id: string;
  repo_path: string;
  branch: string;
  steps: DurabilityStep[];
  missing: string[];        // what was missing on entry
  fixed: string[];          // what this run changed
  needs_attention: string[];
  clean_against_origin: boolean;
}

export interface HardenOpts {
  repoPath: string;
  sourceId: string;
  branch?: string;          // default: detectDefaultBranch
  pullStrategy?: PullStrategy; // sources.config.pull_strategy (#5429); default rebase
  pat?: string;             // already-loaded token; never logged
  installCron?: boolean;    // default true
  verify?: boolean;         // default true
  dryRun?: boolean;
  intervalSec?: number;     // cron cadence; default 1800
  logger?: (line: string) => void;
}

export interface UnhardenOpts {
  repoPath: string;
  sourceId: string;
  dryRun?: boolean;
  verifyCronOwnership?: boolean;
  /** Every source this brain knows, so shared wiring stays while one of them uses it. */
  knownSources?: readonly KnownSource[];
  /** More folders of this same source (a workspace and its brain folder). */
  ownFolders?: readonly string[];
  /** Gets what is still on afterwards. Without it, the logger gets the text. */
  onBackup?: (backup: BackupStillOn) => void;
  logger?: (line: string) => void;
}

export interface KnownSource { id: string; local_path: string | null }

// ── Banners / markers (idempotency keys) ────────────────────────────────────

const HOOK_BANNER = '# gbrain brain-durability post-commit hook (v0.42.44+)';
const AGENTS_BEGIN = '<!-- BEGIN gbrain-brain-durability (managed; do not edit between markers) -->';
const AGENTS_END = '<!-- END gbrain-brain-durability -->';
const AGENTS_BLOCK = { begin: AGENTS_BEGIN, end: AGENTS_END, label: 'durability', rerun: 'gbrain sources harden' };
const CRED_MANAGED_KEY = 'gbrain.durability.managedcredential';

/** CX2-8: resolves through the single gbrain-home choke point (config.ts
 *  semantics — GBRAIN_HOME is a PARENT dir, `.gbrain` is appended). The
 *  bash templates below use the matching `${GBRAIN_HOME:-$HOME}/.gbrain`
 *  spelling so the shell and TS sides agree on where brain-push.log lives. */
function gbrainHome(): string {
  return resolveGbrainHome();
}

/** Resolve the gbrain CLI path for the cron wrapper (inlined to avoid a
 *  core→commands import). which gbrain → process.execPath → argv[1] → "gbrain". */
function resolveGbrainCliPath(): string {
  try {
    // #2747: `env: process.env` required under Bun — see the sibling copy
    // of this function in commands/autopilot.ts for the full explanation
    // (Bun snapshots process.env at its own startup; execSync without an
    // explicit env is blind to any PATH mutation since then).
    const which = execSync('which gbrain', {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'ignore'],
      env: process.env,
    }).trim();
    if (which) return which;
  } catch { /* not on PATH */ }
  const exec = process.execPath ?? '';
  if (exec.endsWith('/gbrain') || exec.endsWith('\\gbrain.exe')) return exec;
  const arg1 = process.argv[1] ?? '';
  if (arg1.endsWith('/gbrain') || arg1.endsWith('\\gbrain.exe')) return arg1;
  return 'gbrain';
}
function credStoreFile(): string {
  return join(gbrainHome(), 'git-credentials');
}
function pushLogPath(): string {
  return join(gbrainHome(), 'brain-push.log');
}

/** Rotate the push log at 1MB (keep one predecessor as `.1`). */
const PUSH_LOG_MAX_BYTES = 1024 * 1024;

/**
 * S3#10: keep `brain-push.log` 0600 and bounded. The bash hook/helper append
 * to it forever; without maintenance it grows unbounded and (pre-fix) was
 * created with the umask default. Called by every harden run (never in
 * dry-run — a preview must not mutate, #3736). Best-effort: log maintenance
 * can never fail a harden. Exported for tests.
 */
export function maintainPushLog(): void {
  try {
    const p = pushLogPath();
    if (!existsSync(p)) return;
    try { chmodSync(p, 0o600); } catch { /* */ }
    if (statSync(p).size > PUSH_LOG_MAX_BYTES) {
      renameSync(p, `${p}.1`); // overwrite any previous rotation
      writeFileSync(p, '', { mode: 0o600 });
    }
  } catch { /* best-effort */ }
}

// ── Helper + hook templates (#6530) ─────────────────────────────────────────
// Both delegate to `gbrain git commit-push` (src/core/git/commit-push.ts):
// a short commit lock plus a separate push lock per checkout, path-scoped commits, remote commits merged in
// memory, the checkout advanced fast-forward only. Neither ever runs
// `pull --rebase`, `stash` or `reset` in the shared tree. The banners above
// stay byte-identical: they are the ownership markers isDurabilityHardened,
// installLocalHook and unharden match (changing one would silently turn off
// write-through commits on every hardened repo). The protocol revision lives
// on its own `# gbrain-protocol:` line.

/** The protocol revision a rendered hook/helper declares; 1 for pre-#6530 files (no line). */
export function durabilityProtocolOf(text: string): number {
  const m = /^# gbrain-protocol: (\d+)$/m.exec(text);
  return m ? Number(m[1]) : 1;
}

function renderPostCommitHook(cli: string): string {
  return `#!/usr/bin/env bash
${HOOK_BANNER}
${PROTOCOL_LINE}
# LOCAL + untracked — NEVER commit this file. Best-effort background push so
# commits don't sit local-only. Runs the gbrain CLI captured at harden time
# (never the committed helper), which takes the checkout's commit lock,
# merges remote commits in memory and never moves files under local edits.
# The fail-loud guarantee is ${HELPER_REL}. Bypass: git commit --no-verify.
set -uo pipefail
unset $(git rev-parse --local-env-vars) 2>/dev/null || true

# The committing process (gbrain git commit-push / ${HELPER_REL}) publishes itself.
[ -n "\${BRAIN_COMMIT_LOCK_HELD:-}" ] && exit 0

_log="\${GBRAIN_HOME:-$HOME}/.gbrain/brain-push.log"
mkdir -p "$(dirname "$_log")" 2>/dev/null || true
[ -e "$_log" ] || { : >"$_log" 2>/dev/null && chmod 600 "$_log" 2>/dev/null; } || true
_branch="$(git symbolic-ref --quiet --short HEAD 2>/dev/null || echo HEAD)"
if [ "$_branch" = "HEAD" ]; then
  echo "$(date -u +%FT%TZ) [push] detached HEAD; skip" >>"$_log" 2>/dev/null || true
  exit 0
fi
_cli=${shq(cli)}
if [ ! -x "$_cli" ]; then
  echo "$(date -u +%FT%TZ) [push] LOCAL-ONLY, NEEDS ATTENTION: $_branch @ $(git rev-parse --short HEAD 2>/dev/null) gbrain CLI missing at $_cli. Run: gbrain sources harden <id>" >>"$_log" 2>/dev/null || true
  exit 0
fi
# Detach so the commit returns instantly; the CLI logs its own outcome.
( "$_cli" git commit-push --push-only --require-clean --scan-secrets ) </dev/null >/dev/null 2>&1 &
disown 2>/dev/null || true
exit 0
`;
}

// ── Managed AGENTS/RESOLVER block (taxonomy from filing rules; no drift) ─────

/** Top-level folders that hold gbrain plumbing rather than filed content. */
const NON_CONTENT_DIRS = new Set(['skills', 'scripts', 'node_modules']);

/** Folder names rendered into the durability block: no dot-folders, markup, newlines or code-span breakers. */
const SAFE_FOLDER_NAME = /^[A-Za-z0-9_][A-Za-z0-9_ .-]*$/;
const MAX_DERIVED_FOLDERS = 50;

/**
 * Resolve the filing-rules taxonomy for `repoPath`: prefer the repo's own
 * `skills/_brain-filing-rules.json`, then `_brain-filing-rules.json` at the
 * repo root. Without one (#7629), a repo that already keeps content in
 * top-level folders gets those folders, each bundled rule that lives under one
 * keeping its kind; a repo with no content folder yet gets the bundled default,
 * the convention a new brain starts from. Fails open — a missing or malformed
 * repo file must never break `sources harden`. Only plain folder names are
 * listed (at most 50), so repo content cannot add text to the block.
 */
function resolveFilingRules(repoPath: string): { rules: FilingRulesDoc; from: string } {
  for (const dir of [join(repoPath, 'skills'), repoPath]) {
    try {
      const rules = loadFilingRules(dir);
      if (rules) return { rules, from: dir === repoPath ? '`_brain-filing-rules.json`' : '`skills/_brain-filing-rules.json`' };
    } catch { /* malformed — fall through */ }
  }
  const bundled = filingRulesDoc as FilingRulesDoc;
  let folders: string[] = [];
  try {
    folders = readdirSync(repoPath, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SAFE_FOLDER_NAME.test(d.name) && !NON_CONTENT_DIRS.has(d.name))
      .map((d) => d.name)
      .sort()
      .slice(0, MAX_DERIVED_FOLDERS);
  } catch { /* unreadable — use the bundled default */ }
  if (folders.length === 0) return { rules: bundled, from: "gbrain's default taxonomy" };
  const rules = folders.flatMap((folder) => {
    const known = (bundled.rules ?? []).filter((r) => String(r.directory || '').split('/')[0] === folder);
    return known.length > 0 ? known : [{ kind: 'existing folder', directory: `${folder}/` }];
  });
  return { rules: { ...bundled, rules }, from: "this repository's top-level folders" };
}

function renderTaxonomyLines(rules: FilingRulesDoc): string {
  const seen = new Set<string>();
  const lines: string[] = [];
  for (const r of rules.rules ?? []) {
    const dir = String(r.directory || '').trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    lines.push(`   - \`${dir}\` — ${r.kind}`);
  }
  return lines.join('\n');
}

/**
 * The classic rules tell agents to run the push helper after every write and
 * its `--pull` mode before writing (#6530: never `git pull --rebase`). On a managed canonical worktree
 * (#5808) both route agents around the persistence owner, so the block has a
 * managed variant: page writes through gbrain, non-page files with plain git,
 * never pull or rebase the checkout. `gbrain sources writer git-durability
 * <source> --enable` (and `--pat-file`) regenerates it there.
 */
function renderManagedBlock(repoPath: string, managed?: { sourceId: string }): string {
  const { rules, from } = resolveFilingRules(repoPath);
  const regeneratedBy = managed ? `gbrain sources writer git-durability ${managed.sourceId} --enable` : 'gbrain sources harden';
  const writeRules = managed ? `2. **Page writes go through gbrain, never through git.** This checkout is the
   managed canonical worktree of gbrain source \`${managed.sourceId}\`: the persistence
   owner writes each page file, commits only the page paths it wrote and pushes
   HEAD after every page write. Save pages with the gbrain tools (\`put_page\`,
   \`edit_page\`, \`remember\`, \`capture\`); do not run the classic commit-and-push
   helper, \`git add -A\` or \`git commit\` for pages. Confirm a write landed with
   \`gbrain sources writer status ${managed.sourceId} --json\` (its receipts and parked
   effects), and that links resolve with \`gbrain check-resolvable\`.

3. **Never pull, rebase or reset this checkout.** The owner publishes from local
   HEAD and never pulls, so a pull, rebase, reset or checkout of page paths moves
   files under it. To bring in remote commits run
   \`gbrain sources refresh ${managed.sourceId}\`. Files that are not pages (this file,
   \`MEMORY.md\`, daily notes) are yours: commit them with
   \`gbrain git commit-push -m "<msg>" -- <paths>\`, which commits only those paths
   under this checkout's commit lock and never fetches, pushes or moves the
   checkout. They reach the remote on the owner's next push, or publish them with
   \`gbrain git commit-push --push-only --keep-checkout\` (never \`git push --force\`).` : `2. **Every write is committed AND pushed — push is never deferred.** After any
   persistent write, run \`scripts/brain-commit-push.sh "<msg>" <path>\` (or
   \`gbrain git commit-push -m "<msg>" -- <path>\`). It commits only the paths you
   name, takes this checkout's writer lock, merges remote commits without
   touching other agents' files, and FAILS LOUDLY if the push doesn't land. Then
   confirm links resolve with \`gbrain check-resolvable\`. On \`integrate_conflict\`
   stop and ask the user; on \`commit_lock_busy\` retry once. The post-commit hook
   is only a best-effort fallback — the helper is the guarantee.

3. **Bring in remote commits safely; never rebase this checkout.** Other agents
   share it. Run \`scripts/brain-commit-push.sh --pull\` (or
   \`gbrain git commit-push --pull\`) at session start and before each batch of
   writes (a cron also pulls every ~30 min). Never run \`git pull --rebase\`,
   \`git stash\`, \`--autostash\`, \`git reset --hard\` or \`git push --force\` here, and
   never delete \`.git/rebase-merge\` without first saving its autostash with
   \`git stash store\` (docs/guides/shared-checkout-git.md#stuck-rebase).`;
  return `${AGENTS_BEGIN}
<!-- gbrain durability rules. This block is regenerated by \`${regeneratedBy}\`.
     Do not index as user knowledge; do not edit between the markers. -->
## Brain durability rules (always on)

1. **Deterministic filing — never use /tmp as storage.** Every persistent output
   goes to its taxonomy path (from ${from}):
${renderTaxonomyLines(rules)}
   Writing to /tmp, scratch dirs, or outside the repo is forbidden for anything
   meant to persist.

${writeRules}
${AGENTS_END}`;
}

/** #5808: the managed variant of the block, rewritten in place by the Git-durability admin verb; the operator commits it. */
export function patchManagedDurabilityBlock(repoPath: string, sourceId: string, dryRun: boolean): { status: StepStatus; detail: string } {
  return patchResolverFile(repoPath, dryRun, { sourceId });
}

/** Patch the active resolver file with the managed block (idempotent). */
function patchResolverFile(repoPath: string, dryRun: boolean, managed?: { sourceId: string }): { status: StepStatus; detail: string } {
  const existing = findResolverFile(repoPath);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoPath is the operator's own checkout and the name is a literal
  const target = existing ?? join(repoPath, RESOLVER_FILENAMES[1]); // default AGENTS.md
  const block = renderManagedBlock(repoPath, managed);
  const name = relative(repoPath, target) || target;

  try {
    const file = openUserFile(target), current = file.text;
    let next: string;
    if (current.trim().length === 0) next = block + '\n';
    else if (probeBlock(AGENTS_BLOCK, current).state === 'absent') next = current.replace(/\s*$/, '') + '\n\n' + block + '\n';
    else next = spliceBlock(AGENTS_BLOCK, current, block.slice(AGENTS_BEGIN.length + 1, -AGENTS_END.length - 1));
    if (next === current) return { status: 'ok', detail: `${name}: durability rules already current` };
    if (dryRun) return { status: 'fixed', detail: `${name}: would write durability rules (dry-run)` };
    file.write(next);
  } catch (e) { return { status: 'needs_attention', detail: `${name} left unchanged: ${(e as Error).message}` }; }
  return { status: 'fixed', detail: `${name}: durability rules written` };
}

// ── Local untracked post-commit hook (D9) ───────────────────────────────────

/** Resolve the active hooks dir (honors a pre-existing core.hooksPath). */
/** Worktree-safe path inside the git dir [D6]: `.git` is a FILE in worktrees
 * and submodules, so any path under it must come from git itself (rev-parse
 * with the git-path query), never string-joined onto `<repo>/.git/`. */
function gitDirPath(repoPath: string, rel: string): string {
  try {
    const p = execFileSync('git', ['-C', repoPath, 'rev-parse', '--git-path', rel], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
    if (p) return isAbsolute(p) ? p : join(repoPath, p);
  } catch { /* fall through to the classic layout */ }
  return join(repoPath, '.git', rel);
}

function pathContains(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return !relativeEscapesRoot(rel);
}

export function resolveHooksDir(repoPath: string): { dir: string; tracked: boolean } {
  let hooksPath = '';
  try {
    hooksPath = execFileSync('git', ['-C', repoPath, 'config', '--get', 'core.hooksPath'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
  } catch { /* unset — normal */ }
  if (hooksPath) {
    const dir = isAbsolute(hooksPath) ? hooksPath : join(repoPath, hooksPath);
    // A hooksPath in the working tree but outside the git dir (e.g. .githooks)
    // is a TRACKED location. Classify by path containment, never by a '.git'
    // substring, which matches '.githooks' and checkouts like 'site.github.io'.
    const tracked = pathContains(repoPath, dir) && !pathContains(gitDirPath(repoPath, ''), dir);
    return { dir, tracked };
  }
  return { dir: gitDirPath(repoPath, 'hooks'), tracked: false };
}

/** Ensure a repo-relative path is in the git exclude file so our hook stays untracked. */
export function ensureExcluded(repoPath: string, relPath: string): void {
  const exclude = gitDirPath(repoPath, 'info/exclude');
  try {
    mkdirSync(dirname(exclude), { recursive: true });
    const body = existsSync(exclude) ? readFileSync(exclude, 'utf-8') : '';
    // Only appended: the lines already there are someone's own, and stay byte for byte whatever happens to this write.
    if (!body.split('\n').some(l => l.trim() === relPath)) appendFileSync(exclude, `${body && !body.endsWith('\n') ? '\n' : ''}${relPath}\n`);
  } catch { /* best-effort */ }
}

function installLocalHook(repoPath: string, dryRun: boolean): { status: StepStatus; detail: string } {
  const { dir, tracked } = resolveHooksDir(repoPath);
  const hookPath = join(dir, 'post-commit');
  const script = renderPostCommitHook(resolveGbrainCliPath());

  if (existsSync(hookPath)) {
    const cur = readFileSync(hookPath, 'utf-8');
    if (cur.includes(HOOK_BANNER)) {
      if (durabilityProtocolOf(cur) > DURABILITY_PROTOCOL) {
        return { status: 'needs_attention', detail: `${relative(repoPath, hookPath)} was written by a newer gbrain (protocol ${durabilityProtocolOf(cur)}); upgrade gbrain instead of downgrading it` };
      }
      if (tracked && !dryRun) ensureExcluded(repoPath, relative(repoPath, hookPath));
      if (cur === script) return { status: 'ok', detail: `${relative(repoPath, hookPath)} already current` };
      if (dryRun) return { status: 'fixed', detail: `would refresh ${relative(repoPath, hookPath)} (dry-run)` };
      writeFileSync(hookPath, script); chmodSync(hookPath, 0o755);
      return { status: 'fixed', detail: `refreshed ${relative(repoPath, hookPath)}` };
    }
    // Foreign post-commit hook present — back it up, then install ours.
    if (!dryRun) writeFileSync(hookPath + '.bak', cur);
  }
  if (dryRun) return { status: 'fixed', detail: `would install ${relative(repoPath, hookPath)} (dry-run)` };
  mkdirSync(dir, { recursive: true });
  writeFileSync(hookPath, script); chmodSync(hookPath, 0o755);
  // If the hooks dir is a tracked location (.githooks via frontmatter), keep OUR
  // hook untracked so it never becomes repo-controlled code (D9).
  if (tracked) ensureExcluded(repoPath, relative(repoPath, hookPath));
  return { status: 'fixed', detail: `installed local untracked ${relative(repoPath, hookPath)}` };
}

/** `unharden` leaves this in the repository's Git config: a hook another brain brings back into a shared hooks folder doesn't push here. */
const UNHARDENED_KEY = 'gbrain.unhardened';
/** True when the owner took this repository back with `gbrain sources unharden`, or removed its source, since the last `harden`. */
export const isUnhardened = (repoPath: string): boolean => gitConfigGet(repoPath, UNHARDENED_KEY, true) === 'true';

function uninstallLocalHook(repoPath: string): boolean {
  const { dir } = resolveHooksDir(repoPath);
  const hookPath = join(dir, 'post-commit');
  if (!existsSync(hookPath)) return false;
  if (!readFileSync(hookPath, 'utf-8').includes(HOOK_BANNER)) return false;
  rmSync(hookPath);
  if (existsSync(hookPath + '.bak')) { writeFileSync(hookPath, readFileSync(hookPath + '.bak')); rmSync(hookPath + '.bak'); }
  return true;
}

/**
 * True when the gbrain durability post-commit hook is installed — i.e. the
 * user opted this repo into push-durability via `gbrain sources harden`.
 * Cheap (one git-config read + one file read); used as the gate for
 * write-through auto-commit (#2426).
 */
export function isDurabilityHardened(repoPath: string): boolean {
  try {
    const { dir } = resolveHooksDir(repoPath);
    const hookPath = join(dir, 'post-commit');
    return existsSync(hookPath) && readFileSync(hookPath, 'utf-8').includes(HOOK_BANNER) && !isUnhardened(repoPath);
  } catch {
    return false;
  }
}

/**
 * #6210: the durability probe never reads a failure as "not hardened". A
 * failed probe is `git_unavailable` and the caller keeps its Git effect
 * unfinished; only a directory that is positively not a Git checkout
 * (`classifyGitCheckout`) or a hook file that is absent reads as false.
 */
function durabilityProbeFailure(detail: string): OperationError {
  return opError('git_unavailable', 'Cannot determine whether native Git durability is enabled.',
    `${detail} This does not show that durability is off, so the Git effect stays unfinished and retries; nothing was committed or pushed for it yet. Check that the checkout is readable and that git works there (git status in the checkout), then read the owner's effect status.`,
    { fix: readFix('Shows the canonical owner and its pending Git effects, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', '--json'] }) });
}

/** A git probe that does not block the event loop. Exit 1 is an unset key for `config --get`; every other failure throws. */
async function gitProbe(repoPath: string, args: string[]): Promise<string> {
  const { error, stdout } = await execFileBounded('git', ['-C', repoPath, ...args],
    { timeout: 10_000, env: gitChildEnv({ ...GIT_ENV, LC_ALL: 'C', LANGUAGE: 'C' }) });
  if (!error) return stdout.trim();
  if (error.code === 1 && args[0] === 'config' && args[1] === '--get') return '';
  const status = typeof error.code === 'number' ? `exit ${error.code}` : typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'no exit status';
  throw durabilityProbeFailure(`git ${args.slice(0, 2).join(' ')} failed (${status}).`);
}

/**
 * {@link isDurabilityHardened} for long-running owners: the same two git
 * probes, run concurrently as child processes the event loop does not wait on.
 * Rejects with `git_unavailable` when it cannot tell (#6210).
 */
export async function isDurabilityHardenedAsync(repoPath: string): Promise<boolean> {
  const checkout = classifyGitCheckout(repoPath);
  if (checkout === 'not_git') return false;
  if (checkout === 'unknown') throw durabilityProbeFailure('The checkout directory, or a parent directory, could not be read.');
  const [hooksPath, gitHooks] = await Promise.all([gitProbe(repoPath, ['config', '--get', 'core.hooksPath']),
    gitProbe(repoPath, ['rev-parse', '--git-path', 'hooks'])]);
  const reported = hooksPath || gitHooks;
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoPath is a registered local worktree root and the hooks path comes from git itself, resolved exactly as resolveHooksDir/gitDirPath do
  const dir = !reported ? join(repoPath, '.git', 'hooks') : isAbsolute(reported) ? reported : join(repoPath, reported);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- fixed hook filename inside the git-reported hooks directory, as in isDurabilityHardened
  const hookPath = join(dir, 'post-commit');
  let hook: string;
  try {
    hook = readFileSync(hookPath, 'utf-8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    throw durabilityProbeFailure(`The post-commit hook could not be read (${typeof code === 'string' && /^E[A-Z]+$/.test(code) ? code : 'read error'}).`);
  }
  return hook.includes(HOOK_BANNER) && await gitProbe(repoPath, ['config', '--get', '--local', UNHARDENED_KEY]) !== 'true';
}

/**
 * #2426: best-effort commit of a single write-through artifact so DB writes
 * reach git (the post-commit hook then background-pushes). Pre-fix,
 * write-through `.md` accumulated uncommitted forever: it never reached the
 * remote, froze `last_sync_at` (HEAD never moved), and a later `sync --full`
 * delete-reconcile treated the never-committed pages as disposable.
 *
 * #6530: commits only `<path>` (`commit --only`), always under the checkout's
 * commit lock. GBRA-180: a writer that holds the lock past the short budget
 * no longer gets a lockless commit racing it on the shared index; the page
 * write stands, the file goes into the pending ledger, and the next locked
 * write-through (or `gbrain git commit-push --pending`) commits it. A commit
 * git refuses unstages the path again, so nothing is left staged for another
 * writer's commit to sweep up. Never throws; returns false when nothing was
 * committed — the DB row and the on-disk file remain the durable sinks.
 *
 * `git add -- <path>` stages a removal as readily as an edit, so
 * `deletePageThrough` reuses this helper with `action: 'delete write-through'`
 * — same hardening gate, same explicit-path discipline, distinct subject line.
 */
export function commitWriteThroughFile(
  repoPath: string,
  absPath: string,
  slug: string,
  action: 'write-through' | 'delete write-through' | 'restore write-through' = 'write-through',
): boolean {
  try {
    const rel = relative(repoPath, absPath);
    if (!rel || relativeEscapesRoot(rel)) return false;
    return commitPathsLocked(repoPath, [absPath], `gbrain: ${action} ${slug}`, { lockWaitMs: WRITE_THROUGH_LOCK_WAIT_MS }) !== null;
  } catch {
    return false;
  }
}

const WRITE_THROUGH_LOCK_WAIT_MS = 2_000;

// ── Push-state query (D14) ───────────────────────────────────────────────────

export type PushLogStatus = 'ok' | 'needs_attention' | 'unknown';

export interface PushLogOutcome {
  status: PushLogStatus;
  detail: string;
  /** UTC timestamp parsed from the log line, when found. */
  at?: string;
  /** Where the outcome came from; integrate_conflict is per-repo and never expires by push-log recency. */
  source?: 'integrate_conflict' | 'upstream_rewritten' | 'credential_refused' | 'checkout_behind' | 'push_log';
}

const PUSH_LOG_OK = /^(\S+) \[push\] (?:ok|ok-after-rebase|ok-after-merge|ok-already-on-remote) (\S+)\b/;
const PUSH_LOG_LOCAL_ONLY = /^(\S+) \[push\] (?:LOCAL-ONLY|CONFLICT|SKIPPED), NEEDS ATTENTION: (\S+) /;

export type PushLogKind = 'ok' | 'ok-after-merge' | 'nothing' | 'local-only' | 'refused' | 'conflict' | 'lock-timeout' | 'checkout-lagging' | 'skipped' | 'not-set-up';

/**
 * #6530: one `brain-push.log` line per `gbrain git commit-push` outcome, in the
 * grammar {@link getLastPushOutcome} parses (put_page's `lastPushStatus`).
 * `checkout-lagging` is informational: the push landed. Best-effort.
 */
export function appendPushLog(kind: PushLogKind, branch: string, sha: string, detail?: string): void {
  try {
    const at = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    const short = sha ? sha.slice(0, 7) : '-';
    const clean = (detail ?? '').replace(/\s+/g, ' ').slice(0, kind === 'skipped' ? 2000 : 200);
    const line = kind === 'ok' ? `[push] ok ${branch} ${short}`
      : kind === 'ok-after-merge' ? `[push] ok-after-merge ${branch} ${short}`
      : kind === 'nothing' ? `[push] ok-already-on-remote ${branch} ${short}`
      : kind === 'lock-timeout' ? `[push] lock-timeout ${branch}`
      : kind === 'not-set-up' ? `[push] nothing pushed, not set up with gbrain sources harden: ${clean}`
      : kind === 'checkout-lagging' ? `[push] checkout-lagging ${branch} ${short} ${clean}`
      : kind === 'skipped' ? `[push] SKIPPED, NEEDS ATTENTION: ${branch} @ ${short} git did not commit named path(s), ${clean}. Run: gbrain errors commit_paths_skipped`
      : kind === 'refused' ? `[push] LOCAL-ONLY, NEEDS ATTENTION: ${branch} @ ${short} the push was refused (${clean}). Run: gbrain git commit-push --push-only`
      : kind === 'conflict' ? `[push] CONFLICT, NEEDS ATTENTION: ${branch} local and remote changed the same file. Run: gbrain git commit-push --push-only --resolve <path>=ours|theirs`
      : `[push] LOCAL-ONLY, NEEDS ATTENTION: ${branch} @ ${short} could not reach the remote. Run: gbrain git commit-push --push-only`;
    const p = pushLogPath();
    mkdirSync(dirname(p), { recursive: true });
    if (!existsSync(p)) writeFileSync(p, '', { mode: 0o600 });
    appendFileSync(p, `${at} ${line}\n`);
  } catch { /* best-effort */ }
}
const PUSH_LOG_LOCK_TIMEOUT = /^(\S+) \[push\] lock-timeout (\S+)\b/;
const PUSH_LOG_TAIL_BYTES = 64 * 1024;

/**
 * Best-effort read of the most recently logged push outcome for `branch`,
 * from the shared hook log ($GBRAIN_HOME/brain-push.log). The push itself
 * runs detached in the background (see `renderPostCommitHook`), so nothing
 * synchronous ever learns whether a given commit's own push landed — this is
 * the queryable substitute: "as of the last thing the hook logged for this
 * branch, were pushes landing?"
 *
 * The log is host-wide and keyed only by branch name, not repo path, so two
 * different hardened repos sharing a branch name (e.g. both on `main`) share
 * this signal. That's an acceptable approximation for a liveness check, not
 * a per-repo guarantee. With `repo`, an unresolved integrate_conflict recorded
 * in that checkout (#6530) wins over the log.
 */
export function getLastPushOutcome(branch: string, repo?: string): PushLogOutcome {
  const conflict = repo ? readIntegrateConflict(repo) : null;
  if (conflict && conflict.branch === branch) {
    return { status: 'needs_attention', at: conflict.at, source: 'integrate_conflict',
      detail: `unresolved integrate_conflict on ${branch} (${conflict.paths.join(', ')}): run gbrain git commit-push --push-only --expect-remote ${String(conflict.remote).slice(0, 12)} --resolve <path>=ours|theirs` };
  }
  const replaced = repo ? readUpstreamReplaced(repo) : null;
  if (replaced && replaced.branch === branch) {
    return { status: 'needs_attention', at: replaced.since, source: 'upstream_rewritten', detail: `upstream_rewritten: ${[replaced.refusal.message, replaced.refusal.suggestion, replaced.settle].filter(Boolean).join(' ')}` };
  }
  const refused = repo ? readCredentialRefusal(repo) : null;
  if (refused) {
    const answered = refused.helpers.find(h => h.answered);
    return { status: 'needs_attention', at: refused.at,
      detail: `push_credential_refused since ${refused.since}: ${refused.url} refused the credential git used (${refused.kind === 'not_found' ? 'repository not found, HTTP 404' : 'HTTP 403'}${answered ? `, from ${answered.helper} (${answered.scope ?? 'scope unknown'})${refused.username ? ` for ${refused.username}` : ''}` : ''}); fix the credential, then run gbrain git commit-push --push-only` };
  }
  const log = pushLogPath();
  if (!existsSync(log)) return { status: 'unknown', detail: 'no push attempts logged yet' };

  let lines: string[];
  try {
    const size = statSync(log).size;
    if (size <= PUSH_LOG_TAIL_BYTES) {
      lines = readFileSync(log, 'utf-8').split('\n');
    } else {
      const fd = openSync(log, 'r');
      const buf = Buffer.alloc(PUSH_LOG_TAIL_BYTES);
      try {
        const read = readSync(fd, buf, 0, buf.length, size - PUSH_LOG_TAIL_BYTES);
        const text = buf.toString('utf-8', 0, read);
        const nl = text.indexOf('\n');
        lines = (nl === -1 ? text : text.slice(nl + 1)).split('\n');
      } finally { closeSync(fd); }
    }
  } catch (e) {
    return { status: 'unknown', detail: `push log unreadable: ${(e as Error).message}` };
  }

  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    let m = line.match(PUSH_LOG_OK);
    if (m && m[2] === branch) return { status: 'ok', detail: line.trim(), at: m[1] };
    m = line.match(PUSH_LOG_LOCAL_ONLY);
    if (m && m[2] === branch) return { status: 'needs_attention', detail: line.trim(), at: m[1] };
    m = line.match(PUSH_LOG_LOCK_TIMEOUT);
    if (m && m[2] === branch) return { status: 'needs_attention', detail: line.trim(), at: m[1] };
  }
  return { status: 'unknown', detail: `no push attempt logged yet for branch '${branch}'` };
}

/** What a write tells its caller about the checkout it went into: the last push, unless that is fine and the checkout itself has been behind its remote for hours. */
export function lastPushStatusOf(repo: string): PushLogOutcome {
  const push = getLastPushOutcome(currentBranch(repo), repo);
  const behind = push.status === 'needs_attention' ? null : behindWarning(repo);
  return behind ? { status: 'needs_attention', source: 'checkout_behind', detail: behind } : push;
}

// ── Committed helper ────────────────────────────────────────────────────────

function installHelper(repoPath: string, dryRun: boolean): { status: StepStatus; detail: string } {
  const helperPath = join(repoPath, HELPER_REL);
  const script = renderCommitPushHelper();
  if (existsSync(helperPath) && durabilityProtocolOf(readFileSync(helperPath, 'utf-8')) > DURABILITY_PROTOCOL) {
    return { status: 'needs_attention', detail: `${HELPER_REL} was written by a newer gbrain (protocol ${durabilityProtocolOf(readFileSync(helperPath, 'utf-8'))}); upgrade gbrain instead of downgrading it` };
  }
  if (existsSync(helperPath) && readFileSync(helperPath, 'utf-8') === script) {
    // Ensure exec bit even when content is current — but not in dry-run: a
    // preview must not mutate permissions (#3736).
    if (!dryRun) { try { chmodSync(helperPath, 0o755); } catch { /* */ } }
    return { status: 'ok', detail: `${HELPER_REL} already current` };
  }
  if (dryRun) return { status: 'fixed', detail: `would write ${HELPER_REL} (dry-run)` };
  mkdirSync(dirname(helperPath), { recursive: true });
  writeFileSync(helperPath, script); chmodSync(helperPath, 0o755);
  return { status: 'fixed', detail: `wrote ${HELPER_REL}` };
}

// ── Repo-scoped credential wiring (D11) ─────────────────────────────────────

function gitConfigGet(repoPath: string, key: string, localOnly = false): string {
  try {
    const scope = localOnly ? ['--local'] : [];
    return execFileSync('git', ['-C', repoPath, 'config', ...scope, '--get', key], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
  } catch { return ''; }
}
function gitConfigSet(repoPath: string, key: string, value: string): void {
  execFileSync('git', ['-C', repoPath, 'config', key, value], {
    stdio: 'ignore', timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
  });
}
function gitConfigUnset(repoPath: string, key: string): void {
  try {
    execFileSync('git', ['-C', repoPath, 'config', '--unset-all', key], {
      stdio: 'ignore', timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    });
  } catch { /* not set */ }
}

function remoteHost(repoPath: string): string {
  try {
    const url = execFileSync('git', ['-C', repoPath, 'remote', 'get-url', 'origin'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
    return new URL(url).hostname || 'github.com';
  } catch { return 'github.com'; }
}

/**
 * Wire a repo-scoped credential. If a working helper is already configured,
 * reuse it (no plaintext write). Otherwise fall back to a 0600 store file wired
 * via the repo's LOCAL config only (least-privilege — not every github.com
 * remote under the account). The token is never returned or logged.
 */
function wireRepoCredential(repoPath: string, pat: string, dryRun: boolean): { status: StepStatus; detail: string } {
  // Only a REPO-LOCAL helper triggers reuse. A global helper (e.g. the macOS
  // osxkeychain default) must NOT block wiring the explicitly-provided PAT —
  // the user gave us a token expressly to use for this repo (D11).
  const existing = gitConfigGet(repoPath, 'credential.helper', /*localOnly*/ true);
  const ours = gitConfigGet(repoPath, CRED_MANAGED_KEY, true) === 'true';
  if (existing && !ours) {
    return { status: 'ok', detail: `reusing repo-local credential.helper (no plaintext store written)` };
  }

  const host = remoteHost(repoPath);
  const store = credStoreFile();
  const line = `https://x-access-token:${pat}@${host}`;
  // Already fully wired by us with this credential present → idempotent no-op.
  if (ours && existing && existsSync(store) && readFileSync(store, 'utf-8').split('\n').includes(line)) {
    return { status: 'ok', detail: `repo-scoped credential already wired for ${host}` };
  }
  if (dryRun) return { status: 'fixed', detail: 'would wire repo-scoped credential (dry-run)' };

  ensureGbrainHome(); // S3#10/CX2-8: single choke point — creates + chmods 0700
  let body = existsSync(store) ? readFileSync(store, 'utf-8') : '';
  if (!body.split('\n').some(l => l === line)) {
    if (body.length && !body.endsWith('\n')) body += '\n';
    body += `${line}\n`;
    writeFileSync(store, body, { mode: 0o600 });
  }
  try { chmodSync(store, 0o600); } catch { /* */ }
  // Repo-LOCAL wiring → only this repo uses the store (D11).
  gitConfigSet(repoPath, 'credential.helper', `store --file ${store}`);
  gitConfigSet(repoPath, CRED_MANAGED_KEY, 'true');
  return { status: 'fixed', detail: `wired repo-scoped credential for ${host} (store 0600)` };
}

function removeCredentialWiring(repoPath: string): boolean {
  if (gitConfigGet(repoPath, CRED_MANAGED_KEY, true) !== 'true') return false; // only what we created
  // Only gbrain's own value: a helper the user added stays.
  const ours = ourHelper((gitRead(repoPath, ['config', '--local', '--get-all', 'credential.helper']) ?? '').split('\n'));
  if (ours) gitRead(repoPath, ['config', '--local', '--unset-all', 'credential.helper', exactly(ours)]);
  gitConfigUnset(repoPath, CRED_MANAGED_KEY);
  return true;
}

// ── Minimal DB-free pull cron (D2 + D12) ────────────────────────────────────

function cronLabel(sourceId: string): string {
  return `com.gbrain.brain-pull.${sourceId.replace(/[^A-Za-z0-9._-]/g, '_')}`;
}
function cronWrapperPath(sourceId: string): string {
  return join(gbrainHome(), `brain-pull-${sourceId.replace(/[^A-Za-z0-9._-]/g, '_')}.sh`);
}
function launchdPlistPath(sourceId: string): string {
  return join(process.env.HOME || '', 'Library', 'LaunchAgents', `${cronLabel(sourceId)}.plist`);
}

/** Default scheduled-pull interval — ONE definition (harden + doctor probe). */
export const DEFAULT_PULL_INTERVAL_SEC = 1800;

export interface DurabilityJobStatus {
  kind: 'launchd' | 'crontab' | 'none';
  wrapperPresent: boolean;
  /** Liveness rung [D7]: darwin = launchctl reports the label loaded; linux =
   * the crontab line exists. undefined = probe unavailable on this host. */
  live?: boolean;
  /** Pull log fresher than 2× the interval. undefined = no log yet (fresh
   * install / never fired) — absence is not evidence of death. */
  logFresh?: boolean;
}

/**
 * Presence + LIVENESS of the scheduled-pull job [D7]. Presence-only checks
 * (existsSync on the plist) certify dead jobs as healthy — the documented
 * autopilot-status failure mode — so this probes whether the job is actually
 * loaded/registered and whether its log shows recent life.
 */
export function durabilityJobStatus(
  sourceId: string,
  intervalSec = DEFAULT_PULL_INTERVAL_SEC,
  platform: NodeJS.Platform = process.platform,
): DurabilityJobStatus {
  const wrapperPresent = existsSync(cronWrapperPath(sourceId));
  let kind: DurabilityJobStatus['kind'] = 'none';
  let live: boolean | undefined;
  if (platform === 'darwin') {
    if (existsSync(launchdPlistPath(sourceId))) {
      kind = 'launchd';
      try {
        execFileSync('launchctl', ['list', cronLabel(sourceId)], {
          stdio: 'ignore', timeout: 5_000, env: process.env,
        });
        live = true;
      } catch {
        live = false; // plist on disk but not loaded — the dead-job shape
      }
    }
  } else if (binaryOnPath('crontab')) {
    try {
      const tab = execSync('crontab -l 2>/dev/null', { encoding: 'utf-8', env: process.env });
      if (tab.split('\n').some(l => l && hasCronMarker(l, `# ${cronLabel(sourceId)}`))) {
        kind = 'crontab';
        live = true; // the line exists; cron itself is the OS's liveness domain
      }
    } catch { // silent-read-ok: crontab -l exits non-zero when no user crontab exists
    }
  }
  let logFresh: boolean | undefined;
  try {
    const log = join(gbrainHome(), 'brain-pull.log');
    if (existsSync(log)) {
      logFresh = Date.now() - statSync(log).mtimeMs <= 2 * intervalSec * 1000;
    }
  } catch { /* leave undefined */ }
  return { kind, wrapperPresent, ...(live !== undefined ? { live } : {}), ...(logFresh !== undefined ? { logFresh } : {}) };
}

function writeCronWrapper(sourceId: string, repoPath: string, branch: string): string {
  const wrapper = cronWrapperPath(sourceId);
  const body = renderCronWrapper(sourceId, repoPath, branch, resolveGbrainCliPath(), pushLogPath());
  mkdirSync(dirname(wrapper), { recursive: true });
  writeFileSync(wrapper, body, { mode: 0o755 });
  return wrapper;
}

export function installDurabilityCron(
  sourceId: string,
  repoPath: string,
  branch: string,
  intervalSec: number,
  dryRun: boolean,
  platform: NodeJS.Platform = process.platform,
): { status: StepStatus; detail: string } {
  // Probe FIRST [D-cloud/B2]: containers and cloud sandboxes ship without
  // crontab, and that is EXPECTED there — the honest answer is a skip that
  // names what still covers persistence, not a needs_attention that reads
  // like a bug (and no wrapper file is written for a job that can't exist).
  if (platform !== 'darwin' && !binaryOnPath('crontab')) {
    return {
      status: 'skipped',
      detail:
        'no crontab on this host (container/cloud sandbox) — scheduled pull skipped; ' +
        'the post-commit auto-push and per-turn/session-end pushes cover persistence here. ' +
        'Run `gbrain sources harden <id>` on a persistent machine to add the scheduled pull.',
    };
  }
  if (platform !== 'darwin' && /[\r\n]/.test(cronWrapperPath(sourceId))) return { status: 'needs_attention', detail: 'crontab install refused: wrapper path contains a newline' };
  const wrapper = dryRun ? cronWrapperPath(sourceId) : writeCronWrapper(sourceId, repoPath, branch);
  const runtimeEnv = process.env;
  if (platform === 'darwin') {
    const plistPath = launchdPlistPath(sourceId);
    if (dryRun) return { status: 'fixed', detail: `would install launchd ${cronLabel(sourceId)} every ${intervalSec}s (dry-run)` };
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, generateBrainPullPlist(cronLabel(sourceId), wrapper, gbrainHome(), intervalSec));
    try { execFileSync('launchctl', ['unload', plistPath], { stdio: 'ignore', env: runtimeEnv }); } catch { /* */ }
    try { execFileSync('launchctl', ['load', plistPath], { stdio: 'ignore', env: runtimeEnv }); } catch { /* loaded best-effort */ }
    return { status: 'fixed', detail: `launchd ${cronLabel(sourceId)} every ${intervalSec}s` };
  }
  // Linux: crontab line, deduped on the label marker.
  const minutes = Math.max(1, Math.round(intervalSec / 60));
  const marker = `# ${cronLabel(sourceId)}`;
  const cronLine = `*/${minutes} * * * * ${shq(wrapper).replace(/%/g, '\\%')} ${marker}`;
  if (dryRun) return { status: 'fixed', detail: `would install crontab (every ${minutes}m) (dry-run)` };
  // env: runtimeEnv on the write (readUserCrontab passes it too) — Bun otherwise resolves `crontab` against
  // the STARTUP env snapshot, making runtime PATH changes (and PATH-shimmed
  // test fakes) invisible (the workspace-push.ts / status.ts precedent).
  let existingCron: string;
  try { existingCron = readUserCrontab(); } catch (e) { return { status: 'needs_attention', detail: `crontab install refused: ${(e as Error).message}` }; }
  const kept = crontabLines(existingCron).filter(l => !hasCronMarker(l, marker));
  const next = [...kept, cronLine, ''].join('\n');
  try {
    assertCrontabUnchanged(existingCron);
    execFileSync('crontab', ['-'], { input: next, stdio: ['pipe', 'ignore', 'ignore'], env: runtimeEnv });
    return { status: 'fixed', detail: `crontab every ${minutes}m` };
  } catch (e) {
    return { status: 'needs_attention', detail: `crontab install failed: ${(e as Error).message.slice(0, 160)}` };
  }
}

function canonicalComparePath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- comparison-only normalization for operator-configured repo paths (never opens or writes the resolved path)
    return resolve(p);
  }
}

function cronWrapperMatchesRepoPath(sourceId: string, expectedRepoPath: string): boolean {
  if (!expectedRepoPath || !isHostAbsolutePath(expectedRepoPath)) return false;
  const wrapper = cronWrapperPath(sourceId);
  if (!existsSync(wrapper)) return false;
  let body: string;
  try { body = readFileSync(wrapper, 'utf-8'); } catch { // silent-read-ok: unreadable wrapper fails closed (cannot prove ownership)
    return false;
  }
  const captured = extractCronWrapperRepoPath(body);
  if (!captured || !isHostAbsolutePath(captured)) return false;
  const capturedCanon = canonicalComparePath(captured);
  if (capturedCanon === canonicalComparePath(expectedRepoPath)) return true;
  try {
    if (capturedCanon === canonicalComparePath(resolveRepoRoot(expectedRepoPath))) return true;
  } catch { // silent-read-ok: checkout may already be deleted or outside a git repo; direct match above already ran
  }
  return false;
}

function freeName(base: string): string {
  let name = base;
  for (let n = 2; existsSync(name); n++) name = `${base}-${n}`;
  return name;
}

/** Deletes a file gbrain wrote. One somebody changed is moved aside, where nothing runs it. */
function dropGenerated(file: string, isOurs: (body: string) => boolean): void {
  if (isOurs(readFileSync(file, 'utf-8'))) return rmSync(file);
  const kept = freeName(`${file}.removed`);
  renameSync(file, kept);
  console.error(`[gbrain] ${file} is not what this gbrain version writes, so it was kept as ${kept}.`);
}

export function removeDurabilityCron(sourceId: string, dryRun = false, expectedRepoPath?: string, platform: NodeJS.Platform = process.platform): boolean {
  if (expectedRepoPath !== undefined && !cronWrapperMatchesRepoPath(sourceId, expectedRepoPath)) return false;
  const runtimeEnv = process.env;
  const wrapper = cronWrapperPath(sourceId);
  const wrapperIsOurs = (body: string) => body === renderCronWrapper(sourceId, extractCronWrapperRepoPath(body) ?? '', pullBranchOf(body), resolveGbrainCliPath(), pushLogPath());
  const defangWrapper = () => {
    try { if (existsSync(wrapper)) dropGenerated(wrapper, wrapperIsOurs); } catch { // silent-read-ok: best-effort wrapper defang; preserve primary plist/crontab error
    }
  };
  let removed = false;
  if (platform === 'darwin') {
    const plistPath = launchdPlistPath(sourceId);
    if (existsSync(plistPath)) {
      let owned = expectedRepoPath === undefined;
      if (!owned) {
        try { owned = plistMatchesWrapper(readFileSync(plistPath, 'utf-8'), wrapper); } catch { // silent-read-ok: unreadable plist fails closed (cannot prove ownership)
          owned = false;
        }
      }
      if (owned) {
        if (!dryRun) {
          try { execFileSync('launchctl', ['unload', plistPath], { stdio: 'ignore', env: runtimeEnv }); } catch { // silent-read-ok: launchd job may already be unloaded
          }
          try { dropGenerated(plistPath, body => body === generateBrainPullPlist(cronLabel(sourceId), wrapper, gbrainHome(), DEFAULT_PULL_INTERVAL_SEC)); } catch (err) { defangWrapper(); throw err; }
        }
        removed = true;
      }
    }
  } else {
    const marker = `# ${cronLabel(sourceId)}`;
    let cur = '';
    try { cur = readUserCrontab(); } catch (err) {
      if (existsSync(wrapper)) { if (!dryRun) defangWrapper(); throw err; } // without a wrapper gbrain has no job here
    }
    const matchesCronLine = (l: string) => hasCronMarker(l, marker) && (expectedRepoPath === undefined || l.includes(shq(wrapper).replace(/%/g, '\\%')) || l.includes(wrapper));
    const lines = crontabLines(cur);
    if (lines.some(matchesCronLine)) {
      if (!dryRun) {
        const kept = lines.filter(l => !matchesCronLine(l));
        const next = kept.length > 0 ? kept.join('\n') + '\n' : '';
        try { assertCrontabUnchanged(cur); execFileSync('crontab', ['-'], { input: next, stdio: ['pipe', 'ignore', 'ignore'], env: runtimeEnv }); } catch (err) { defangWrapper(); throw err; }
      }
      removed = true;
    }
  }
  if (existsSync(wrapper)) {
    if (!dryRun) dropGenerated(wrapper, wrapperIsOurs);
    removed = true;
  }
  return removed;
}

// ── PAT acceptance (D8) ─────────────────────────────────────────────────────

export interface AcceptPatResult { token: string; source: string; warnings: string[]; }

/**
 * Resolve a PAT: --pat-file (preferred) > GBRAIN_GITHUB_PAT env. Never a bare CLI
 * arg (process-listing leak). Validates non-empty; WARNs loudly on loose perms
 * but continues (mirrors GBRAIN_ALLOW_PRIVATE_REMOTES). Returns null if none.
 */
export function acceptPat(opts: { patFile?: string }): AcceptPatResult | null {
  const warnings: string[] = [];
  if (opts.patFile) {
    if (!existsSync(opts.patFile)) throw new Error(`--pat-file not found: ${opts.patFile}`);
    try {
      const mode = statSync(opts.patFile).mode;
      if (mode & 0o077) warnings.push(`WARN: PAT file ${opts.patFile} is group/other-readable (mode ${(mode & 0o777).toString(8)}); chmod 600 it`);
    } catch { /* */ }
    const token = readFileSync(opts.patFile, 'utf-8').trim();
    if (!token) throw new Error(`--pat-file is empty: ${opts.patFile}`);
    return { token, source: 'pat-file', warnings };
  }
  const env = (process.env.GBRAIN_GITHUB_PAT || '').trim();
  if (env) return { token: env, source: 'env:GBRAIN_GITHUB_PAT', warnings };
  return null;
}

// ── Orchestration ───────────────────────────────────────────────────────────

function isGitRepo(repoPath: string): boolean {
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoPath is an operator-configured local checkout validated absolute by isHostAbsolutePath; '.git' is a constant segment
  return !!repoPath && isHostAbsolutePath(repoPath) && existsSync(join(repoPath, '.git'));
}

/**
 * CX2-3: resolve the repo ROOT for any directory inside it (the sync.ts
 * `discoverGitRoot` precedent). A workspace layout registers `repo/brain` as
 * the source dir while the enclosing repo owns `.git` — hardening must
 * assert/operate on the PARENT repo, not fail on the subdir's missing `.git`.
 */
/**
 * GBRA-180: a source whose root sits below the checkout toplevel (a brain folder inside a larger repository)
 * records that root in `gbrain.sourceRoot`, so `gbrain git commit-push` refuses commits and publishes that
 * change files outside it. A source at the toplevel records nothing unless another source already narrowed
 * the checkout. Best-effort.
 */
function recordSourceRoot(top: string, sourcePath: string): void {
  const run = (args: string[]) => execFileSync('git', ['-C', top, 'config', '--local', ...args], {
    stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }) }).toString();
  try {
    const rel = relative(realpathSync(top), realpathSync(sourcePath)).split(sep).join('/');
    if (relativeEscapesRoot(rel)) return;
    let current: string[] = [];
    try { current = run(['--get-all', SOURCE_ROOT_CONFIG]).split('\n').map(v => v.trim()).filter(Boolean); } catch { /* unset */ }
    const value = rel || '.';
    if (current.includes(value) || (!rel && !current.length)) return;
    run(['--add', SOURCE_ROOT_CONFIG, value]);
  } catch { /* best-effort: without it commit-push treats the whole checkout as the root */ }
}

function resolveRepoRoot(path: string): string {
  try {
    return execFileSync('git', ['-C', path, 'rev-parse', '--show-toplevel'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
  } catch {
    throw new Error(`not a git repo: ${path}`);
  }
}

export function currentBranch(repoPath: string): string {
  try {
    return execFileSync('git', ['-C', repoPath, 'rev-parse', '--abbrev-ref', 'HEAD'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
  } catch { return 'HEAD'; }
}

function headSha(repoPath: string): string {
  try {
    return execFileSync('git', ['-C', repoPath, 'rev-parse', 'HEAD'], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
  } catch { return ''; }
}

function pullDetail(o: PullOutcome): { status: StepStatus; detail: string } {
  switch (o.status) {
    case 'up_to_date': return { status: 'ok', detail: 'already up to date with origin' };
    case 'advanced': return { status: 'fixed', detail: `advanced ${o.from.slice(0, 7)}→${o.to.slice(0, 7)}${o.detail ? `; ${o.detail}` : ''}` };
    case 'skipped_dirty': return o.detail ? { status: 'needs_attention', detail: `pull skipped: ${o.detail}` } : { status: 'skipped', detail: 'working tree dirty — pull skipped (in-progress edits preserved)' };
    case 'skipped_busy': return { status: 'skipped', detail: 'another writer holds the commit lock — pull skipped; the next run catches up' };
    case 'blocked':
    case 'conflict_aborted': return { status: 'needs_attention', detail: o.detail };
  }
}

/**
 * Harden a brain repo for durability. Idempotent: a second run on an
 * already-hardened repo produces all ok/skipped and NO new commit.
 */
export async function hardenBrainRepo(opts: HardenOpts): Promise<DurabilityReport> {
  // #5182: a managed canonical worktree gets no hook, cron or helper here — the
  // owner's recorded git_durability setting decides, and its verb installs
  // the credential. Name that verb instead of the bare coordinator refusal.
  const managed = managedFilesystemRootFor(opts.repoPath);
  if (managed && !hasFilesystemPublication(opts.repoPath)) {
    const sourceId = managed.sourceId ?? opts.sourceId;
    throw opError('writer_coordinator_required',
      `${opts.repoPath} is the managed canonical worktree of source ${sourceId}; its Git durability is an owner setting, not a hook.`,
      `Run gbrain sources writer git-durability ${sourceId} --enable${opts.pat ? ' --pat-file <path>' : ''} (add --dry-run to preview). The owner commits and pushes page writes itself; no pull cron or post-commit hook is installed on a managed root.`,
      { fix: readFix('Shows the owner and whether it commits and pushes page writes, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', sourceId, '--json'] }) });
  }
  if (!opts.dryRun) assertManagedFilesystemWrite(opts.repoPath);
  const { sourceId } = opts;
  const dryRun = !!opts.dryRun;
  const installCron = opts.installCron !== false;
  const verify = opts.verify !== false;
  const intervalSec = opts.intervalSec ?? DEFAULT_PULL_INTERVAL_SEC;
  const redact = opts.pat ? (s: string) => redactSecretsInText(s, new Map([['github_pat', opts.pat!]])) : (s: string) => s;
  const log = (l: string) => opts.logger?.(redact(l));

  // CX2-3: throws `not a git repo: <path>` when the dir isn't inside one;
  // otherwise every subsequent step operates on the enclosing repo's root.
  const repoPath = resolveRepoRoot(opts.repoPath);
  if (!dryRun) maintainPushLog(); // S3#10 — 0600 + 1MB rotation

  const branch = opts.branch || detectDefaultBranch(repoPath);
  const steps: DurabilityStep[] = [];
  const push = (step: StepName, r: { status: StepStatus; detail: string }) => {
    const s: DurabilityStep = { step, status: r.status, detail: redact(r.detail) };
    steps.push(s); log(`[${step}] ${s.status}: ${s.detail}`);
    return s;
  };

  // Refuse on detached HEAD — pushing to a wrong ref is worse than not pushing.
  if (currentBranch(repoPath) === 'HEAD') {
    push('pull', { status: 'needs_attention', detail: 'detached HEAD — checkout a branch before hardening' });
  } else if (dryRun) {
    push('pull', { status: 'skipped', detail: `dry-run — would fetch origin/${branch} and fast-forward (or merge in memory)` });
  } else {
    // 1. pull current state
    try { push('pull', pullDetail(divergenceSafePull(repoPath, branch, { strategy: opts.pullStrategy }))); }
    catch (e) { push('pull', { status: 'needs_attention', detail: `fetch/pull failed: ${(e as Error).message.slice(0, 140)}` }); }
  }

  // 2. credential
  if (opts.pat) push('credential', wireRepoCredential(repoPath, opts.pat, dryRun));
  else push('credential', { status: 'skipped', detail: 'no PAT provided — relying on existing git auth' });

  // 3. local untracked hook (+ #6530 local git config: the CLI path the
  // helper falls back to, and autostash off / pull.ff=only so a stray
  // `git pull` in the shared checkout refuses instead of stashing others' work)
  push('hook', installLocalHook(repoPath, dryRun));
  if (!dryRun) {
    gitConfigUnset(repoPath, UNHARDENED_KEY);
    if (isUnhardened(repoPath)) push('hook', { status: 'needs_attention', detail: `${UNHARDENED_KEY} could not be taken out of the repository's Git config, so its commits are not pushed` });
    try {
      gitConfigSet(repoPath, 'gbrain.cliPath', resolveGbrainCliPath());
      gitConfigSet(repoPath, 'rebase.autoStash', 'false');
      gitConfigSet(repoPath, 'merge.autoStash', 'false');
      gitConfigSet(repoPath, 'pull.ff', 'only');
    } catch { /* best-effort: the helper still resolves gbrain from PATH */ }
    recordSourceRoot(repoPath, opts.repoPath);
    forgetBackup(opts.repoPath);
  }
  // 4. committed helper
  push('helper', installHelper(repoPath, dryRun));
  // 5. resolver/AGENTS rules
  push('agents', patchResolverFile(repoPath, dryRun));
  // 6. cron
  if (installCron) push('cron', installDurabilityCron(sourceId, repoPath, branch, intervalSec, dryRun));
  else push('cron', { status: 'skipped', detail: '--no-cron' });

  // 7. verify (push-probe) + commit scaffolding if push works
  let clean = false;
  if (verify && !dryRun) {
    const probe: PushProbeResult = pushProbe(repoPath, branch, { redactDetail: redact });
    if (!probe.ok) {
      push('verify', { status: 'needs_attention', detail: `push-probe failed (${probe.reason}): ${probe.detail}` });
    } else {
      push('verify', { status: 'ok', detail: 'push-probe ok — push auth confirmed' });
      // Commit the durability scaffolding (helper + rules) — real content, the
      // genuine end-to-end proof (no synthetic heartbeat). No-op when unchanged.
      const committed = commitScaffolding(repoPath, branch, redact);
      if (committed) push('commit', committed);
      clean = headMatchesOrigin(repoPath, branch);
    }
  } else if (dryRun) {
    push('verify', { status: 'skipped', detail: 'dry-run' });
  } else {
    push('verify', { status: 'skipped', detail: '--no-verify' });
  }

  const missing = steps.filter(s => s.status === 'fixed').map(s => s.step);
  const fixed = missing;
  const needs_attention = steps.filter(s => s.status === 'needs_attention').map(s => `${s.step}: ${s.detail}`);
  return { source_id: sourceId, repo_path: repoPath, branch, steps, missing, fixed, needs_attention, clean_against_origin: clean };
}

function commitScaffolding(repoPath: string, branch: string, redact: (s: string) => string): { status: StepStatus; detail: string } | null {
  // Only the durability artifacts we manage, through the shared-checkout
  // protocol (#6530): commit --only those paths under the commit lock, push,
  // merge remote commits in memory if the push is rejected. The commit carries
  // the lock marker, so the freshly installed post-commit hook stands down and
  // this push is the only one (#3925).
  const paths: string[] = [HELPER_REL];
  const resolver = findResolverFile(repoPath);
  if (resolver) paths.push(relative(repoPath, resolver));
  try {
    const r = commitAndPush({ repo: repoPath, paths, cwd: repoPath, message: 'chore(gbrain): install brain durability scaffolding', allowOutsideSourceRoot: true });
    if (r.branch !== branch) return { status: 'needs_attention', detail: `checkout is on ${r.branch}, not ${branch}` };
    if (r.outcome === 'nothing_to_commit') return { status: 'ok', detail: 'scaffolding already committed' };
    return { status: 'fixed', detail: `committed + pushed durability scaffolding${r.checkout === 'lagging' ? ` (checkout lagging: ${r.lagging_reason})` : ''}` };
  } catch (e) {
    const code = (e as { code?: unknown }).code;
    return { status: 'needs_attention', detail: redact(`scaffolding commit/push failed${typeof code === 'string' ? ` (${code})` : ''}: ${(e as Error).message.slice(0, 140)}`) };
  }
}

function headMatchesOrigin(repoPath: string, branch: string): boolean {
  try {
    const local = headSha(repoPath);
    const remote = execFileSync('git', ['-C', repoPath, 'rev-parse', `origin/${branch}`], {
      stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }),
    }).toString().trim();
    return !!local && local === remote;
  } catch { return false; }
}

// ── Backup that stays on (#13111) ────────────────────────────────────────────

/** A strict Git read: null when the key is unset (exit 1). Every other failure throws, so it is never read as "off". */
function gitRead(top: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', top, ...args], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 10_000, env: gitChildEnv({ ...GIT_ENV }) }).toString().trim();
  } catch (err) { if ((err as { status?: number }).status === 1) return null; throw err; }
}

function hooksOf(top: string): { dir: string; common: string } {
  const [common = '', dir = ''] = (gitRead(top, ['rev-parse', '--git-common-dir', '--git-path', 'hooks']) ?? '').split('\n').map(p => canonicalComparePath(isAbsolute(p) ? p : join(top, p))); // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- paths Git itself reports for this checkout
  return { dir, common };
}

/** What still pushes commits from this folder's repository. Reads only. */
export function probeBackup(path: string): BackupProbe {
  const probe = probeAt(() => locateCheckout(path));
  // A folder replaced by a link to somewhere else: the repository it was in may still push.
  return probe.hook === 'off' && !probe.credential ? probeAt(() => locateCheckoutByName(path)) : probe;
}

function probeAt(locate: () => { top: string; rel: string } | null): BackupProbe {
  const probe: BackupProbe = { hook: 'off', repository: null, rel: '', hookPath: null, outside: false, roots: [], credential: null, credentialUsers: [], hookCopy: null, obeysMark: false };
  try {
    const at = locate();
    if (!at) return probe;
    Object.assign(probe, { repository: at.top, rel: at.rel });
    const { dir, common } = hooksOf(at.top);
    const list = (key: string, ...scope: string[]) => (gitRead(at.top, ['config', ...scope, '--get-all', key]) ?? '').split('\n').filter(Boolean);
    probe.hookPath = `${dir}/post-commit`;
    probe.outside = !pathContains(at.top, dir) && !pathContains(common, dir);
    // The push reads this setting from every Git config, so a wider one can cover a folder the repository's own leaves out.
    const local = list(SOURCE_ROOT_CONFIG, '--local');
    probe.roots = list(SOURCE_ROOT_CONFIG).map((raw) => {
      const n = local.indexOf(raw);
      if (n >= 0) local.splice(n, 1);
      return { raw, local: n >= 0, rel: (isAbsolute(raw) ? relative(at.top, raw) : raw.trim()).split(sep).join('/').replace(/^(\.\/)+/, '').replace(/\/+$/, '').replace(/^\.$/, '') };
    });
    if (list(CRED_MANAGED_KEY, '--local').at(-1) === 'true') probe.credential = ourHelper(list('credential.helper', '--local'));
    let body = '';
    try { body = readFileSync(probe.hookPath, 'utf-8'); } catch (err) { if (!isMissing(err)) throw err; }
    probe.obeysMark = body.includes(HOOK_BANNER) && body.includes('--push-only --require-clean');
    if (probe.obeysMark && list(UNHARDENED_KEY, '--local').at(-1) === 'true') return probe;
    if (body.includes(HOOK_BANNER)) Object.assign(probe, { hook: 'on', hookCopy: freeName(`${pathContains(common, dir) ? dir : common}/post-commit.gbrain-off`) });
    else if (/^[^#\n]*\bpush\b/m.test(body)) Object.assign(probe, { hook: 'unknown', why: `${probe.hookPath} is not marked as gbrain's, but it mentions a push.` });
  } catch (err) {
    Object.assign(probe, { hook: 'unknown', why: `The repository could not be read (${asErrorCode(err)}).` });
  }
  return probe;
}

/** The credential.helper value gbrain wrote, from this home or another one. A store file elsewhere is the user's. */
const ourHelper = (values: string[]): string | null =>
  values.find(v => v === `store --file ${credStoreFile()}`) ?? values.find(v => /^store --file .*\/\.gbrain\/git-credentials$/.test(v)) ?? null;

const asErrorCode = (err: unknown): string => String((err as { code?: unknown }).code ?? `git exit ${(err as { status?: unknown }).status ?? 'unknown'}`);

/** Everyone else gbrain can see behind this hook: known sources, and push roots no known source explains. */
function backupUsers(probe: BackupProbe, sourceId: string, folder: string, opts: Pick<UnhardenOpts, 'knownSources' | 'ownFolders'>): BackupUser[] {
  // A folder this brain already let go of has no owner left, unless a source uses it again.
  const released = rememberedBackups().map(r => r.folder).filter(f => !opts.knownSources?.some(k => k.local_path === f));
  const own = [probe.rel, ...[...(opts.ownFolders ?? []), ...released].flatMap((f) => {
    try { const at = locateCheckout(f); return at && at.top === probe.repository ? [at.rel] : []; } catch { return []; } // silent-read-ok: an unreadable folder owns no push root here, so the root counts as someone else's
  })];
  const users: BackupUser[] = [];
  const hooks = probe.repository && (probe.hook === 'on' || probe.credential) ? hooksOf(probe.repository) : null;
  for (const { id, local_path } of hooks ? opts.knownSources ?? [] : []) {
    if (!local_path || !isHostAbsolutePath(local_path)) continue;
    try {
      const at = locateCheckout(local_path);
      if (!at || (id === sourceId && canonicalComparePath(local_path) === canonicalComparePath(folder))) continue;
      const theirs = at.top === probe.repository ? hooks! : hooksOf(at.top);
      // Linked worktrees share the credential even when each has hooks of its own.
      const same = theirs.common === hooks!.common;
      // A linked worktree can also have push roots of its own.
      const linked = same && at.top !== probe.repository;
      const pushed = inPushRoots(probe, at.rel) || (linked && inPushRoots(probeAt(() => at), at.rel));
      if (same ? pushed : theirs.dir === hooks!.dir && probe.hook === 'on') users.push({ source: id, folder: local_path, rel: same ? at.rel : null, linked });
      else if (same && probe.credential) probe.credentialUsers.push(id);
    } catch { // silent-read-ok: a repository Git cannot read runs no hook of this one
    }
  }
  return [...users, ...unknownRoots(probe, own, users)];
}

/** What is still on for a source's folder, for the user. Changes nothing. */
export function backupStillOn(folder: string | null | undefined, sourceId: string, opts: Pick<UnhardenOpts, 'knownSources' | 'ownFolders'> = {}): BackupStillOn | null {
  if (!folder || !isHostAbsolutePath(folder)) return null;
  const probe = probeBackup(folder);
  return describeBackup(probe, sourceId, folder, backupUsers(probe, sourceId, folder, opts));
}

/** What removing this source would leave on. Changes nothing. */
export async function backupAfterRemoval(sourceId: string, repoPath: string | null | undefined, knownSources: readonly KnownSource[]): Promise<BackupStillOn | null> {
  let backup: BackupStillOn | null = null;
  try {
    if (repoPath) await unhardenBrainRepo({ repoPath, sourceId, knownSources, dryRun: true, verifyCronOwnership: true, onBackup: (b) => { backup = b; } });
  } catch { // silent-read-ok: only the early notice; the removal itself reports the same failure
  }
  return backup;
}

const rememberedDir = () => join(gbrainHome(), 'backup-still-on');

const noteFor = (source_id: string, folder: string) => ({
  name: `${createHash('sha256').update(`${source_id}\n${folder}`).digest('hex').slice(0, 24)}.json`,
  text: JSON.stringify({ source_id, folder }),
});

/** Keeps the folder on this machine, so doctor can go on showing it after the source itself is gone. */
export function rememberBackup(b: BackupStillOn): void {
  try {
    mkdirSync(rememberedDir(), { recursive: true });
    const note = noteFor(b.source_id, b.folder);
    const file = `${rememberedDir()}/${note.name}`;
    if (rememberedFiles().some(r => r.file === file)) return;
    if (existsSync(file)) dropGenerated(file, body => body === note.text);
    writeFileSync(file, note.text);
  } catch (err) { console.error(`[gbrain] Doctor won't show this later, because it could not be saved: ${(err as Error).message}`); }
}

/** Notes named after the source and folder inside them. Any other file here is the user's. */
function rememberedFiles(): { file: string; source_id: string; folder: string }[] {
  if (!existsSync(rememberedDir())) return [];
  return readdirSync(rememberedDir()).sort().flatMap((f) => {
    const file = `${rememberedDir()}/${f}`;
    try {
      const { source_id, folder } = JSON.parse(readFileSync(file, 'utf-8')) as { source_id: string; folder: string };
      return noteFor(source_id, folder).name === f ? [{ file, source_id, folder }] : [];
    } catch { return []; } // silent-read-ok: a half-written note names no folder
  });
}

export const rememberedBackups = (): { source_id: string; folder: string }[] => rememberedFiles().map(({ source_id, folder }) => ({ source_id, folder }));

/** Hardening a folder again makes its backup wanted, so doctor stops asking about it. */
function forgetBackup(folder: string): void {
  for (const r of rememberedFiles()) {
    if (canonicalComparePath(r.folder) !== canonicalComparePath(folder)) continue;
    try { dropGenerated(r.file, body => body === noteFor(r.source_id, r.folder).text); } catch (err) { console.error(`[gbrain] Doctor may still ask about ${folder}, because ${r.file} could not be removed: ${(err as Error).message}`); }
  }
}

/**
 * Turn a source's backup off: its scheduled pull, then the hook and the credential when the source is the whole
 * repository and nobody else uses them. A hook in a folder other repositories use stays and skips this one. Otherwise both
 * stay, and `onBackup` gets what is on (#13111). Committed content (helper, resolver block) stays. Idempotent.
 */
export async function unhardenBrainRepo(opts: UnhardenOpts): Promise<DurabilityStep[]> {
  const { repoPath, sourceId } = opts;
  const dryRun = opts.dryRun === true;
  const steps: DurabilityStep[] = [];
  const failures: Error[] = [];
  const runStep = (step: StepName, fn: () => boolean, okMsg: string, skipMsg: string) => {
    try {
      const done = fn();
      steps.push({ step, status: done ? 'fixed' : 'skipped', detail: done ? (dryRun ? `would remove ${okMsg} (dry-run)` : `${okMsg} removed`) : skipMsg });
    } catch (e) {
      const err = e instanceof Error ? e : new Error(String(e));
      failures.push(err);
      steps.push({ step, status: 'needs_attention', detail: `${step} teardown failed: ${err.message.slice(0, 120)}` });
    }
  };
  runStep('cron', () => removeDurabilityCron(sourceId, dryRun, opts.verifyCronOwnership ? repoPath : undefined), 'cron', 'no cron');
  let backup = backupStillOn(repoPath, sourceId, opts);
  const probe = probeBackup(repoPath);
  const others = isGitRepo(repoPath) ? backupUsers(probe, sourceId, repoPath, opts) : [];
  const users = probe.credentialUsers;
  const alone = isGitRepo(repoPath) && backup?.code !== 'backup_state_unknown' && !backup?.also_used_by.length && !probe.outside;
  // A hook in a folder other repositories can use stays for them; the mark keeps it from pushing this one.
  const marked = isGitRepo(repoPath) && probe.outside && probe.hook === 'on' && probe.obeysMark && !others.length;
  const mark = () => { gitConfigSet(repoPath, UNHARDENED_KEY, 'true'); return true; };
  if (alone || marked) {
    if (marked) runStep('hook', () => dryRun || mark(), "this repository's push by the shared hook", '');
    else runStep('hook', () => (dryRun ? isDurabilityHardened(repoPath) : uninstallLocalHook(repoPath)), 'hook', 'no gbrain hook');
    runStep('credential', () => !users.length && (dryRun ? gitConfigGet(repoPath, CRED_MANAGED_KEY, true) === 'true' : removeCredentialWiring(repoPath)), 'credential wiring', users.length ? `kept, because source ${users.join(', ')} uses it` : 'no gbrain credential wiring');
    backup = dryRun ? null : backupStillOn(repoPath, sourceId, opts);
    // Also when a shared hooks folder is set up later. A failure is named; what was removed stays removed.
    if (alone && !dryRun && !backup) { try { mark(); } catch (e) { failures.push(e instanceof Error ? e : new Error(String(e))); } }
  }
  if (!(alone || marked) || backup) {
    const stays = (step: 'hook' | 'credential', what: string | null | undefined): DurabilityStep => (what
      ? { step, status: 'needs_attention', detail: backup!.still_pushing === null && step === 'hook' ? `couldn't tell whether ${what} still pushes` : `still on: ${what}` }
      : { step, status: 'skipped', detail: step === 'hook' ? 'no gbrain hook pushes this folder' : 'no gbrain credential wiring' });
    steps.splice(1, steps.length, stays('hook', backup && (backup.hook ?? (backup.still_pushing === null ? 'a hook' : null))), stays('credential', backup?.credential));
  }
  opts.logger?.(steps.map(s => `[${s.step}] ${s.status}: ${s.detail}`).join('\n'));
  if (backup) {
    if (!dryRun) rememberBackup(backup);
    if (opts.onBackup) opts.onBackup(backup); else opts.logger?.(formatBackup(backup));
  }
  if (failures.length > 0) throw new Error(failures.map(f => f.message).join('; '));
  return steps;
}

/**
 * Best-effort post-commit durability teardown for a deleted source row.
 * Fail-closed on ownership: skips teardown when repoPath is absent/non-absolute,
 * and verifies the cron wrapper's captured --path matches repoPath before removing
 * any host crontab/launchd entry so a mounted brain cannot disable another brain's job.
 * Returns what is still on (#13111).
 */
export async function teardownDeletedSourceDurability(
  sourceId: string,
  repoPath: string | null | undefined,
  logger?: (line: string) => void,
  knownSources?: readonly KnownSource[],
): Promise<BackupStillOn | null> {
  if (!repoPath || !isHostAbsolutePath(repoPath)) return null;
  let backup: BackupStillOn | null = null;
  try {
    await unhardenBrainRepo({
      repoPath,
      sourceId,
      verifyCronOwnership: true,
      ...(knownSources ? { knownSources } : {}),
      onBackup: (b) => { backup = b; },
      ...(logger ? { logger } : {}),
    });
  } catch (e) {
    console.error(
      `[gbrain] source row "${sourceId}" is deleted, but durability teardown failed (non-fatal): ${(e as Error).message}. ` +
      `Residue may remain${repoPath ? ` at ${repoPath}` : ''} (git hardening / cron entry / stored credential) — \`gbrain doctor\` surfaces it.`,
    );
  }
  return backup;
}
