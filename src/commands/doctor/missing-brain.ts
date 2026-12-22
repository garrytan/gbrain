/**
 * The refusal for a configured PGLite brain that is not there (unmounted
 * drive, moved folder): doctor's pre-connect check, and the check every other
 * CLI command runs when it would build the datastore (#12353). Doctor must never create the thing it
 * checks: connecting to a missing PGLite path builds a new empty brain, which
 * a plain run then migrates and reports healthy. This reuses `gbrain serve`'s
 * status-only probe (`probeStatus`, src/mcp/status-mode.ts), file reads only,
 * so doctor and serve agree on what "missing" means.
 */
import { existsSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { getMountsPath, loadMounts } from '../../core/brain-registry.ts';
import { configPath, gbrainPath } from '../../core/config.ts';
import { tryLoadConfig } from '../../cli/safe-config.ts';
import { inspectPgliteDatabasePath } from '../../core/pglite-path-guard.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { installPgliteCreateGuard } from '../../core/pglite-create-guard.ts';
import { pgliteLockDirFor } from '../../core/pglite-lock.ts';
import { registeredManagedRoots } from '../../core/persistence/root-registry.ts';
import { probeStatus, statusFix, type StatusModeState } from '../../mcp/status-mode.ts';

/**
 * True when a PGLite connect to `dir` would build a new datastore: the path is absent, or a folder without
 * PGLite's own `PG_VERSION` marker (an empty mount point an unmounted drive leaves, or a folder holding only
 * stray files). A path that is a plain file (a graduated brain's tombstone) is not this check's to judge.
 */
function connectWouldCreate(dir: string): boolean {
  // One stat, no existence pre-test: a path that cannot be stat'ed (gone, or vanished mid-check as a drive unmounts) is
  // refused as missing, never read as "the brain is there".
  let st;
  try { st = statSync(dir); } catch { return true; }
  return st.isDirectory() && !existsSync(join(dir, 'PG_VERSION'));
}

/** The folder the connector opens for this engine config, or undefined when it opens no local folder (Postgres). A leftover `database_url` does not change that. */
function localFolder(engine: string | undefined, databasePath: string | undefined, fallback?: string): string | undefined {
  return engine === 'pglite' ? databasePath ?? fallback : undefined;
}

interface MissingState extends Pick<StatusModeState, 'config_path' | 'brain_path'> { mount?: string }

/** The selected brain's PGLite folder, whether or not it is there; null when a connect opens no local folder or the probe leaves the case to doctor's own diagnostics. */
function selectedDatastore(brainId: string): MissingState | null {
  if (brainId !== 'host') {
    // The mount doctor really opens: BrainRegistry.getBrain resolves an enabled mount by its exact id (an alias never counts).
    let mount;
    // silent-read-ok: a mounts.json that does not load is not a missing brain; the registry loads the same file and fails with its own error before any folder is opened, so nothing can be created
    try { mount = loadMounts().find((m) => m.id === brainId && m.enabled !== false); } catch { return null; }
    const dir = mount && localFolder(mount.engine, mount.database_path);
    if (dir && inspectPgliteDatabasePath(dir)) return null;
    return mount && dir ? { config_path: getMountsPath(), brain_path: dir, mount: mount.id } : null;
  }
  const state = probeStatus();
  // Graduated, repair failed, no config: doctor's own diagnostics own those, and none of them connects. A lock reported held
  // still gets the folder test: an unreadable leftover lock reads as held while no process holds it, and the connect would
  // take that lock and build an empty brain in a folder with no PG_VERSION.
  if (state && state.reason !== 'missing_brain' && state.reason !== 'lock_held') return null;
  const cfg = tryLoadConfig();
  const dir = cfg && localFolder(cfg.engine, cfg.database_path, gbrainPath('brain.pglite'));
  if (dir && inspectPgliteDatabasePath(dir)) return null;
  return dir ? { config_path: configPath(), brain_path: dir } : null;
}

/** The selected brain's PGLite folder when a connect would create it; null for everything else. */
function missingState(brainId: string): MissingState | null {
  const found = selectedDatastore(brainId);
  return found?.brain_path && connectWouldCreate(found.brain_path) ? found : null;
}

/** The refusal to render, or null when the selected brain is not configured-but-missing. */
export function missingBrainRefusal(brainId = 'host'): OperationError | null {
  const found = missingState(brainId);
  return found ? refusalFor(found) : null;
}

/** True for the refusal this module builds (`brain_missing`), however it reached the caller. */
export function isMissingBrainRefusal(e: unknown): e is OperationError {
  return e instanceof OperationError && e.code === 'brain_missing';
}

/**
 * Doctor's second look, for as long as the returned function has not been called. Connecting waits for the datastore's
 * kernel lock, and the folder can be moved or unmounted during that wait; `acquireLock` runs this once it holds the
 * lock and before it creates anything, so a missing datastore is refused (the lock is released on the throw). The
 * datastore is the one this run is about to open, read once now: a `database_path` edited, or a symlink that stops
 * resolving, while doctor waits does not change which lock is ours. Locks on any other folder are not this guard's to judge.
 */
export function guardMissingBrainAtLock(brainId = 'host'): () => void {
  const target = selectedDatastore(brainId);
  if (!target?.brain_path) return () => {};
  // pgliteLockDirFor names a datastore the way acquireLock does (canonical path + the lock folder), so the two spellings compare equal.
  const ours = pgliteLockDirFor(target.brain_path);
  return installPgliteCreateGuard((lockedDir) => {
    if (join(lockedDir, '.gbrain-lock') === ours && connectWouldCreate(lockedDir)) throw refusalFor(target);
  });
}

/** Datastores this process was asked to build (`gbrain init --pglite`, `init --path`), by lock folder. */
const consentedCreates = new Set<string>();

/** Record that the user asked for a new datastore at `dir`, so the process-wide check lets it be built. */
export function consentToCreateDatastore(dir: string): void {
  consentedCreates.add(pgliteLockDirFor(dir));
}

/**
 * Whether a brain was at `dir` before, as opposed to a configured path no brain was ever opened at (a first use, which
 * still creates it): the parent folder is gone too, the owner marker is still beside the folder, or this home recorded
 * a datastore there (the one trace left when an unmounted drive leaves an empty mount point).
 */
function heldBrainBefore(dir: string): boolean {
  if (!existsSync(dirname(dir)) || existsSync(`${dir}.gbrain-owner.json`)) return true;
  try { return registeredManagedRoots().includes(dir); } catch { return true; } // silent-read-ok: an unreadable registry cannot show this is a first use, so nothing is created
}

/**
 * Every command but doctor: refuse to build `dir` when it is a configured brain (the host's or an enabled mount's) that
 * was there before. `acquireLock` runs it with the canonical data dir, whichever way the command opens the brain: before
 * the lock (`locked` false) and again under it. Before the lock, a folder that exists without a datastore may be another
 * process's first use, which makes the folder before its owner marker, so that case is judged only under the lock.
 */
export function refuseRecreatingBrain(dir: string, command: string, locked: boolean): void {
  const lockDir = join(dir, '.gbrain-lock');
  if (consentedCreates.has(lockDir) || !connectWouldCreate(dir) || !heldBrainBefore(dir) || (!locked && existsSync(dir))) return;
  let mounts: string[] = [];
  try { mounts = loadMounts().map((m) => m.id); } catch { /* silent-read-ok: a mounts.json that does not load names no mount this process could have opened */ }
  for (const brainId of ['host', ...mounts]) {
    const found = missingState(brainId);
    if (found?.brain_path && pgliteLockDirFor(found.brain_path) === lockDir) throw refusalFor(found, command);
  }
}

function refusalFor(found: MissingState, command = 'doctor'): OperationError {
  const state = { reason: 'missing_brain' as const, config_path: found.config_path, brain_path: found.brain_path, checked_at: Date.now() };
  const where = state.brain_path ?? 'its configured path';
  const { fix } = statusFix({ ...state, recovered: false }, 'http');
  // `gbrain init` rewrites the HOST config, so it is only offered for the host brain, never as the way to recreate a mount.
  const recreate = found.mount
    ? `Creating a new empty datastore for mount \`${found.mount}\` is your decision (the old notes would not be in it); \`gbrain init\` is not the way, it rewrites the host brain's config.`
    : `Creating a new empty brain is \`gbrain init --pglite --no-embedding --path ${where}\`, which is your decision (the old notes would not be in it).`;
  const subject = found.mount ? `The datastore of mount \`${found.mount}\`` : 'The brain';
  return opError('brain_missing',
    `${subject} configured in ${state.config_path} is not at ${where} (an unmounted drive or a moved folder?), so ${command === 'doctor' ? 'doctor did not check it' : `\`gbrain ${command}\` did not open it`}. Nothing was created there.`,
    `Mount or move the brain back, or point \`database_path\` in ${state.config_path} at where it lives now. ${recreate}`,
    {
      reason: 'missing_brain',
      fix: {
        ...fix,
        // Only the user can bring the brain back; an agent must stop and ask, not rerun doctor.
        ask_user: true,
        why: `Mount or reconnect the drive that holds ${where}, or point \`database_path\` in ${state.config_path} at where the brain lives now; then run the verify command. ${command === 'doctor' ? 'Doctor' : 'gbrain'} created nothing, and a new empty datastore is only ever created on the user's say-so.`,
      },
    });
}

/** Render the refusal like every doctor structured error (`--json` envelope or text) and set the exit verdict. Under `--alert` it is the alert contract instead. */
export async function refuseMissingBrain(args: string[], err: OperationError): Promise<void> {
  const { renderCliError } = await import('../../core/agent-output.ts');
  const { setCliExitVerdict, writeStdoutFinal } = await import('../../core/cli-force-exit.ts');
  if (args.includes('--alert')) { await alertMissingBrain(err, args.includes('--json')); return; }
  const out = renderCliError(err, { json: args.includes('--json'), command: 'doctor', tty: !!process.stderr.isTTY });
  // Under the --json guard only writeStdoutFinal reaches fd 1; process.stdout.write is rerouted to stderr.
  if (out.stdout) await writeStdoutFinal(out.stdout);
  if (out.stderr) process.stderr.write(out.stderr);
  setCliExitVerdict(out.exitCode);
}

/**
 * `doctor --alert` on a missing brain: the datastore cannot be connected to, so the page-class `connection` check pages (act, exit 17),
 * never the bare error exit 1 a cron cannot tell from a crash. The item's code is brain_missing, its fix the refusal's own (ask the user).
 * The brain_missing envelope a caller already reads stays at the top of the `--json` document, with `alert` beside it.
 */
async function alertMissingBrain(err: OperationError, json: boolean): Promise<void> {
  const { renderCliError } = await import('../../core/agent-output.ts');
  const { ALERT_DOCS, alertExitCode, recordAlertStreak } = await import('./alert.ts');
  const { fixLine } = await import('./check-fix.ts');
  const { setCliExitVerdict, writeStdoutFinal } = await import('../../core/cli-force-exit.ts');
  const envelope = JSON.parse(renderCliError(err, { json: true, command: 'doctor', tty: false }).stdout!) as Record<string, any>;
  const item = { code: 'brain_missing', check: 'connection', status: 'fail' as const, message: envelope.message as string, docs: envelope.docs as string, fix: envelope.fix };
  const alert = recordAlertStreak({ level: 'act', items: [item], unknown: [], docs: ALERT_DOCS });
  if (json) {
    await writeStdoutFinal(JSON.stringify({ ...envelope, alert }));
  } else {
    console.log('Alert: act');
    console.log(`  [ACT] connection (brain_missing): ${item.message}`);
    const fix = fixLine(item.fix);
    if (fix) console.log(`    Fix: ${fix}`);
  }
  setCliExitVerdict(alertExitCode(alert.level));
}
