/**
 * The refusal for a configured PGLite brain that is not there (unmounted
 * drive, moved folder): doctor's pre-connect check, and the check every other
 * CLI command runs when it would build the datastore (#12353). Doctor must never create the thing it
 * checks: connecting to a missing PGLite path builds a new empty brain, which
 * a plain run then migrates and reports healthy. This reuses `gbrain serve`'s
 * status-only probe (`probeStatus`, src/mcp/status-mode.ts), file reads only,
 * so doctor and serve agree on what "missing" means.
 */
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { getMountsPath, loadMounts } from '../../core/brain-registry.ts';
import { configPath, gbrainPath, isThinClient } from '../../core/config.ts';
import { namedBrains, type NamedBrains } from '../../cli/brain-open-guard.ts';
import { tryLoadConfig } from '../../cli/safe-config.ts';
import { inspectPgliteDatabasePath } from '../../core/pglite-path-guard.ts';
import { opError, OperationError } from '../../core/ops/contract.ts';
import { installPgliteCreateGuard, type PgliteLockStage } from '../../core/pglite-create-guard.ts';
import { pgliteLockDirFor } from '../../core/pglite-lock.ts';
import { registeredManagedRoots } from '../../core/persistence/root-registry.ts';
import { configuredEngine } from '../init-existing-engine.ts';
import { probeStatus, statusFix, type StatusModeState } from '../../mcp/status-mode.ts';

/**
 * True when a PGLite connect to `dir` would build a new datastore: the path is absent, or a folder without
 * PGLite's own `PG_VERSION` marker (an empty mount point an unmounted drive leaves, or a folder holding only
 * stray files). A path that is a plain file (a graduated brain's tombstone) is not this check's to judge.
 */
export function connectWouldCreate(dir: string): boolean {
  // One stat, no existence pre-test: a path that cannot be stat'ed (gone, or vanished mid-check as a drive unmounts) is
  // refused as missing, never read as "the brain is there".
  let st;
  try { st = statSync(dir); } catch { return true; }
  return st.isDirectory() && !existsSync(join(dir, 'PG_VERSION'));
}

/** The folder the connector opens for this engine config, or undefined when it opens no local folder (Postgres). A leftover `database_url` does not change that. Spaces around the path are dropped, as the connector drops them. */
function localFolder(engine: string | undefined, databasePath: string | undefined, fallback?: string): string | undefined {
  if (engine !== 'pglite') return undefined;
  return typeof databasePath === 'string' ? databasePath.trim() : databasePath ?? fallback;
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

/**
 * The paths users wrote for a datastore, by its canonical folder. When a link in such a path is replaced or renamed, the
 * same path leads to another canonical folder, so what is known about a datastore is kept under both names.
 */
const writtenPaths = new Map<string, Set<string>>();

function noteWrittenPath(dir: string, written: string): void {
  const paths = writtenPaths.get(dir) ?? new Set<string>();
  writtenPaths.set(dir, paths.add(resolve(written.trim())));
}

/** `dir` (canonical) and every path written for it. */
const namesOf = (dir: string): string[] => [...new Set([dir, ...writtenPaths.get(dir) ?? []])];

/** Datastores this process was asked to build (`gbrain init --pglite`, `init --path`), by lock folder. */
const consentedCreates = new Set<string>();

/** Record that the user asked for a new datastore at `dir`, so the process-wide check lets it be built. */
export function consentToCreateDatastore(dir: string): void {
  const lockDir = pgliteLockDirFor(dir);
  noteWrittenPath(dirname(lockDir), dir);
  consentedCreates.add(lockDir);
}

/**
 * The configured brains this process has seen, by lock folder. An entry is never dropped: a `config.json` edited while a
 * command waits for the lock, or before a server reconnects, does not make the path it opens any less a brain's.
 */
const configuredBrains = new Map<string, MissingState>();

/** The local datastores among the brains the config files name, each with its canonical folder: the host brain's and every enabled mount's. */
function namedDatastores({ host, mounts }: NamedBrains): Array<{ dir: string; found: MissingState }> {
  const all: MissingState[] = mounts.filter((m) => m.enabled !== false)
    .map((m) => ({ config_path: getMountsPath(), brain_path: localFolder(m.engine, m.database_path), mount: m.id }));
  if (host && !isThinClient(host)) all.unshift({ config_path: configPath(), brain_path: localFolder(configuredEngine(host), host.database_path, gbrainPath('brain.pglite')) });
  return all.flatMap((found) => {
    if (!found.brain_path || inspectPgliteDatabasePath(found.brain_path)) return [];
    try { return [{ dir: dirname(pgliteLockDirFor(found.brain_path)), found }]; } catch { return []; } // silent-read-ok: a path that cannot be resolved (no permission, a dead network drive) fails the same way in acquireLock when it is the one opened, and must not stop a command on another brain
  });
}

/** Read the configured brains into this process, as the files name them now or as `from` read them. */
export function readConfiguredBrains(from = namedBrains()): void {
  for (const { dir, found } of namedDatastores(from)) {
    noteWrittenPath(dir, found.brain_path!);
    for (const name of namesOf(dir)) {
      if (!configuredBrains.has(join(name, '.gbrain-lock'))) configuredBrains.set(join(name, '.gbrain-lock'), found);
      if (!connectWouldCreate(dir)) seenDatastores.add(name);
    }
  }
}

/** This home's record that the datastore at `dir` was opened: one small file per path, so an unmounted drive cannot take it along, and a home that moves keeps the paths its config still names. */
function openedRecord(dir: string): string {
  return gbrainPath('opened-datastores', createHash('sha256').update(dir).digest('hex').slice(0, 32));
}

/** Datastores whose record could not be written, so a process says it once. */
const unrecorded = new Set<string>();

/** Whether `name` lies directly in this home, by the home's path or by where that path leads. */
function inHome(name: string): boolean {
  const home = resolve(dirname(configPath()));
  return dirname(name) === home || (existsSync(home) && dirname(name) === realpathSync(home));
}

/** False when the record is needed and could not be written. */
function recordOpened(dir: string): boolean {
  const names = namesOf(dir);
  try {
    const home = dirname(configPath());
    mkdirSync(home, { recursive: true, mode: 0o700 }); // a first init records the brain before it saves a config
    for (const name of names) {
      const record = openedRecord(name);
      if (existsSync(record)) continue;
      mkdirSync(dirname(record), { recursive: true, mode: 0o700 });
      writeFileSync(record, `${name}\n`, { mode: 0o600 });
    }
    return true;
  } catch (error) {
    // Directly in this home the owner marker beside the datastore says the same, unless the home itself moves.
    if (names.every((name) => inHome(name))) return true;
    if (unrecorded.has(dir)) return false;
    unrecorded.add(dir);
    console.error(`[gbrain] Could not record that the brain at ${dir} was opened (${error instanceof Error ? error.message : String(error)}). If its drive is unmounted and leaves an empty folder, gbrain may not notice. Make ${dirname(openedRecord(dir))} a writable folder, then run any gbrain command once while the brain is there.`);
    return false;
  }
}

/** Datastores this process saw in place, when it read the config or opened them. The files that say so can all go with the brain or the home itself while a command waits for the lock or at a prompt. */
const seenDatastores = new Set<string>();

/** Whether this process or this home knows a datastore was at `dir`: one was opened there, or registered as a managed brain's. */
function knownDatastore(dir: string): boolean {
  if (namesOf(dir).some((name) => seenDatastores.has(name) || existsSync(openedRecord(name)))) return true;
  try { return registeredManagedRoots().includes(dir); } catch { return true; } // silent-read-ok: an unreadable registry cannot show this is a first use, so nothing is created
}

/**
 * Whether a brain was at `dir` before, as opposed to a configured path no brain was ever opened at (a first use, which
 * still creates it): the parent folder is gone too, the path is a link that leads nowhere, the owner marker is still
 * beside the folder, or this home knows it (the one trace left when an unmounted drive leaves an empty mount point).
 */
function heldBrainBefore(dir: string): boolean {
  return !existsSync(dirname(dir)) || !!lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink()
    || existsSync(`${dir}.gbrain-owner.json`) || knownDatastore(dir);
}

/** Whether `dir` (canonical) is the host's configured brain or an enabled mount's; `written`, the path the caller was given for it, still counts when it led to another folder before. */
export function isConfiguredBrain(dir: string, written = dir): boolean {
  const lockDir = join(dir, '.gbrain-lock');
  if (!configuredBrains.has(lockDir)) readConfiguredBrains();
  const before = configuredBrains.get(join(resolve(written.trim()), '.gbrain-lock'));
  if (before && !configuredBrains.has(lockDir)) configuredBrains.set(lockDir, before);
  noteWrittenPath(dir, written);
  return configuredBrains.has(lockDir);
}

/** For a command that builds a brain at a path no config names yet (`init --path`, `migrate --to pglite`): let it, so opening it records it. A configured brain that is missing stays refused. */
export function consentUnlessConfigured(dir: string): void {
  if (!isConfiguredBrain(dirname(pgliteLockDirFor(dir)), dir)) consentToCreateDatastore(dir);
}

/** What the refusal names: the configured brain this process saw at `dir`, or the path itself when the config names another place by now. */
function missingAt(dir: string): MissingState {
  return configuredBrains.get(join(dir, '.gbrain-lock')) ?? { config_path: configPath(), brain_path: dir };
}

/** Whether the config files named `dir` when this process read them and no longer do: config.json was corrected, or went with the whole home. */
function namedNoLonger(dir: string): boolean {
  return configuredBrains.has(join(dir, '.gbrain-lock')) && !namedDatastores(namedBrains()).some((named) => named.dir === dir);
}

/**
 * Refuse to build `dir` when a brain was there before and nobody asked for a new one. A command opens the path it read at
 * its start: one that config.json names no longer is refused too, since nothing asks for a brain there. Before the lock (`locked`
 * false), a folder that exists without a datastore may be another process's first use, which makes the folder before its
 * owner marker, so that case is judged only under the lock.
 */
export function refuseRecreatingBrain(dir: string, command: string, locked: boolean): void {
  if (consentedCreates.has(join(dir, '.gbrain-lock')) || !connectWouldCreate(dir) || !(heldBrainBefore(dir) || namedNoLonger(dir))) return;
  if (locked || !existsSync(dir)) throw refusalFor(missingAt(dir), command);
}

/** Datastores that were not there when this process took their lock and may be built by the open that follows, once. */
const admittedBuilds = new Set<string>();

/**
 * What runs for every CLI command, whichever way it opens the brain: before `acquireLock` waits, again under the lock, and
 * right before PGlite opens the folder, where only a datastore the lock step let through as new may still be built: any other
 * that is not there went since. A configured brain is recorded in this home as soon as it is seen, since a drive that goes
 * during the wait takes its marker along and the lock file recreates its folder; a datastore about to be built, once the lock
 * is held and no earlier lock folder is in the way (`acquireLock` may refuse over one and try again, having built nothing).
 * Without that record a first use cannot be told from an unmounted drive, so a datastore nobody asked for is not built.
 * `atStart` is what the config files named before the command chose its brain. Returns whether the open may build the datastore.
 */
export function guardDatastoreOpen(dir: string, command: string, stage: PgliteLockStage, written = dir, atStart?: NamedBrains): boolean {
  const lockDir = join(dir, '.gbrain-lock');
  const present = !connectWouldCreate(dir);
  if (stage === 'opening') {
    const admitted = admittedBuilds.delete(lockDir);
    if (!admitted && !present) throw refusalFor(missingAt(dir), command);
    return admitted;
  }
  if (atStart) readConfiguredBrains(atStart);
  const configured = isConfiguredBrain(dir, written);
  refuseRecreatingBrain(dir, command, stage !== false);
  if (stage && !present) admittedBuilds.add(lockDir);
  else admittedBuilds.delete(lockDir);
  if (present) for (const name of namesOf(dir)) seenDatastores.add(name);
  const asked = consentedCreates.has(lockDir);
  if (!(present || (stage && (stage === 'taking-over' || !existsSync(lockDir)))) || !(asked || configured)) return false;
  if (!recordOpened(dir) && !present && !asked) throw refusalFor(missingAt(dir), command);
  return false;
}

function refusalFor(found: MissingState, command = 'doctor'): OperationError {
  const state = { reason: 'missing_brain' as const, config_path: found.config_path, brain_path: found.brain_path, checked_at: Date.now() };
  const where = state.brain_path ?? 'its configured path';
  const { fix } = statusFix({ ...state, recovered: false }, 'http');
  // `gbrain init` rewrites the HOST config, so it is only offered for the host brain, never as the way to recreate a mount.
  const recreate = found.mount
    ? `Creating a new empty datastore for mount \`${found.mount}\` is your decision (the old notes would not be in it); \`gbrain init\` is not the way, it rewrites the host brain's config.`
    : `Creating a new empty brain is \`gbrain init --pglite --no-embedding --path ${where}\`, which is your decision (the old notes would not be in it).`;
  const firstUse = command !== 'doctor' && !existsSync(dirname(where)) && !knownDatastore(dirname(pgliteLockDirFor(where))) ? ` If no brain was ever there, create the folder ${dirname(where)} and run the command again.` : '';
  const subject = found.mount ? `The datastore of mount \`${found.mount}\`` : 'The brain';
  return opError('brain_missing',
    `${subject} configured in ${state.config_path} is not at ${where} (an unmounted drive or a moved folder?), so ${command === 'doctor' ? 'doctor did not check it' : `\`gbrain ${command}\` did not open it`}. Nothing was created there.`,
    `Mount or move the brain back, or point \`database_path\` in ${state.config_path} at where it lives now. ${recreate}${firstUse}`,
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
