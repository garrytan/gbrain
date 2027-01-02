/**
 * Database reachability: the PGLite data-dir diagnosis and scratch-store probe
 * that run when the connect failed, the near-backup-cap size warning on a
 * healthy PGLite brain (#6649), the connection check itself (live, or
 * synthesized when there is no engine), and the two early stops that end the
 * run before the DB checks.
 *
 * Doctor registry entry module (refactor wave 1, W4 doctor). Each run*(ctx)
 * function holds one block of the former `buildChecks` body, moved
 * verbatim; the check order and the check-name categories are owned by
 * src/commands/doctor/registry.ts and src/core/doctor-categories.ts.
 */

import { configDir, loadConfig, gbrainPath, configPath, getDbUrlSource, type DbUrlSource } from '../../../core/config.ts';
import { OperationError } from '../../../core/ops/contract.ts';
import { directDatabaseMismatchError } from '../../../core/postgres-engine/direct-route-crosscheck.ts';
import { findStaticDirectUrlMismatch } from '../../direct-env-check.ts';
import { isReadOnlyEngine } from '../../../core/read-only-engine.ts';
import { unwrapReadOnlyEngine } from '../../../core/read-only-state.ts';
import { tryLoadConfig } from '../../../cli/safe-config.ts';
import { inspectPgliteDatabasePath } from '../../../core/pglite-path-guard.ts';
import { diagnoseInvalidGbrainHome, readConfigFileStrict } from '../../../core/gbrain-home-guard.ts';
import { redactUrlsInText } from '../../../core/url-redact.ts';
import { redactConnectionInfo } from '../../../core/audit/redact-connection-info.ts';
import type { Action } from '../../../core/agent-output.ts';
import { agentFix, doctorVerify } from '../check-fix.ts';
import { exclusiveFix, liveServeOwner } from '../../../core/exclusive-fix.ts';
import { startHeartbeat } from '../../../core/progress.ts';
import { checkPgliteScratchProbe } from './core-health.ts';
import { computePgliteDataDirCheck } from './pglite-worker.ts';
import { BACKUP_ARCHIVE_MAX_BYTES } from '../../../core/backup/archive.ts';
import { BACKUP_SIZE_WARN_RATIO, PHYSICAL_COPY_RUNBOOK, estimatedTarBytes, formatGiB, physicalCopyFix } from '../../../core/backup/preflight.ts';
import type { Check } from '../../doctor.ts';
import { classifyPgAccessError } from '../../../core/pg-access-classify.ts';
import { dbRepairRecurrenceCheck } from './engine-fit.ts';
import { STOP_DOCTOR, connectedEngine, entryChecks, cheapTier, type DoctorContext, type DoctorEntry } from '../context.ts';
import { DoctorBudgetError, budgetUnknownCheck } from '../budget.ts';
import { isRustNext } from '../../../core/rust-next/kind.ts';

async function runPgliteDataDir(ctx: DoctorContext): Promise<Check[]> {
  const { args, engine, fastMode, progress } = ctx;
  const checks: Check[] = entryChecks(ctx);

  // 3d. PGLite data-dir diagnosis (WAL-repair wave) + scratch-store probe
  // (#2674). The data-dir check re-derives the failure state from DISK (the
  // connect error was swallowed by the fs-only fallback); the probe adds the
  // RUNTIME dimension (a throwaway store that opens fine proves the WASM
  // runtime is healthy). Both only fire when the connect already FAILED on a
  // PGLite brain (engine === null, not --fast — under --fast connect wasn't
  // attempted, so "engine === null" proves nothing there).
  //
  // Probe cost gate (a PGLite cold start is 5–20s): auto-runs ONLY when init
  // failed AND the disk diagnosis didn't already fully explain it — a live
  // lock or a missing dir needs no runtime probe (and 'locked' was exactly
  // the reviewed false-positive: blaming the store while `gbrain serve` held
  // it). Explicit --probe-pglite always runs it. A routine healthy
  // `gbrain doctor` never pays it.
  {
    const probeRequested = args.includes('--probe-pglite');
    let cfgForProbe: ReturnType<typeof loadConfig> = null;
    try { cfgForProbe = loadConfig(); } catch { /* no config — nothing to diagnose */ }
    // A rejected mount selection never attempted to open the configured store.
    const routeReason = (ctx.connectError as { reason?: unknown } | null | undefined)?.reason;
    const routeFailed = routeReason === 'unknown_brain' || routeReason === 'invalid_brain_id' || routeReason === 'unsafe_mount_boundary';
    const pgliteInitFailed = !engine && !fastMode && !routeFailed && cfgForProbe?.engine === 'pglite';

    const pathIssue = cfgForProbe?.database_path !== undefined
      ? inspectPgliteDatabasePath(cfgForProbe.database_path as string)
      : null;
    let dirVerdict: import('../../../core/pglite-repair.ts').PgliteDirDiagnosis['verdict'] | undefined;
    if (pgliteInitFailed) {
      if (pathIssue) {
        checks.push({
          name: 'pglite_data_dir',
          status: 'fail',
          message: `${pathIssue.message} ${pathIssue.suggestion}`.trim(),
          details: { code: pathIssue.code, reason: pathIssue.reason },
        });
      } else {
        try {
          const { inspectPgliteDataDir } = await import('../../../core/pglite-repair.ts');
          const { resolve } = await import('node:path');
          // Absolutize: a RELATIVE database_path would make the sidecar/backup
          // lookups resolve against doctor's cwd instead of the engine's.
          const pgliteDataDir = resolve(cfgForProbe!.database_path || gbrainPath('brain.pglite'));
          const diagnosis = inspectPgliteDataDir(pgliteDataDir);
          dirVerdict = diagnosis.verdict;
          checks.push(computePgliteDataDirCheck(pgliteDataDir, diagnosis));
        } catch {
          // Best-effort: an unreadable config or fs failure must not stop doctor.
        }
      }
    }

    // #6649: a healthy PGLite brain nearing the backup-archive cap is warned before `gbrain backup create` refuses.
    if (engine && !fastMode && cfgForProbe?.engine === 'pglite' && cfgForProbe.database_path && !pathIssue) {
      try {
        const { resolve } = await import('node:path');
        const sizeCheck = backupSizeCheck(resolve(cfgForProbe.database_path));
        if (sizeCheck) checks.push(sizeCheck);
      } catch {
        // Best-effort: an unreadable data dir must not stop doctor.
      }
    }

    const dirExplainsFailure = pathIssue !== null || dirVerdict === 'locked' || dirVerdict === 'missing';
    if (probeRequested || (pgliteInitFailed && !dirExplainsFailure)) {
      progress.start('doctor.pglite_probe');
      const stopHb = startHeartbeat(progress, 'pglite scratch-store probe (cold start, can take 5–20s)…');
      try {
        checks.push(
          await checkPgliteScratchProbe({
            // A lock/missing dir explains the failure without the store being
            // damaged — an explicit --probe-pglite there still reports on the
            // runtime, but must not treat the store as the convicted party.
            realInitFailed: pgliteInitFailed && !dirExplainsFailure,
            storeDamageEvidence:
              dirVerdict === 'wal-corruption-likely' || dirVerdict === 'unsupported-layout',
            realStorePath: pathIssue ? undefined : cfgForProbe?.database_path,
          }),
        );
      } finally {
        stopHb();
        progress.finish();
      }
    }
  }
  return checks;
}

/**
 * #6649: `pglite_data_dir` warns once the data dir's estimated archive size
 * passes BACKUP_SIZE_WARN_RATIO of the 8 GiB backup cap, naming
 * `backup_too_large` and the physical-copy runbook. Null below the ratio.
 * `estimatedBytes` is injectable so tests need not write gigabytes.
 */
export function backupSizeCheck(dataDir: string, estimatedBytes?: number): Check | null {
  const bytes = estimatedBytes ?? estimatedTarBytes(dataDir);
  if (bytes < BACKUP_ARCHIVE_MAX_BYTES * BACKUP_SIZE_WARN_RATIO) return null;
  const over = bytes > BACKUP_ARCHIVE_MAX_BYTES;
  return {
    name: 'pglite_data_dir',
    status: 'warn',
    message: `backup_too_large: this PGLite brain needs about ${formatGiB(bytes)} in a backup archive, ${over ? 'over' : 'near'} the ${formatGiB(BACKUP_ARCHIVE_MAX_BYTES)} cap, ` +
      `so \`gbrain backup create\` ${over ? 'refuses it' : 'will refuse it soon'}. Plan a quiesced physical copy (${PHYSICAL_COPY_RUNBOOK}).`,
    details: { code: 'backup_too_large', data_dir: dataDir, estimated_bytes: bytes, limit_bytes: BACKUP_ARCHIVE_MAX_BYTES, over_limit: over },
    fix: physicalCopyFix(),
  };
}

export const pgliteDataDirEntry: DoctorEntry = {
  name: 'pglite_data_dir',
  emits: ['pglite_data_dir', 'pglite_scratch_probe'],
  run: runPgliteDataDir,
};

/**
 * PgBouncer / prepared-statement compatibility. URL-only inspection — no DB
 * round-trip — extracted so it runs BOTH before the connection check and in
 * the dead-DB filesystem lane (a URL problem is diagnosable with the DB down).
 */
async function pgbouncerPrepareCheck(): Promise<Check | null> {
  try {
    const { resolvePrepare } = await import('../../../core/db.ts');
    const config = tryLoadConfig();
    const url = config?.database_url || '';
    if (!url) return null;
    const prepare = resolvePrepare(url);
    if (prepare === false) {
      return { name: 'pgbouncer_prepare', status: 'ok', message: 'Prepared statements disabled (PgBouncer-safe)' };
    }
    try {
      const parsed = new URL(url.replace(/^postgres(ql)?:\/\//, 'http://'));
      if (parsed.port === '6543') {
        return {
          name: 'pgbouncer_prepare',
          status: 'warn',
          message:
            'Port 6543 (PgBouncer transaction mode) detected but prepared statements are enabled. ' +
            'This causes "prepared statement does not exist" errors under concurrent load. ' +
            'Fix: unset GBRAIN_PREPARE (or set =false), or add ?prepare=false to the connection URL.',
        };
      }
    } catch {
      // URL parse failure — skip, nothing actionable
    }
    return null;
  } catch {
    return null; // best-effort; never fail doctor on this check
  }
}

/**
 * db-availability loop (2c/2c-bis): the ONE classified-connection-fail shape,
 * shared by the live connection check and the dead-DB synthesized entry.
 * `connection` is in ROOT_CAUSE_CHECKS, so top_issues[0].fix carries the
 * classified remediation instead of a raw pg error. Deliberately NOT
 * makeRemediationStep: that lane feeds `--remediate`, whose Minion jobs need
 * the very DB that's down (db-repair is the engine-free applier here).
 */
function classifiedConnectionCheck(e: unknown, dbSource?: DbUrlSource): Check {
  // A7: a live `gbrain serve` owns this PGLite brain (usually an agent session's stdio serve).
  // The brain is not broken; doctor needs it to itself: stop that serve, then re-run doctor.
  const owner = liveServeOwner(e);
  if (owner) {
    return {
      name: 'connection', status: 'warn', readiness_state: 'unknown',
      message: `${e instanceof Error ? e.message : String(e)} The database checks did not run.`,
      details: { reason: 'live_serve', lock_owner_pid: owner.pid, lock_owner_transport: owner.transport },
      fix: exclusiveFix(agentFix(['gbrain', 'doctor', '--json'], 'Runs the database checks once doctor has the brain to itself.', 'connection',
        { requires_exclusive: true }), owner),
    };
  }
  // C-3: a legacy lock whose owner cannot be proven dead never frees itself; its fix asks the user and starts with the preview.
  const legacy = e as { code?: unknown; reason?: unknown; fix?: Action; message?: unknown } | null;
  if (legacy?.code === 'pglite_busy' && legacy.reason === 'legacy_owner_unverified' && legacy.fix) {
    return { name: 'connection', status: 'fail', readiness_state: 'unknown', message: `${String(legacy.message)} The database checks did not run.`,
      details: { reason: 'legacy_owner_unverified' }, fix: legacy.fix };
  }
  const d = classifyPgAccessError(e, { url: (() => { try { return loadConfig()?.database_url ?? null; } catch { /* silent-read-ok: doctor reports unreadable config separately */ return null; } })() });
  const source = describeUrlSource(dbSource ?? getDbUrlSource());
  return {
    name: 'connection',
    status: 'fail',
    message: source ? `${d.message} (database URL from ${source})` : d.message,
    details: { reason: d.reason, transient: d.transient, fix_hint: `${d.remediation} Run: gbrain db-repair`, ...(source ? { url_source: source } : {}) },
    readiness_state: 'unknown',
    fix: dbRepairFix(d.remediation),
  };
}

/**
 * E10: where the database URL came from, in words an agent can act on: the
 * environment variable, or the key in the config file under GBRAIN_HOME.
 */
function safeDoctorConfigPath(): string {
  try { return configPath(); } catch { /* silent-read-ok: invalid GBRAIN_HOME diagnosed separately */ return process.env.GBRAIN_HOME ?? '~/.gbrain/config.json'; }
}

export function describeUrlSource(source: DbUrlSource | undefined): string | null {
  if (source === 'env:GBRAIN_DATABASE_URL') return 'the GBRAIN_DATABASE_URL environment variable';
  if (source === 'env:DATABASE_URL') return 'the DATABASE_URL environment variable';
  if (source === 'config-file') return `database_url in ${safeDoctorConfigPath()}`;
  if (source === 'config-file-path') return `database_path in ${safeDoctorConfigPath()}`;
  return null;
}

function dbRepairFix(why: string): Action {
  return agentFix(['gbrain', 'db-repair'], `${why} \`gbrain db-repair\` diagnoses the database URL and access without changing anything (it prints the --yes command for a safe fix).`, 'connection',
    { docs: 'docs/ENGINES.md#engine-detection-and-access-repair' });
}

function isOfflineConfigFailure(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const rec = e as { code?: unknown; reason?: unknown };
  return (
    rec.code === 'config_error' ||
    rec.reason === 'config_unreadable' ||
    rec.reason === 'gbrain_home' ||
    rec.reason === 'path_is_url' ||
    rec.reason === 'path_unexpanded_home' ||
    rec.reason === 'path_not_empty' ||
    rec.reason === 'path_empty' ||
    rec.reason === 'invalid_path' ||
    rec.reason === 'unknown_brain' ||
    rec.reason === 'invalid_brain_id' ||
    rec.reason === 'unsafe_mount_boundary'
  );
}

function offlineConfigFailureCheck(e: unknown): Check {
  const err = e as { message?: unknown; why?: unknown; suggestion?: unknown; reason?: unknown; code?: unknown; fix?: unknown };
  const rawDetail = typeof err.suggestion === 'string' && err.suggestion
    ? err.suggestion
    : typeof err.why === 'string' && err.why
      ? err.why
      : '';
  const detail = rawDetail ? redactConnectionInfo(redactUrlsInText(rawDetail)) : '';
  const rawMsg = typeof err.message === 'string' ? err.message : String(e);
  const message = redactConnectionInfo(redactUrlsInText([rawMsg, rawDetail].filter(Boolean).join(' ')));
  const reason = typeof err.reason === 'string' ? err.reason : 'config_unreadable';
  const validFix = err.fix && typeof err.fix === 'object' && typeof (err.fix as { why?: unknown }).why === 'string'
    ? (err.fix as Action)
    : undefined;
  return {
    name: 'connection',
    status: 'fail',
    message,
    readiness_state: 'unknown',
    details: {
      reason,
      ...(typeof err.code === 'string' ? { code: err.code } : {}),
      ...(detail ? { fix_hint: detail } : {}),
    },
    ...(validFix ? { fix: validFix } : {}),
  };
}

function probeFastModeConfigError(): unknown {
  try {
    readConfigFileStrict(configPath);
    return null;
  } catch (err) {
    return isOfflineConfigFailure(err) ? err : null;
  }
}

async function runOfflineConnection(ctx: DoctorContext): Promise<Check[]> {
  const { connectError, dbSource, engine, fastMode } = ctx;
  const checks: Check[] = [];
  const config = tryLoadConfig();
  if (!engine && connectError === undefined && isRustNext(config)) return [await (await import('../../../cli/rust-next/status.ts')).rustNextConnection(config!, fastMode)];

  // --- DB checks (skip if --fast or no engine) ---
  if (!engine) {
    // Pick the precise message. When dbSource is provided, we know
    // whether a URL exists (env or config-file) — the caller simply
    // skipped the connection. When null, there really is no config
    // anywhere.
    if (connectError instanceof DoctorBudgetError) {
      // #6696 B1: the connect was still pending at the run's deadline: unknown, not an outage.
      checks.push(budgetUnknownCheck('connection', connectError.elapsedMs, ctx.deadline?.budgetMs ?? connectError.elapsedMs));
    } else if (!fastMode && isOfflineConfigFailure(connectError)) {
      checks.push(offlineConfigFailureCheck(connectError));
    } else if (fastMode && diagnoseInvalidGbrainHome()) {
      const badHome = diagnoseInvalidGbrainHome()!;
      checks.push({
        name: 'connection',
        status: 'fail',
        message: `${badHome.message} ${badHome.suggestion}`.trim(),
        readiness_state: 'unknown',
        details: { reason: badHome.reason, code: 'config_error', fix_hint: badHome.suggestion },
      });
    } else if (fastMode && probeFastModeConfigError()) {
      checks.push(offlineConfigFailureCheck(probeFastModeConfigError()));
    } else if (!fastMode && dbSource && connectError !== undefined) {
      // 2c-bis: a REAL connect failure — synthesize the classified check so
      // `checks[name=="connection"]` exists in every failure shape.
      checks.push(classifiedConnectionCheck(connectError, dbSource));
    } else {
      let msg: string;
      if (fastMode && dbSource) {
        msg = `Skipping DB checks (--fast mode, URL present from ${dbSource})`;
      } else if (!fastMode && dbSource) {
        msg = `Could not connect to configured DB (URL from ${dbSource}: ${describeUrlSource(dbSource)}); filesystem checks only`;
      } else {
        msg = `No database configured (filesystem checks only; no URL in the environment or in ${safeDoctorConfigPath()}). Set GBRAIN_DATABASE_URL or run \`gbrain init\`.`;
      }
      checks.push({
        name: 'connection', status: 'warn', message: msg, readiness_state: 'unknown',
        ...(fastMode && dbSource
          ? { fix: agentFix(['gbrain', 'doctor', '--json'], 'Runs the database checks --fast skipped.', 'connection') }
          : dbSource
            ? { fix: dbRepairFix('The configured database did not accept the connection.') }
            : { fix: { argv: ['gbrain', 'init', '--pglite'], consent: [], actor: 'agent', requires_exclusive: false, verify: doctorVerify('connection'),
              why: 'No brain is configured on this machine; init creates a local PGLite brain (keyless unless the user adds a provider key).',
              user_message: 'There is no gbrain brain on this machine yet. Shall I create a local one?' } as Action }),
      });
    }
    // URL-only + engine-free checks still run on a dead DB — that is the
    // point of them.
    const pgbouncer = await pgbouncerPrepareCheck();
    if (pgbouncer) checks.push(pgbouncer);
    const recurrence = dbRepairRecurrenceCheck();
    if (recurrence) checks.push(recurrence);
  }
  return checks;
}

export const offlineConnectionEntry: DoctorEntry = {
  name: 'connection',
  emits: ['connection', 'pgbouncer_prepare', 'db_repair_recurrence'],
  run: runOfflineConnection,
};

async function stopWithoutEngine(ctx: DoctorContext): Promise<Check[] | typeof STOP_DOCTOR> {
  // Early return: caller renders the partial check list + decides exit code.
  // Pre-v0.39 this site called outputResults + process.exit directly; the
  // narrow-seam extract moved both to the runDoctor CLI wrapper.
  if (ctx.fastMode || !ctx.engine) return STOP_DOCTOR;
  return [];
}

export const dbChecksGateEntry: DoctorEntry = { name: 'connection', emits: [], run: stopWithoutEngine };

async function runConnection(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // DB checks phase — start a single reporter phase so agents see which
  // check is running (several take seconds on 50K-page brains; without a
  // heartbeat the binary looks hung when stdout is piped).
  progress.start('doctor.db_checks');

  // 3a. PgBouncer / prepared-statement compatibility — HOISTED above the
  // connection check because it is URL-only (no round-trip) and must still
  // run when the connection below fails.
  progress.heartbeat('pgbouncer_prepare');
  {
    const pgbouncer = await pgbouncerPrepareCheck();
    if (pgbouncer) checks.push(pgbouncer);
  }

  // 3b. db-repair recurrence — engine-free receipts read; runs regardless of
  // connection state (repeat repairs are most interesting when the DB is sick).
  {
    const recurrence = dbRepairRecurrenceCheck();
    if (recurrence) checks.push(recurrence);
  }

  // 3. Connection
  progress.heartbeat('connection');
  try {
    // #6696 B1: the ops tier proves the round trip only; the page count is a full count the deadline does not afford.
    let connMessage: string;
    if (cheapTier(ctx.tier)) {
      await engine.executeRaw('SELECT 1 AS ok');
      connMessage = `Connected (${ctx.tier} tier: page count not read).`;
    } else {
      const stats = await engine.getStats();
      connMessage = `Connected, ${stats.page_count} pages`;
    }
    const directCheck = await checkDirectRouteForDoctor(engine, ctx);
    checks.push(directCheck ?? { name: 'connection', status: 'ok', message: connMessage });
  } catch (e: unknown) {
    // A round trip the ops deadline ended (a saturated pool, a blocked server) is unknown, not a classified outage.
    const deadlineAt = ctx.deadline?.deadlineAt;
    if (e instanceof DoctorBudgetError) throw e;
    if (cheapTier(ctx.tier) && deadlineAt != null && Date.now() >= deadlineAt) throw new DoctorBudgetError(Date.now() - ctx.deadline!.startedAt);
    // db-availability loop (2c): classified + redacted, with the fix hint.
    checks.push(classifiedConnectionCheck(e));
    progress.finish();
    ctx.connectionFailed = true;
  }
  return checks;
}

const DOCTOR_DIRECT_ROUTE_TIMEOUT_MS = 1500;

async function checkDirectRouteForDoctor(
  engine: import('../../../core/engine.ts').BrainEngine,
  ctx: DoctorContext,
): Promise<Check | null> {
  switch (engine.kind) {
    case 'pglite':
      return null;
    case 'postgres':
      break;
    default: {
      const unreachable: never = engine.kind;
      return unreachable;
    }
  }
  if (process.env.GBRAIN_DISABLE_DIRECT_POOL === '1' || process.env.GBRAIN_DISABLE_DIRECT_POOL === 'true') {
    return null;
  }
  const hasExplicitEnvDirect = Boolean(process.env.GBRAIN_DIRECT_DATABASE_URL?.trim());
  const readOnly = isReadOnlyEngine(engine);
  if (!readOnly) {
    const cm = (engine as unknown as {
      connectionManager?: {
        hasDirectDdlRoute?: () => boolean;
        verifyDirectRoute?: (opts?: { timeoutMs?: number }) => Promise<void>;
      } | null;
    }).connectionManager;
    if (cm?.hasDirectDdlRoute?.() && cm.verifyDirectRoute) {
      const tierCap = cheapTier(ctx.tier) ? 400 : DOCTOR_DIRECT_ROUTE_TIMEOUT_MS;
      const remaining = ctx.deadline?.deadlineAt != null
        ? Math.max(100, Math.floor((ctx.deadline.deadlineAt - Date.now()) / 4))
        : tierCap;
      try {
        await cm.verifyDirectRoute({ timeoutMs: Math.min(tierCap, remaining) });
      } catch (err) {
        if (err instanceof OperationError && err.code === 'direct_database_mismatch') {
          return {
            name: 'connection',
            status: 'fail',
            message: err.message,
            details: { code: err.code, reason: 'direct_database_mismatch', ...(err.detail ? { detail: err.detail } : {}) },
            ...(err.fix ? { fix: err.fix } : {}),
          };
        }
        // Network/auth/timeout failures on an optional direct pool are surfaced elsewhere; do not mask a healthy main connection.
      }
      if (hasExplicitEnvDirect) return null;
    }
  }
  // A mounted brain never reads GBRAIN_DIRECT_DATABASE_URL: a value set for the host brain says nothing about it (#13330).
  if ((unwrapReadOnlyEngine(engine) as { _savedConfig?: { mounted?: boolean } })._savedConfig?.mounted) return null;
  // Even when GBRAIN_DIRECT_DATABASE_URL is not exported in this shell (including Supabase pooler setups),
  // check ~/.gbrain/env and ~/.gbrain/.env sourced by serve/autopilot.
  const mainUrl =
    (engine as unknown as { connectedDatabaseUrl?: string }).connectedDatabaseUrl ??
    tryLoadConfig()?.database_url;
  if (!mainUrl) return null;
  let gbrainDir: string | undefined;
  try { gbrainDir = configDir(); } catch { return null; }
  const staticMismatch = findStaticDirectUrlMismatch(mainUrl, { gbrainDir });
  if (!staticMismatch) return null;
  if (staticMismatch.kind === 'db_name' || staticMismatch.kind === 'supabase_ref') {
    const err = directDatabaseMismatchError(staticMismatch.mainTarget, staticMismatch.directTarget, `found in ${staticMismatch.source}`);
    return {
      name: 'connection',
      status: 'fail',
      message: err.message,
      details: { code: err.code, reason: 'direct_database_mismatch', source: staticMismatch.source, detail: err.detail },
      ...(err.fix ? { fix: err.fix } : {}),
    };
  }
  return {
    name: 'connection',
    status: 'warn',
    message:
      `GBRAIN_DIRECT_DATABASE_URL in ${staticMismatch.source} (${staticMismatch.directTarget}) uses a different ${staticMismatch.kind} than database_url (${staticMismatch.mainTarget}) and could not be verified from this shell. ` +
      `If your pooler and direct host legitimately differ (for example PgBouncer, Neon, or RDS Proxy), confirm they reach the same database with \`gbrain engine status --probe\` under your service environment.`,
    details: { code: 'direct_database_mismatch', reason: 'direct_route_unverified_host_diff', database_reached: true, source: staticMismatch.source, kind: staticMismatch.kind },
  };
}

export const connectionEntry: DoctorEntry = {
  name: 'connection',
  emits: ['pgbouncer_prepare', 'db_repair_recurrence', 'connection'],
  run: runConnection,
};

async function stopOnConnectionFailure(ctx: DoctorContext): Promise<Check[] | typeof STOP_DOCTOR> {
  // Early return: caller renders the partial check list + decides exit code.
  // Pre-v0.39 this site called outputResults + process.exit directly; the
  // narrow-seam extract moved both to the runDoctor CLI wrapper.
  if (ctx.connectionFailed) return STOP_DOCTOR;
  return [];
}

export const connectionGateEntry: DoctorEntry = {
  name: 'connection',
  emits: [],
  run: stopOnConnectionFailure,
};
