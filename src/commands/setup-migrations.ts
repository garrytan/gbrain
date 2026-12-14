/**
 * Setup's fresh-brain policy for the setup migrations a new brain starts with
 * (#6606 follow-up, Cat 41 run 4; GST-4182 A5b). `gbrain init` runs it on the
 * brain it just created (init-first-value.ts), so a new brain no longer lists
 * setup migrations as pending; `gbrain setup` runs it again after its init
 * child, which finds nothing to do unless that init left them pending (a
 * launcher from before A5b, or an init whose run failed). Each run is the
 * finishing command (FINISH_SETUP_ARGV in fresh-install.ts), non-interactive,
 * as a child process (its stdout stays out of the caller's output and JSON
 * document, and the PGLite lock is released when it exits), without
 * installing any service. It works offline: the migrations are local ledger,
 * schema and file work under GBRAIN_HOME plus a local `gbrain jobs smoke`
 * child. The one exception is v0.11.0's host phase, which appends a marker to
 * an existing ~/.claude/AGENTS.md or ~/.openclaw/AGENTS.md and rewrites
 * existing OpenClaw cron manifests: files neither command owns, so when any
 * exists, v0.11.0 is left to the explicit command and the line says so.
 */
import { migrationLedgerSummary } from '../core/migration-ledger.ts';
import { bunSpawnSync } from '../core/spawn.ts';
import { VERSION } from '../version.ts';
import { hostRewriteTargets } from './migrations/v0_11_0.ts';
import { FINISH_SETUP_COMMAND as FINISH, setupMigrationsArgv } from './migrations/fresh-install.ts';
import { RUST_DEFERRED_MIGRATION as RUST_DEFERRED, RUST_FRESH_STEP_REASONS, rustFreshStepHeldHere } from './migrations/rust-fresh-skip.ts';
const HOST_MIGRATION = '0.11.0';
const CHILD_TIMEOUT_MS = 60_000;

/** The init stderr line setup rewrites when it finishes what init left pending. */
export const INIT_MIGRATIONS_LINE = /^\[init\] Migrations: .*$/m;

/** `deferred` holds the migrations left pending on purpose because the Rust store cannot run them yet (rust-fresh-skip.ts). */
export interface SetupMigrationsOutcome { pending: string[]; applied: string[]; failed: string | null; left: string[]; hostFiles: string[]; deferred: string[] }

/**
 * The child and its own children run on the brain the saved config names. The
 * database URLs, source and brain pins and a worker's child-CLI override are set
 * empty, not removed: an empty value reads as unset, and GBRAIN_HOME's .env
 * (the env-file loader fills only unset names) cannot put one back.
 */
function runApply(cli: readonly string[], version?: string): { applied: string[]; failed: string | null } {
  const env: Record<string, string | undefined> = { ...process.env, GBRAIN_NO_AUTOPILOT_INSTALL: '1',
    DATABASE_URL: '', GBRAIN_DATABASE_URL: '', GBRAIN_SOURCE: '', GBRAIN_BRAIN_ID: '', GBRAIN_JOB_CHILD_CLI: '' };
  const child = bunSpawnSync(setupMigrationsArgv(cli, version), { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: CHILD_TIMEOUT_MS, env });
  let doc: { results?: Array<{ version: string; status: string }>; code?: string; error?: { code?: string } } = {};
  try { doc = JSON.parse(child.stdout?.toString() ?? ''); } catch { /* reported below */ }
  const applied = (doc.results ?? []).filter(r => r.status === 'complete').map(r => r.version);
  if (child.exitCode === 0 && !(doc.results ?? []).some(r => r.status !== 'complete')) return { applied, failed: null };
  const failedRow = (doc.results ?? []).find(r => r.status !== 'complete');
  const code = child.signalCode ? 'timeout' : doc.error?.code ?? doc.code ?? (failedRow ? `${failedRow.version}_${failedRow.status}` : `exit_${child.exitCode}`);
  return { applied, failed: code };
}

/** Run the pending setup migrations through `cli` (the gbrain command and its leading arguments) with this policy; null when none is pending. */
export function applyFreshSetupMigrations(cli: readonly string[]): SetupMigrationsOutcome | null {
  const pending = migrationLedgerSummary(VERSION).pending_fresh_install;
  if (pending.length === 0) return null;
  const hostFiles = pending.includes(HOST_MIGRATION) ? hostRewriteTargets() : [];
  const deferred = rustFreshStepHeldHere('0.53.0:inventory') ? [RUST_DEFERRED] : [];
  const held = new Set([...(hostFiles.length ? [HOST_MIGRATION] : []), ...deferred]);
  const applied: string[] = [];
  let failed: string | null = null;
  for (const version of held.size ? pending.filter(v => !held.has(v)) : [undefined]) {
    const r = runApply(cli, version);
    applied.push(...r.applied);
    if (r.failed) { failed = r.failed; break; }
  }
  return { pending, applied, failed, left: migrationLedgerSummary(VERSION).pending_fresh_install, hostFiles, deferred };
}

/** The one `[<who>] Migrations:` line: `stamped` counts the migrations recorded as not needed (null when unknown), `o` is null when nothing ran. */
export function setupMigrationsLine(who: 'init' | 'setup', stamped: number | null, pending: string[], o: SetupMigrationsOutcome | null): string {
  const head = `[${who}] Migrations: ${stamped === null ? '' : `${stamped} recorded as not needed on a new brain; `}`;
  const list = (versions: string[]) => `(${versions.join(', ')})`;
  if (!o) return head + (pending.length ? `${pending.length} setup migration(s) pending ${list(pending)}. Finish setup: ${FINISH}` : 'none pending.');
  if (o.failed) return head + `${who} ran the ${o.pending.length} setup migration(s) ${list(o.pending)} and one failed (${o.failed}); ${o.left.length} still pending ${list(o.left)}. Finish setup: ${FINISH}`;
  const deferred = o.deferred.filter(v => o.left.includes(v));
  const left = o.left.filter(v => !deferred.includes(v));
  return head + `${o.applied.length} setup migration(s) applied by ${who} without installing services ${list(o.applied)}; `
    + (left.length === 0 ? (deferred.length ? '' : 'none pending.')
      : o.hostFiles.length && left.includes(HOST_MIGRATION)
        ? `${HOST_MIGRATION} left pending because it edits ${o.hostFiles.join(', ')}, which ${who} does not own. Finish it: ${FINISH}`
        : `${left.length} still pending ${list(left)}. Finish setup: ${FINISH}`)
    + (deferred.length ? `${left.length ? ' ' : ''}${deferred.join(', ')} left pending because the Rust store cannot run the shared-skills inventory yet (${RUST_FRESH_STEP_REASONS['0.53.0:inventory']}). Finish it later: ${FINISH}` : '');
}

/**
 * Finish what the init child of this setup run left pending and return its
 * stderr with the migrations line replaced by the outcome; unchanged when
 * init printed no migrations line or left nothing pending.
 */
export function finishFreshSetupMigrations(launcher: string, initStderr: string): string {
  const initLine = initStderr.match(INIT_MIGRATIONS_LINE)?.[0];
  const o = initLine ? applyFreshSetupMigrations([launcher]) : null;
  if (!o || (!o.applied.length && !o.failed)) return initStderr;
  const stamped = initLine!.match(/(\d+) recorded as not needed on a new brain/)?.[1];
  return initStderr.replace(INIT_MIGRATIONS_LINE, setupMigrationsLine('setup', stamped === undefined ? null : Number(stamped), o.pending, o));
}
