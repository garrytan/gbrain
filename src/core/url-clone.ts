/**
 * gbrain-owned `gbrain sources add --url` clones (#6946, GBRA-130 C-2).
 *
 * gbrain pulls an owned clone with `git pull --ff-only` on every sync, so a
 * local modification in its checkout blocks every pull that touches the same
 * file, forever. On an unmanaged brain gbrain therefore writes nothing into an
 * owned clone's checkout: `urlCloneReadOnly` is the one predicate the fence
 * writer, the page and timeline write-throughs, unfenced-fact fencing and the
 * page publication (through `sourceMirrorReadOnly`) consult, and each keeps the
 * write database-only, the way `mirror_read_only` does for a managed source.
 * A managed brain decides this through `gbrain sources mirror-readonly`.
 *
 * A clone an older release already dirtied gets a typed exit:
 * `urlClonePullBlock` names the files with local changes as
 * `pull_blocked_local_changes`, whose fix asks the user before
 * `gbrain repair url-clone-fences` (repair/url-clone-fences.ts) moves the fence
 * rows gbrain appended database-only and restores those files from HEAD.
 */
import { join, resolve, sep } from 'node:path';
import { gbrainPath } from './config.ts';
import {
  canonicalizePathWithAncestors,
  isHostAbsolutePath,
  isStrictlyContainedNoSymlinks,
  isSymlinkLeaf,
  resolvedPrefixContained,
} from './path-confine.ts';
import { parseSourceConfig } from './sources-load.ts';
import { execFileSync } from './spawn.ts';
import { gitChildEnv } from './git-env.ts';
import type { Action } from './agent-output.ts';
import { directiveBlock } from './agent-markers.ts';
import { managedPersistenceEnabled } from './persistence/ownership.ts';
import type { SqlEngine } from './persistence/model.ts';

/** Default clone dir for a remote-URL source: $GBRAIN_HOME/clones/<id>/ */
export function defaultCloneDir(id: string): string {
  return gbrainPath('clones', id);
}

export { isSymlinkLeaf };

/**
 * Lexical check for whether a host-absolute path sits strictly beneath
 * GBrain's managed clones directory (excluding the clones root itself and
 * clones/.tmp). Used to distinguish a planted symlink inside clones/
 * (`symlink_escape`) from an unrelated external path (`unmanaged_path`).
 */
export function isLexicallyInsideManagedClonesDir(localPath: string): boolean {
  if (!localPath || localPath.includes('\0') || !isHostAbsolutePath(localPath)) return false;
  let clonesRoot: string;
  try {
    clonesRoot = gbrainPath('clones');
  } catch {
    return false;
  }
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- normalizes stored local_path for prefix comparison only
  const lexicalTarget = resolve(localPath);
  const lexicalRoot = resolve(clonesRoot);
  const resolvedRoot = canonicalizePathWithAncestors(clonesRoot);
  for (const root of new Set([lexicalRoot, resolvedRoot])) {
    if (lexicalTarget === root || !resolvedPrefixContained(lexicalTarget, root, sep)) continue;
    if (resolvedPrefixContained(lexicalTarget, join(root, '.tmp'), sep)) continue;
    return true;
  }
  return false;
}

/**
 * Symlink-safe, canonicalized strict containment check against GBrain's
 * managed clones root (`$GBRAIN_HOME/.gbrain/clones/`).
 *
 * Fails closed on:
 *   - relative, foreign-OS, empty, or NUL-bearing paths,
 *   - the clones root itself, `clones/.tmp`, dot-dot escapes, or sibling
 *     prefix collisions (`clones-evil/`),
 *   - any symbolic link at the leaf or any intermediate segment beneath the
 *     managed clones root (live or dangling), while still allowing OS-level
 *     symlinked ancestors above `GBRAIN_HOME` (such as macOS `/var -> /private/var`)
 *     and missing clone directories awaiting recovery.
 */
export function isInsideManagedClonesDir(localPath: string): boolean {
  let clonesRoot: string;
  try {
    clonesRoot = gbrainPath('clones');
  } catch {
    return false;
  }
  return isStrictlyContainedNoSymlinks(localPath, clonesRoot, { excludeSubdirs: ['.tmp'] });
}

/**
 * Did gbrain CREATE this clone inside GBrain's managed clones directory (so
 * destructive re-clone/delete recovery is safe)?
 *
 * Hard #13013 / #1881 invariant: NEVER trust bare `config.managed_clone === true`
 * on an arbitrary path. Ownership requires BOTH strict canonicalized
 * containment inside `$GBRAIN_HOME/.gbrain/clones/` (no symlinks at or below
 * the clones root) AND either `config.managed_clone === true` or canonical
 * equality with `defaultCloneDir(id)` (back-compat for pre-marker clones).
 * Even if an upgraded brain already carries a stale `managed_clone: true`
 * pointing at a user directory, this fails closed (`false`).
 */
export function isOwnedClone(src: {
  id: string;
  local_path: string | null;
  config: unknown;
}): boolean {
  if (!src.local_path) return false;
  if (!isInsideManagedClonesDir(src.local_path)) return false;
  const cfg = parseSourceConfig(src.config);
  if (cfg.managed_clone === true) return true;
  return canonicalizePathWithAncestors(src.local_path) === canonicalizePathWithAncestors(defaultCloneDir(src.id));
}

/**
 * Non-destructive URL-clone classification for read-only write guards, fence
 * repair, and origin reporting. Recognizes `config.url_clone === true`
 * (stamped on all `sources add --url` clones, including custom `--clone-dir`
 * outside `clones/`), pre-#13013 `managed_clone: true` rows, and owned clones
 * inside `clones/` without ever authorizing destructive reclone/deletion.
 */
export function isUrlCloneRecord(src: {
  id: string;
  local_path: string | null;
  config: unknown;
}): boolean {
  if (!src.local_path) return false;
  const cfg = parseSourceConfig(src.config);
  if (cfg.url_clone === true || cfg.managed_clone === true) return true;
  return isOwnedClone(src);
}

/** The source row `urlCloneReadOnly` reads; callers that already hold it pass it in. */
export interface CloneSourceRow { local_path: string | null; config: unknown }

/** An unmanaged brain's owned clone: gbrain writes nothing into its checkout. */
export async function urlCloneReadOnly(engine: SqlEngine, sourceId: string, row?: CloneSourceRow): Promise<boolean> {
  const source = row ?? (await engine.executeRaw<CloneSourceRow>('SELECT local_path, config FROM sources WHERE id = $1', [sourceId]))[0];
  if (!source || !isUrlCloneRecord({ id: sourceId, ...source })) return false;
  return !await managedPersistenceEnabled(engine);
}

/** `gbrain repair url-clone-fences --source <id>`, the read-only preview. */
export function urlCloneRepairPreviewArgv(sourceId: string): string[] {
  return ['gbrain', 'repair', 'url-clone-fences', '--source', sourceId];
}

export interface UrlClonePullBlock {
  code: 'pull_blocked_local_changes';
  source_id: string;
  /** Tracked files of the checkout that differ from HEAD (root-relative). */
  paths: string[];
  message: string;
  fix: Action;
}

/** Tracked files of `root` whose index or working copy differs from HEAD. */
export function trackedChanges(root: string): string[] {
  const out = execFileSync('git', ['-C', root, 'diff', '--name-only', '--relative', '-z', 'HEAD', '--'], { env: gitChildEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }) as string;
  return out.split('\0').filter(Boolean).sort();
}

/**
 * Why an owned clone's pull cannot fast-forward, when the reason is local
 * changes in its checkout: null for a clean checkout, a source that is not an
 * unmanaged brain's owned clone, or a checkout git cannot read.
 */
export async function urlClonePullBlock(engine: SqlEngine, sourceId: string): Promise<UrlClonePullBlock | null> {
  const [row] = await engine.executeRaw<CloneSourceRow>('SELECT local_path, config FROM sources WHERE id = $1', [sourceId]);
  if (!row?.local_path || !await urlCloneReadOnly(engine, sourceId, row)) return null;
  let paths: string[];
  try { paths = trackedChanges(row.local_path); } catch { return null; }
  if (!paths.length) return null;
  const preview = urlCloneRepairPreviewArgv(sourceId);
  const shown = paths.slice(0, 5).join(', ') + (paths.length > 5 ? ', …' : '');
  return {
    code: 'pull_blocked_local_changes',
    source_id: sourceId,
    paths,
    message: `Source "${sourceId}" is a gbrain-owned clone (sources add --url) and its checkout has local changes in ${paths.length} file(s) (${shown}), `
      + 'so git pull --ff-only cannot fast-forward it and every sync stops at the pull. Older gbrain releases wrote into clone files: ## Facts fence rows, '
      + 'and page repairs by gbrain lint --fix or the dream cycle. Current releases write neither there. A change that is not gbrain\'s may be the user\'s own.',
    fix: {
      ask_user: true,
      argv: preview,
      preview_argv: preview,
      consent: ['destructive'],
      actor: 'agent',
      requires_exclusive: false,
      why: 'The preview lists each changed file and proves whether its difference from HEAD is only fence rows gbrain appended; '
        + 'the apply (with the preview hash and the user\'s consent) backs each proven file up, keeps its fact rows database-only and restores it from HEAD.',
      user_message: `${paths.length} file(s) of the "${sourceId}" clone have local changes, some or all of them left by an older gbrain, so it stopped pulling upstream. `
        + 'Preview a repair that keeps facts gbrain added there in the database and restores those files from the last pulled commit? A file with any other change stays as it is.',
      verify: { argv: [...preview, '--json'] },
      docs: 'docs/guides/repair.md#url-clone-fences',
    },
  };
}

/** The cycle's sync-phase summary for a pull an owned clone's local changes blocked. */
export function urlClonePullBlockSummary(block: UrlClonePullBlock): string {
  return `git pull blocked (${block.code}): ${block.paths.length} file(s) of the clone have local changes; ask the user, then preview ${block.fix.argv!.join(' ')}`;
}

/** The stderr lines sync prints for a pull an owned clone's local changes blocked. */
export function formatUrlClonePullBlock(block: UrlClonePullBlock, opts: { human?: boolean } = {}): string {
  const preview = block.fix.argv!.join(' ');
  return `[gbrain] ${block.code}: ${block.message}\n` + directiveBlock({
    ask: block.fix.user_message,
    why: block.fix.why,
    risk: 'Each restored file is backed up under ~/.gbrain/backups/url-clone-fences/ first; a file with any other local edit is listed and left untouched (compare it with git diff).',
    consent: 'destructive',
    actor: 'user',
    next: 'ask_user',
    if_yes: `Run ${preview}, then the apply command it prints (--apply --expect <hash> --yes), then gbrain sync --source ${block.source_id}.`,
    if_no: 'Every sync of this source keeps stopping at the pull; its pages stay at the last pulled commit.',
    verify: block.fix.verify!.argv!.join(' '),
  }, { human: opts.human });
}
