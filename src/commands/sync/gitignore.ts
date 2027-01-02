/** Post-sync `.gitignore` management for db_only directories. */
import { assertManagedFilesystemWrite } from '../../core/persistence/filesystem-guard.ts';
import { appendFileSync, existsSync, readFileSync, realpathSync, statSync } from 'fs';
import { join } from 'path';
import { serr } from '../../core/console-prefix.ts';
import { loadStorageConfig, findDbOnlyCollisions, foldersOnDisk, slugFolder } from '../../core/storage-config.ts';
import { getConfiguredCollectorOutputs } from '../integrations.ts';
import { discoverGitRoot, gitRelativePath } from '../../core/sync-git.ts';
import { git } from '../../core/git/git-run.ts';
import { literalPathspecs } from '../../core/git-env.ts';

/**
 * #753/#774: `.gitignore` must be managed at the git ROOT — when a source's
 * local_path (or --repo) points at a monorepo subdirectory, writing ignore
 * entries into the subdir would create a stray `.gitignore` git doesn't
 * consult for the repo-level db_only rules. Best-effort: falls back to the
 * given path when git discovery fails (manageGitignore no-ops on non-repos).
 */
export function manageGitignoreAtGitRoot(path: string, engineKind?: 'pglite' | 'postgres'): void {
  let root = path;
  try { root = discoverGitRoot(path); } catch { /* best-effort */ }
  try { manageGitignore(root, engineKind, path); warnAboutStorageFolders(path); }
  catch (error) {
    // Managed sync already committed through its canonical owner. Ancillary
    // legacy housekeeping must neither write outside that journal nor turn
    // the completed sync into a failure before its JSON acknowledgment.
    if (error instanceof Error && 'code' in error && error.code === 'writer_coordinator_required') {
      serr('[sync] Skipped automatic .gitignore maintenance for the managed worktree.');
      warnAboutStorageFolders(path);
      return;
    }
    throw error;
  }
}

/** `foldersOnDisk` of each declared directory; one that can't be listed gets no line, and the warning after it says what Git lets through. */
function foldersOfPages(root: string, declared: string[]): string[] {
  return declared.flatMap(dir => { try { return foldersOnDisk(root, dir); } catch { return []; } }); // silent-read-ok: see above
}

/** Git's own answer on each folder on disk that holds pages of a db_only folder of the source's own gbrain.yml: whether it is ignored, and which of its files are in Git. Only reports; the owner decides. */
export function warnAboutStorageFolders(root: string): void {
  if (process.env.GBRAIN_NO_GITIGNORE === '1') return;
  try {
    const declared = new Map((loadStorageConfig(root)?.db_only ?? []).flatMap(dir => foldersOnDisk(root, dir).map(folder => [folder, dir] as const)));
    if (!declared.size) return;
    const open = [...declared].filter(([folder]) => {
      const probes = [`./${folder}gbrain-check`, `./${folder}gbrain-check.md`];
      const answer = git(root, ['check-ignore', '--no-index', '-z', '--stdin'], { input: probes.map(probe => `${probe}\0`).join('') });
      return (answer.code === 0 || answer.code === 1) && probes.some(probe => !answer.stdout.split('\0').includes(probe));
    }).map(([folder, dir]) => (folder === dir ? folder : `${folder} (${dir} in gbrain.yml)`));
    if (open.length) serr(`[sync] WARNING: Git does not ignore ${open.join(', ')}, listed under storage.db_only in gbrain.yml, so new files there can be committed. Add the folder to .gitignore and check it with: git check-ignore -v -- '<folder>/x'`);
    const tracked = git(root, ['ls-files', '-z', '--', ...literalPathspecs([...declared.keys()])]).stdout.split('\0').filter(Boolean);
    if (tracked.length) serr(`[sync] WARNING: ${tracked.length} file(s) in storage.db_only folders are in Git, for example ${tracked[0]}: whoever can read the repository can read them. gbrain changed nothing. To take them out of the next commit: gbrain git commit-push --untrack -m <msg> -- <folder>. Earlier commits keep them.`);
  } catch { // silent-read-ok: a report only; an unreadable gbrain.yml has its own message
  }
}

/**
 * A db_only folder as a .gitignore line. #10102: a pattern without an inner slash matches at every depth (`decisions/` also
 * ignores docs/decisions/), so a single-segment dir is anchored to the root. `[`, `]`, `*`, `?` and `\\` stand for themselves.
 */
function ignoreLine(dir: string): string {
  const line = dir.replace(/[\\[\]*?]/g, '\\$&');
  return dir.replace(/\/+$/, '').includes('/') && !/^[#!]/.test(dir) ? line : `/${line}`;
}

/**
 * Auto-manage .gitignore entries for db_only directories.
 *
 * Caller invokes ONLY on successful sync — this function trusts that the
 * sync's data state is consistent. See `runSync` for the gating logic.
 *
 * Idempotent: re-running adds no duplicate entries. The managed block has
 * a stable comment header so it's grep-able and editable.
 *
 * Skipped (with actionable warning) when:
 *   - GBRAIN_NO_GITIGNORE=1 — D23 escape hatch for shared-repo setups
 *   - The repo is a git submodule (`.git` is a file not a directory) —
 *     D49 lock; submodule .gitignore changes don't survive parent updates
 *
 * On PGLite (D4): emits a once-per-process soft-warn explaining that
 * tiering has limited effect — but still manages the .gitignore so the
 * config-present user gets the gitignore housekeeping.
 *
 * Failures (write permission denied, EROFS, etc.) are caught, warned, and
 * swallowed (D9 lock). Sync's primary job is moving data; .gitignore
 * management is a side effect — don't kill the main job for the side effect.
 */
let _pgliteTierWarned = false;
export function __resetPGLiteTierWarn(): void {
  _pgliteTierWarned = false;
}

export function manageGitignore(
  repoPath: string,
  engineKind?: 'pglite' | 'postgres',
  sourcePath: string = repoPath,
): void {
  if (process.env.GBRAIN_NO_GITIGNORE === '1') {
    return;
  }

  assertManagedFilesystemWrite(repoPath);

  // Submodule + worktree detection (closes #889 misclassification).
  // Both submodules and worktrees use `.git` as a FILE (not a directory), so
  // statSync.isFile() doesn't discriminate. Discriminator is the gitdir path
  // segment:
  //   - submodule: gitdir contains `/modules/<name>` (skip — managed by parent)
  //   - worktree:  gitdir contains `/worktrees/<name>` (MANAGE — first-class repo)
  // Both contracts are documented Git internal layouts and stable across all 4
  // {relative, absolute} × {modules, worktrees} combinations, including the
  // absorbed-submodule case from `git submodule absorbgitdirs`.
  // Malformed `.git` file (no `gitdir:` prefix, unreadable) → MANAGE (fail-closed
  // toward managing, preserving the pre-#889 catch{} behavior).
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoPath is the operator-configured local sync repo (CLI --repo or sources.local_path; sync is localOnly) and '.git' is a constant name
  const dotGit = join(repoPath, '.git');
  if (existsSync(dotGit)) {
    try {
      if (statSync(dotGit).isFile()) {
        const content = readFileSync(dotGit, 'utf-8');
        const match = content.match(/gitdir:\s*(.+)/);
        const gitdir = match ? match[1].trim() : '';
        if (gitdir.includes('/modules/')) {
          console.warn(
            `Note: skipping .gitignore management — ${repoPath} is a git submodule. ` +
              `Add db_only directories to your parent repo's .gitignore manually.`,
          );
          return;
        }
        // Worktree (gitdir contains /worktrees/) OR malformed .git falls through
        // to the existing manage path. Worktrees are first-class repos — they
        // need .gitignore management too. Malformed → MANAGE preserves the
        // pre-#889 fail-closed-toward-managing catch behavior.
      }
    } catch {
      // proceed; can't tell, default to managing
    }
  }

  // Both files count: the source's own gbrain.yml (docs/guides/shared-checkout-git.md) and the one at the Git root
  // (docs/storage-tiering.md). The lines go in the root's .gitignore, so the source's directories get its folder in front.
  const dbOnly = new Set<string>();
  const onDisk: string[] = []; // the same folders under the name they have on disk, `Media/` for `media/`
  const inSource = new Set<string>(); // as declared: a collector's output_path is relative to the source
  for (const dir of new Set([repoPath, sourcePath])) {
    try {
      const folder = dir === repoPath ? '' : folderBelow(repoPath, dir);
      if (folder === null) continue;
      const own = loadStorageConfig(dir)?.db_only ?? []; // a folder that the root's file names isn't one of the source's
      for (const declared of own) {
        inSource.add(declared);
        // gbrain saves a new page of `Meeting Notes/` in `meeting-notes/`, so both names are kept out of Git.
        for (const name of [declared, slugFolder(declared) ?? declared]) dbOnly.add(folder ? `${folder}/${name}` : name);
      }
      onDisk.push(...foldersOfPages(dir, own).map(name => folder ? `${folder}/${name}` : name));
    } catch (error) {
      // StorageConfigError (overlap) or read error — surface, don't manage.
      console.warn(
        `Skipped .gitignore update for ${dir}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  if (dbOnly.size === 0) return;

  // #2788: a configured collector whose output dir sits inside a db_only
  // path dies silently — the dir is auto-gitignored below, the git-walking
  // sync never sees its files, and `gbrain import` honors .gitignore too.
  // Warn at the moment the config takes effect. Recipe scan failure never
  // blocks the gitignore housekeeping.
  try {
    for (const c of findDbOnlyCollisions(getConfiguredCollectorOutputs(), [...new Set([...inSource, ...dbOnly])])) {
      console.warn(
        `WARNING: collector '${c.id}' writes to '${c.output_path}', which is inside db_only path ` +
          `'${c.db_only_dir}'. db_only dirs are auto-gitignored, so gbrain sync and gbrain import ` +
          `will silently skip its files. Remove the prefix from storage.db_only in gbrain.yml, or ` +
          `move the collector output.`,
      );
    }
  } catch {
    // recipes unavailable in this context — the doctor check still covers it
  }

  // D4 soft-warn: storage tiering has limited effect on PGLite, but the
  // .gitignore housekeeping still helps. Warn once per process; proceed.
  if (engineKind === 'pglite' && !_pgliteTierWarned) {
    _pgliteTierWarned = true;
    console.warn(
      `Note: storage tiering has limited effect on PGLite — pages live in your ` +
        `local database file regardless of tier. Managing .gitignore anyway.`,
    );
  }

  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- repoPath is the operator-configured local sync repo (sync is localOnly) and '.gitignore' is a constant name
  const gitignorePath = join(repoPath, '.gitignore');
  let gitignoreContent = '';

  if (existsSync(gitignorePath)) {
    try {
      gitignoreContent = readFileSync(gitignorePath, 'utf-8');
    } catch (error) {
      console.warn(
        `Could not read ${gitignorePath} (${error instanceof Error ? error.message : String(error)}) — ` +
          `skipping .gitignore update. Add db_only directories manually.`,
      );
      return;
    }
  }

  const existingLines = new Set(gitignoreContent.split('\n').map((line) => line.trim()));
  const linesToAdd: string[] = [];

  for (const dir of dbOnly) {
    const entry = ignoreLine(dir);
    const other = entry.startsWith('/') ? entry.slice(1) : `/${entry}`;
    if (!existingLines.has(entry) && (/^[#!]/.test(other) || !existingLines.has(other))) {
      linesToAdd.push(entry);
    }
  }

  // A rule that someone wrote for the folder on disk stays as it is; sync warns when it lets files through.
  const rules = gitignoreContent.split('\n').map(line => line.trim());
  for (const dir of onDisk) {
    const entry = ignoreLine(dir), name = entry.replace(/^\/|\/$/g, '');
    const isRuled = rules.some(line => {
      if (line.startsWith('#')) return false;
      const rule = line.replace(/^!?\/?/, '');
      return [name, `${name}/`, `${name}/*`, `${name}/**`].includes(rule) || (line.startsWith('!') && rule.startsWith(`${name}/`));
    });
    if (!isRuled && !/[\r\n]/.test(dir) && !linesToAdd.includes(entry)) linesToAdd.push(entry);
  }

  if (linesToAdd.length === 0) return;

  // Only appended: the lines already there are someone's own, and stay byte for byte whatever happens to this write.
  const added = `${gitignoreContent && !gitignoreContent.endsWith('\n') ? '\n' : ''}\n# Auto-managed by gbrain (db_only directories)\n${linesToAdd.join('\n')}\n`;

  try {
    appendFileSync(gitignorePath, added);
  } catch (error) {
    console.warn(
      `Could not update ${gitignorePath} (${error instanceof Error ? error.message : String(error)}) — ` +
        `please add db_only directories manually:\n  ${linesToAdd.join('\n  ')}`,
    );
  }
}

/** A source's folder below the Git root (`brain`), '' for the root itself, null outside it. */
function folderBelow(root: string, source: string): string | null {
  let rel: string;
  try { rel = gitRelativePath(realpathSync(root), realpathSync(source)); } catch { return null; }
  return rel === '..' || rel.startsWith('../') ? null : rel;
}
