/**
 * gbrain sources set-path <id> <path> — non-destructive local_path repair.
 *
 * Reported incident (#4739): a brain's `default` source sat with
 * `local_path: null` while the sync.repo_path fallback was broken, and there
 * was no way to fix the pointer short of a raw SQL UPDATE. Mirrors
 * runSetCrMode's shape (sources.ts): loud rejection on a missing source
 * (never a silent 0-row UPDATE), prints the prior value before changing it
 * so the change is visible/reversible, and never touches files on disk —
 * purely a DB pointer repair. Enforces the same overlapping-path guard
 * `sources add` does (a repointed source nesting inside / swallowing another
 * source's tree misattributes files on sync); `--force` bypasses it.
 *
 * Lives in its own module (like sources-demo.ts / sources-harden.ts) so
 * sources.ts stays under its module-size ratchet ceiling.
 */
import { existsSync, statSync } from 'fs';
import { resolve as resolvePath } from 'path';
import { msysToNativePath } from '../core/path-confine.ts';
import type { BrainEngine } from '../core/engine.ts';
import { assertNoOverlappingPath, SourceOpError } from '../core/sources-ops.ts';
import { loadAllSources, parseSourceConfig } from '../core/sources-load.ts';
import { automaticSyncLine } from '../core/sync-policy.ts';
import { formatBackup } from '../core/backup-still-on.ts';
import { SOURCE_CONFIG_OBJECT_SQL } from '../core/source-config-sql.ts';
import { defaultCloneDir, isInsideManagedClonesDir } from '../core/url-clone.ts';
import { OperationError } from '../core/ops/contract.ts';
import { clearConnectorLocalPath } from '../core/persistence/connector-path.ts';
import { readGuestSource } from '../core/guests/sources.ts';

export async function runSetPath(engine: BrainEngine, rawArgs: string[]): Promise<void> {
  if (rawArgs.includes('--clear')) return runClearPath(engine, rawArgs.filter(a => a !== '--clear'));
  if (!rawArgs.includes('--help') && !rawArgs.includes('-h')) {
    const { runConnectedSourceLifecycle } = await import('./sources-lifecycle.ts');
    if (await runConnectedSourceLifecycle(engine, ['set-path', ...rawArgs])) return;
  }
  const force = rawArgs.includes('--force');
  const dryRun = rawArgs.includes('--dry-run');
  const json = rawArgs.includes('--json');
  const say = (line: string) => (json ? console.error(line) : console.log(line));
  const args = rawArgs.filter((a) => a !== '--force' && a !== '--dry-run' && a !== '--json');
  const id = args[0];
  const rawPath = args[1];

  if (!id || !rawPath) {
    console.error('Usage: gbrain sources set-path <id> <path> [--force] [--dry-run] [--json] | gbrain sources set-path <id> --clear');
    console.error("  Sets the source's local_path — the on-disk directory gbrain treats as");
    console.error('  its write-through target and walks for sync/audit. Non-destructive: only');
    console.error('  updates the pointer, never touches files on disk.');
    console.error("  Refuses a path that overlaps another source's tree; --force bypasses that guard.");
    console.error('  --clear removes a connector source\'s (google, github) stale local_path, or any source\'s relative one; it takes no path.');
    process.exit(2);
  }

  // Same treatment addSource applies (#3696 / gbrain#2955): absolutize a
  // relative path and normalize MSYS/Git-Bash drive spellings BEFORE the
  // existence check and the UPDATE. Storing '.' or '/c/Users/x' verbatim
  // would plant the exact phantom-path class this repair command exists to
  // fix (a daemon at cwd=/ join-resolves a path that does not exist).
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- set-path is a trusted local CLI repair command (CLI_ONLY); absolutizing the operator's own directory is the #3696 fix
  const path = resolvePath(msysToNativePath(rawPath));

  const existing = await engine.executeRaw<{ id: string; local_path: string | null; config: unknown }>(
    `SELECT id, local_path, config FROM sources WHERE id = $1 LIMIT 1`,
    [id],
  );
  if (existing.length === 0) {
    console.error(`Error: source "${id}" not found.`);
    console.error(`  Run 'gbrain sources list' to see registered sources.`);
    process.exit(4);
  }

  const priorPath = existing[0]!.local_path;
  const existingConfig = parseSourceConfig(existing[0]!.config);

  if (await readGuestSource(engine, id)) {
    console.error(`Error: source "${id}" is a guest source. A guest source is database-only, so it takes no local path or repository.`);
    process.exit(2);
  }

  if (!existsSync(path) || !statSync(path).isDirectory()) {
    console.error(`Error: path does not exist on disk (or is not a directory): ${path}`);
    console.error('  This command only repairs the DB pointer — it never creates directories.');
    console.error('  Create the directory first, then re-run.');
    process.exit(5);
  }

  if (!force) {
    try {
      await assertNoOverlappingPath(engine, id, path);
    } catch (e) {
      if (e instanceof SourceOpError && e.code === 'overlapping_path') {
        console.error(`Error (${e.code}): ${e.message}`);
        console.error('  Pass --force to set it anyway (only if the trees are meant to overlap).');
        process.exit(6);
      }
      throw e;
    }
  }

  // #13013: config.managed_clone authorizes sync and sources restore to
  // re-clone over local_path. Clear it whenever set-path repoints the source
  // or points at a path outside GBrain's managed clones directory, and also
  // clear stale gh_managed / g_managed flags when leaving their default dirs.
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- compares normalized prior local_path against already-resolved target path
  const pathChanged = priorPath === null || resolvePath(priorPath) !== path;
  const hasRemoteUrl = typeof existingConfig.remote_url === 'string' && existingConfig.remote_url.trim().length > 0;
  const clearManagedClone = existingConfig.managed_clone === true && (pathChanged || !isInsideManagedClonesDir(path));
  const clearUrlClone = existingConfig.url_clone === true && (pathChanged || !hasRemoteUrl);
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- compares resolved target against default GitHub connector clone path only
  const clearGhManaged = existingConfig.gh_managed === true && path !== resolvePath(defaultCloneDir(`${id}-github`));
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- compares resolved target against default Google connector clone path only
  const clearGManaged = existingConfig.g_managed === true && path !== resolvePath(defaultCloneDir(`${id}-google`));
  const stripKeys = [
    clearManagedClone ? 'managed_clone' : null,
    clearUrlClone ? 'url_clone' : null,
    clearGhManaged ? 'gh_managed' : null,
    clearGManaged ? 'g_managed' : null,
  ].filter((k): k is string => k !== null);

  // #13111: moving the pointer leaves the old folder's push hook and credential on. Say so first, and change nothing there.
  const { backupStillOn, rememberBackup } = await import('../core/brain-repo-durability.ts');
  const known = (await loadAllSources(engine, { includeArchived: true })).map(s => (s.id === id ? { ...s, local_path: path } : s));
  const old = pathChanged ? backupStillOn(priorPath, id, { knownSources: known }) : null;
  // A repository that was moved took its hook along.
  const backup = old ?? (pathChanged ? backupStillOn(path, id, { knownSources: known }) : null);
  if (backup) say(old ? formatBackup(old) : formatBackup(backup, 'This is the folder the source uses now, so leave it on if you want its commits pushed.'));
  const report = () => { if (json) console.log(JSON.stringify({ source_id: id, dry_run: dryRun, previous_path: priorPath, path, backup_still_on: backup }, null, 2)); };

  if (dryRun) {
    say(`Dry run: source "${id}" local_path would change: ${priorPath ?? '(NULL)'} -> ${path}. Nothing was changed.`);
    if (clearManagedClone) {
      say(`Dry run: config.managed_clone would be cleared so sync and sources restore will not re-clone over ${path}.`);
    }
    report();
    return;
  }

  const configSetClause = stripKeys.length > 0
    ? `, config = ${SOURCE_CONFIG_OBJECT_SQL} - $3::text[]`
    : '';
  await engine.executeRaw(
    `UPDATE sources SET local_path = $1${configSetClause} WHERE id = $2`,
    stripKeys.length > 0 ? [path, id, stripKeys] : [path, id],
  );

  if (priorPath) {
    say(`Updated source "${id}" local_path: ${priorPath} -> ${path}`);
  } else {
    say(`Set source "${id}" local_path (was NULL) -> ${path}`);
  }
  if (clearManagedClone) {
    say(`Cleared managed_clone on source "${id}": sync and sources restore will not re-clone over ${path}.`);
  }
  const syncOff = automaticSyncLine(id, existingConfig);
  if (syncOff) say(syncOff);
  say('Run `gbrain doctor` to confirm the change resolves any related warning.');
  if (old) rememberBackup(old);
  report();
}

/** #5673: `gbrain sources set-path <id> --clear` for connector sources; #7630: and for any relative local_path. */
async function runClearPath(engine: BrainEngine, args: string[]): Promise<void> {
  const [id, extra] = args;
  if (!id || extra !== undefined || args.some(a => a.startsWith('-'))) {
    console.error('Usage: gbrain sources set-path <id> --clear');
    console.error('  --clear takes no path: it removes a connector source\'s local_path, or any source\'s relative one. To set a path, run gbrain sources set-path <id> <path>.');
    process.exit(2);
  }
  try {
    const { backupStillOn, rememberBackup } = await import('../core/brain-repo-durability.ts');
    const { prior, connector } = await clearConnectorLocalPath(engine, id);
    const backup = backupStillOn(prior, id, { knownSources: await loadAllSources(engine, { includeArchived: true }) });
    if (backup) { rememberBackup(backup); console.log(formatBackup(backup)); }
    console.log(prior === null ? `Source "${id}" has no local_path; nothing to clear.` : `Cleared source "${id}" local_path (was ${prior}).`);
    console.log(connector ? 'Autopilot keeps syncing it from its provider on the autopilot interval.'
      : `No file or page changed. Sync of "${id}" refuses until a directory is set: gbrain sources set-path ${id} <absolute-directory>.`);
  } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    console.error(`Error (${e.code}): ${e.message}`);
    if (e.suggestion) console.error(`  ${e.suggestion}`);
    process.exit(e.code === 'not_found' ? 4 : 2);
  }
}
