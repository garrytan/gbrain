/**
 * Non-blocking guard for bare `gbrain sync` (and lock-contended `--source` runs)
 * when a live `gbrain autopilot` daemon is already keeping the brain synced.
 *
 * Fails open on every non-live or uncertain state (no autopilot, dead/foreign PID,
 * stale heartbeat, paused/disabled daemon, mounted brain host-lock check,
 * in-memory test store, sync-disabled source, company-brain source, default-write
 * guard refusal, storage_error on persistence metadata, failed nudge/enqueue,
 * non-CLI programmatic callers, or source-resolution error) so keyless PGLite,
 * classic local brains, Rust brains, CI, programmatic handlers, and explicit
 * overrides keep their existing synchronous behavior unchanged.
 */
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import type { BrainEngine, SourceDetailRow } from '../../core/engine.ts';
import type { Capability } from '../../core/engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import type { SyncResult } from '../sync.ts';
import {
  probeLiveAutopilot,
  type LiveAutopilotStatus,
} from '../autopilot-liveness.ts';
import {
  classifyAutopilotLockHolder,
  readProcessCommand,
  type AutopilotLockProbeDeps,
} from '../../core/autopilot-lock.ts';
import { configDir, loadConfig, loadConfigFileOnly, type GBrainConfig } from '../../core/config.ts';
import { readGbrainEnvFileValues } from '../../core/gbrain-env-file.ts';
import { databaseUrlFingerprint } from '../../core/autopilot-heartbeat.ts';
import { resolveBrainId } from '../../core/brain-resolver.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { serr } from '../../core/console-prefix.ts';
import { writeJsonDocument } from '../../core/cli-force-exit.ts';
import { msysToNativePath } from '../../core/path-confine.ts';
import { readManagedMode } from '../../core/persistence/ownership.ts';
import { managedFilesystemDatastorePath } from '../../core/persistence/filesystem-guard.ts';
import { canonicalFilesystemPath } from '../../core/persistence/root-registry.ts';
import { existingHostIdFor, hostIdFor } from '../../core/persistence/identity.ts';
import { consumerIdentity, consumerRowProvablyDead, listHostConsumers } from '../../core/persistence/consumer-heartbeat.ts';
import { inspectLockHolder, type LockHolderInfo } from '../../core/pglite-lock.ts';
import { localBrainEngine } from '../../core/persistence/resident-owner.ts';
import { automaticGitPullDisabled } from '../../core/persistence/automatic-sync-policy.ts';
import { sourceConfigHasRemoteUrl } from '../../core/sources-load.ts';
import { readChunkerVersion } from '../../core/sync-anchor.ts';
import { chunkerStamp } from '../../core/chunkers/code.ts';
import { unacknowledgedSyncFailures } from '../../core/sync.ts';
import { readManagedSyncFailures } from '../../core/persistence/sync-failures.ts';
import { readGitSourceHolds } from '../../core/persistence/sync-holds.ts';
import { resolveSourceIdEngineFree } from '../../core/source-resolver.ts';
import { getCompanyBrainProfile } from '../../core/company-brain/profile.ts';
import {
  holderStalled,
  leaseHeldResult,
  readLiveDrainLease,
  type DrainLeaseReading,
} from '../../core/persistence/sync-lease.ts';
import {
  readNotifierBlock,
  type NotifierBlock,
} from '../../core/notifier/status.ts';
import { residentNotifier } from '../../core/notifier/resident.ts';
import { git, revParseHead } from '../../core/notifier/detect.ts';
import { recordTriggerMarker } from '../../core/notifier/nudge.ts';
import { attachMarkerJob } from '../../core/notifier/store.ts';
import { MinionQueue } from '../../core/minions/queue.ts';
import { readWorkers } from '../../core/minions/worker-registry.ts';
import { endSyncDispatchRead } from '../../core/sync-dispatch-read.ts';
import { isConnectorSourceKind } from '../../core/persistence/connector-kinds.ts';

const HEAD_PROBE_TIMEOUT_MS = 2_000;

type ProbeResult<T> = { ok: true; value: T } | { ok: false; error: string };

async function probeRead<T>(fn: () => Promise<T>): Promise<ProbeResult<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function hasCapability(engine: BrainEngine, cap: Capability): boolean {
  const caps = (engine as { capabilities?: ReadonlySet<Capability> }).capabilities;
  return !caps || caps.has(cap);
}

function isSingleOwnerKind(kind: BrainEngine['kind']): boolean {
  switch (kind) {
    case 'pglite':
      return true;
    case 'postgres':
    case 'rust':
      return false;
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
}

function isPostgresKind(kind: BrainEngine['kind']): boolean {
  switch (kind) {
    case 'postgres':
      return true;
    case 'pglite':
    case 'rust':
      return false;
    default: {
      const unreachable: never = kind;
      void unreachable;
      return false;
    }
  }
}

export interface DetectedLiveAutopilot {
  source: 'local_daemon' | 'notifier_resident';
  resident_kind: string;
  pid: number | null;
  heartbeat_age_seconds: number | null;
  stale_after_seconds: number | null;
  phase: 'cycle' | 'sleep' | null;
  next_tick_at: string | null;
}

export interface LiveAutopilotGuardDeps {
  probeLocal?: () => LiveAutopilotStatus;
  readNotifier?: (engine: BrainEngine, sourceId: string) => Promise<NotifierBlock | null>;
  readLease?: (engine: BrainEngine, sourceId: string) => Promise<DrainLeaseReading | null>;
  lockProbeDeps?: AutopilotLockProbeDeps;
  brainId?: string;
  explicitBrain?: string | null;
  hostConfig?: { engine?: string; database_url?: string } | null;
  hostFileConfig?: { engine?: string; database_url?: string; database_path?: string } | null;
  hostEnvFile?: Record<string, string> | null;
  readWorkers?: () => Array<{ queue: string }>;
  isInMemoryEngine?: (engine: BrainEngine) => boolean;
}

export interface PreconnectGuardDeps {
  probeLocal?: () => LiveAutopilotStatus;
  inspectPgliteHolder?: (databasePath: string) => LockHolderInfo;
  lockProbeDeps?: AutopilotLockProbeDeps;
  brainId?: string;
  explicitBrain?: string | null;
  cwd?: string;
  env?: Record<string, string | undefined>;
}

/**
 * True only for bare unscoped `gbrain sync` (zero flags, or `--json` only).
 * Any scoping, execution-mode, recovery, deadline, or `--foreground` flag
 * returns false so explicit caller intent is always honored.
 */
export function isBareSyncArgs(args: readonly string[]): boolean {
  for (const arg of args) {
    if (arg !== '--json') return false;
  }
  return true;
}

/** True when the caller explicitly requested synchronous waiting, a runtime budget, or a targeted recovery/full run. */
export function hasExplicitWaitOrBudgetArgs(args: readonly string[]): boolean {
  return args.some((a) =>
    a === '--foreground'
    || a === '--timeout'
    || a === '--hard-deadline'
    || a === '--no-hard-deadline'
    || a === '--full'
    || a === '--retry-failed'
    || a === '--reset-checkpoint',
  );
}

function brainFlagPrefix(brain: string | null | undefined): string {
  if (!brain) return '';
  const quoted = /^[\w@%+=:,./-]+$/.test(brain) ? brain : `'${brain.replace(/'/g, `'\\''`)}'`;
  return `--brain ${quoted} `;
}

function formatAutopilotNextCommands(
  brain: string | null | undefined,
  sourceId: string | null,
  hasSourceTarget: boolean,
): {
  statusCmd: string;
  jobsCmd: string;
  verifyCmd: string;
  foregroundCmd: string;
  checkLine: string;
  overrideLine: string;
} {
  const b = brainFlagPrefix(brain);
  const statusCmd = hasSourceTarget && sourceId
    ? `gbrain ${b}sync status --source ${sourceId} --json`
    : `gbrain ${b}status --section sync --json`;
  const statusShort = hasSourceTarget && sourceId
    ? `gbrain ${b}sync status --source ${sourceId}`
    : `gbrain ${b}status --section sync`;
  const jobsCmd = `gbrain ${b}jobs list --name sync --json`;
  const jobsShort = `gbrain ${b}jobs list --name sync`;
  const verifyCmd = `gbrain ${b}get <slug>`;
  const foregroundCmd = hasSourceTarget && sourceId
    ? `gbrain ${b}sync --foreground --source ${sourceId}`
    : `gbrain ${b}sync --foreground`;
  const checkLine = `  Check fast:   ${statusShort}  |  ${jobsShort}  |  ${verifyCmd}`;
  const overrideLine = hasSourceTarget && sourceId
    ? `  Run inline:   gbrain ${b}sync --foreground  (or target one source: gbrain ${b}sync --foreground --source ${sourceId})`
    : `  Run inline:   gbrain ${b}sync --foreground  (or target one source: gbrain ${b}sync --foreground --source <id>)`;
  return { statusCmd, jobsCmd, verifyCmd, foregroundCmd, checkLine, overrideLine };
}

function sameDatabaseUrlTarget(a: string | null | undefined, b: string | null | undefined): boolean {
  const ta = a?.trim() || null;
  const tb = b?.trim() || null;
  if (!ta || !tb) return false;
  if (ta === tb) return true;
  const fpA = databaseUrlFingerprint(ta);
  const fpB = databaseUrlFingerprint(tb);
  return fpA !== null && fpA === fpB;
}

function activePostgresUrlForEngine(
  engine: BrainEngine,
  cfg: { database_url?: string } | null | undefined,
  deps: LiveAutopilotGuardDeps,
): string | null {
  if (deps.hostConfig !== undefined) return deps.hostConfig?.database_url?.trim() || null;
  const connected = (engine as { connectedDatabaseUrl?: string }).connectedDatabaseUrl?.trim();
  return connected || cfg?.database_url?.trim() || null;
}

function resolvePersistedPostgresHostConfig(deps: LiveAutopilotGuardDeps): {
  url: string | null;
  source: 'env_file' | 'config_file' | null;
  conflictingEngine: boolean;
} {
  const fileCfg = deps.hostFileConfig !== undefined ? deps.hostFileConfig : loadConfigFileOnly();
  const envFileValues = deps.hostEnvFile !== undefined
    ? deps.hostEnvFile
    : (deps.hostFileConfig !== undefined ? null : readGbrainEnvFileValues(configDir));
  const envFileUrl = envFileValues
    ? (envFileValues.GBRAIN_DATABASE_URL?.trim() || envFileValues.DATABASE_URL?.trim() || null)
    : null;
  const fileUrl = fileCfg?.database_url?.trim() || null;
  const configuredEngine = fileCfg?.engine as BrainEngine['kind'] | undefined;
  const configuredNonPostgres = configuredEngine !== undefined && !isPostgresKind(configuredEngine);
  const conflictingEngine = !envFileUrl && (
    configuredNonPostgres
    || Boolean(!configuredEngine && fileCfg?.database_path && !fileUrl)
  );
  if (envFileUrl) return { url: envFileUrl, source: 'env_file', conflictingEngine: false };
  if (fileUrl) return { url: fileUrl, source: 'config_file', conflictingEngine };
  return { url: null, source: null, conflictingEngine };
}

function envFileEditedAfterDaemonStart(pid: number): boolean {
  try {
    const envMtimeMs = statSync(join(configDir(), '.env')).mtimeMs;
    const procStartMs = statSync(`/proc/${pid}`).ctimeMs;
    return Number.isFinite(envMtimeMs) && Number.isFinite(procStartMs) && envMtimeMs > procStartMs + 1_000;
  } catch { // silent-read-ok: /proc or .env stat unavailable on this platform
    return false;
  }
}

function localHostScopeMatchesEngine(
  engine: BrainEngine,
  deps: LiveAutopilotGuardDeps,
): { ok: boolean; cfg: { engine?: string; database_url?: string } | null } {
  const brainId = deps.brainId ?? resolveBrainId(getCliOptions().brain);
  if (brainId !== 'host') return { ok: false, cfg: null };
  const isInMemory = deps.isInMemoryEngine
    ? deps.isInMemoryEngine(engine)
    : isSingleOwnerKind(engine.kind) && !managedFilesystemDatastorePath(engine);
  if (isInMemory) return { ok: false, cfg: null };
  const cfg = deps.hostConfig !== undefined ? deps.hostConfig : loadConfig();
  if (cfg?.engine && cfg.engine !== engine.kind) return { ok: false, cfg };
  return { ok: true, cfg };
}

async function corroborateLegacyPostgresAutopilotByPid(
  engine: BrainEngine,
  autopilotPid: number,
): Promise<boolean> {
  if (!hasCapability(engine, 'raw_sql')) return false;
  let hostId: string | null = null;
  try {
    hostId = existingHostIdFor(engine);
  } catch { // silent-read-ok: missing or unreadable host.json means same-host DB corroboration is unavailable
    return false;
  }
  if (!hostId) return false;
  const self = consumerIdentity();
  const consumersProbe = await probeRead(() => listHostConsumers(engine, hostId));
  if (
    consumersProbe.ok
    && consumersProbe.value.some(
      (c) => c.liveness === 'live' && !c.self && !consumerRowProvablyDead(c, self) && c.kind === 'autopilot' && c.pid === autopilotPid,
    )
  ) {
    return true;
  }
  const rowsProbe = await probeRead(() => engine.readNotifierStatusRows(null));
  return Boolean(
    rowsProbe.ok
    && rowsProbe.value.some(
      (r) =>
        r.owner_host_id === hostId
        && truthy(r.lease_live)
        && r.owner_kind === 'autopilot'
        && r.owner_pid !== null
        && Number(r.owner_pid) === autopilotPid,
    ),
  );
}

async function hasLiveSameHostWorkerPostgresEvidence(engine: BrainEngine): Promise<boolean> {
  if (!hasCapability(engine, 'raw_sql')) return false;
  let hostId: string | null = null;
  try {
    hostId = existingHostIdFor(engine);
  } catch { // silent-read-ok: missing or unreadable host.json means same-host DB corroboration is unavailable
    return false;
  }
  if (!hostId) return false;
  const self = consumerIdentity();
  const consumersProbe = await probeRead(() => listHostConsumers(engine, hostId));
  if (
    consumersProbe.ok
    && consumersProbe.value.some(
      (c) =>
        c.liveness === 'live'
        && !c.self
        && !consumerRowProvablyDead(c, self)
        && (c.kind === 'autopilot' || c.kind === 'jobs'),
    )
  ) {
    return true;
  }
  const rowsProbe = await probeRead(() => engine.readNotifierStatusRows(null));
  return Boolean(
    rowsProbe.ok
    && rowsProbe.value.some(
      (r) =>
        r.owner_host_id === hostId
        && truthy(r.lease_live)
        && (r.owner_kind === 'autopilot' || r.owner_kind === 'jobs-worker' || r.owner_kind === 'jobs'),
    ),
  );
}

async function localAutopilotMatchesPostgresEngine(
  engine: BrainEngine,
  localResult: Extract<LiveAutopilotStatus, { live: true }>,
  cfg: { engine?: string; database_url?: string } | null,
  deps: LiveAutopilotGuardDeps,
): Promise<boolean> {
  if (localResult.engine && localResult.engine !== engine.kind) return false;
  const activeUrl = activePostgresUrlForEngine(engine, cfg, deps);

  // Tier 1: Authoritative target metadata written by the live autopilot daemon's heartbeat.
  if (localResult.db_url_sha256) {
    const activeFp = activeUrl ? databaseUrlFingerprint(activeUrl) : null;
    if (!activeFp || localResult.db_url_sha256 !== activeFp) return false;
    if (localResult.brain_id && typeof engine.readPersistenceBrainId === 'function') {
      const brainIdProbe = await probeRead(() => engine.readPersistenceBrainId());
      if (brainIdProbe.ok && brainIdProbe.value && brainIdProbe.value !== localResult.brain_id) return false;
    }
    return true;
  }
  if (localResult.brain_id) {
    if (typeof engine.readPersistenceBrainId !== 'function') return false;
    const brainIdProbe = await probeRead(() => engine.readPersistenceBrainId());
    return Boolean(brainIdProbe.ok && brainIdProbe.value && brainIdProbe.value === localResult.brain_id);
  }

  // Tier 2: Persisted host config (~/.gbrain/.env + ~/.gbrain/config.json) for pre-restart/legacy daemons.
  const persisted = resolvePersistedPostgresHostConfig(deps);
  if (persisted.conflictingEngine) return false;
  if (persisted.url) {
    if (!activeUrl || !sameDatabaseUrlTarget(activeUrl, persisted.url)) return false;
    if (persisted.source === 'env_file' && deps.hostEnvFile === undefined && envFileEditedAfterDaemonStart(localResult.pid)) {
      return await corroborateLegacyPostgresAutopilotByPid(engine, localResult.pid);
    }
    return true;
  }

  // Tier 3: Pure container-env Postgres host running a legacy/pre-restart daemon without target metadata.
  // Require PID-pinned DB evidence tying THIS autopilot process to THIS database; never trust host paths.
  return await corroborateLegacyPostgresAutopilotByPid(engine, localResult.pid);
}

async function resolveLocalAutopilotForEngine(
  engine: BrainEngine,
  deps: LiveAutopilotGuardDeps,
): Promise<{ applicable: boolean; localResult: LiveAutopilotStatus | null }> {
  const brainId = deps.brainId ?? resolveBrainId(getCliOptions().brain);
  if (brainId !== 'host') return { applicable: false, localResult: null };

  if (deps.probeLocal) {
    const localResult = deps.probeLocal();
    if (isPostgresKind(engine.kind)) {
      if (localResult.live && (localResult.engine || localResult.db_url_sha256 || localResult.brain_id)) {
        const cfg = deps.hostConfig !== undefined ? deps.hostConfig : loadConfig();
        const matched = await localAutopilotMatchesPostgresEngine(engine, localResult, cfg, deps);
        if (!matched) return { applicable: false, localResult: null };
      } else if (localResult.live && deps.hostConfig !== undefined && deps.hostFileConfig !== undefined) {
        const persisted = resolvePersistedPostgresHostConfig(deps);
        const activeUrl = deps.hostConfig?.database_url?.trim() || null;
        if (persisted.conflictingEngine) return { applicable: false, localResult: null };
        if (!activeUrl || !sameDatabaseUrlTarget(activeUrl, persisted.url)) {
          return { applicable: false, localResult: null };
        }
      }
    }
    return { applicable: true, localResult };
  }

  const scope = localHostScopeMatchesEngine(engine, deps);
  if (!scope.ok) return { applicable: false, localResult: null };

  const localResult = probeLiveAutopilot();
  if (!isPostgresKind(engine.kind)) {
    if (localResult.live && localResult.engine && localResult.engine !== engine.kind) {
      return { applicable: false, localResult: null };
    }
    return { applicable: true, localResult };
  }

  // Always preserve non-live local status (paused/disabled/stale_heartbeat/dead_pid) so
  // isRejectedLocalResident blocks this GBRAIN_HOME's own DB notifier row even on
  // env-overridden Postgres hosts where config.json holds another engine or URL.
  if (!localResult.live) {
    return { applicable: true, localResult };
  }

  const matched = await localAutopilotMatchesPostgresEngine(engine, localResult, scope.cfg, deps);
  return matched ? { applicable: true, localResult } : { applicable: false, localResult: null };
}

async function localHostMatchesEngineForWorkers(
  engine: BrainEngine,
  deps: LiveAutopilotGuardDeps,
): Promise<boolean> {
  const scope = localHostScopeMatchesEngine(engine, deps);
  if (!scope.ok) return false;
  if (!isPostgresKind(engine.kind)) return true;
  const persisted = resolvePersistedPostgresHostConfig(deps);
  if (persisted.conflictingEngine) return false;
  const activeUrl = activePostgresUrlForEngine(engine, scope.cfg, deps);
  if (persisted.url) {
    return Boolean(activeUrl && sameDatabaseUrlTarget(activeUrl, persisted.url));
  }
  return await hasLiveSameHostWorkerPostgresEvidence(engine);
}

const truthy = (v: unknown): boolean => v === true || v === 't' || v === 1;

function localAutopilotPidVerified(pid: number, deps: LiveAutopilotGuardDeps): boolean {
  if (pid === process.pid) return residentNotifier() !== null;
  const holder = classifyAutopilotLockHolder(pid, process.pid, deps.lockProbeDeps);
  return holder.state === 'alive-autopilot' || holder.state === 'alive-unknown';
}

function notifierRowLive(
  engine: BrainEngine,
  row: { owner_kind?: string | null; owner_host_id: string | null; owner_pid: number | null; lease_live: unknown },
  deps: LiveAutopilotGuardDeps,
): boolean {
  if (!row.owner_host_id) return false;
  if (!isSingleOwnerKind(engine.kind)) return truthy(row.lease_live);
  const pid = row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid);
  if (pid === null || row.owner_host_id !== hostIdFor(engine)) return false;
  if (row.owner_kind === 'autopilot') return localAutopilotPidVerified(pid, deps);
  if (pid === process.pid) return residentNotifier() !== null;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isRejectedLocalResident(
  engine: BrainEngine,
  localResult: LiveAutopilotStatus | null,
  ownerKind: string | null | undefined,
  ownerHostId: string | null | undefined,
  ownerPid: number | null | undefined,
): boolean {
  if (!localResult || localResult.live) return false;
  if (!ownerHostId || ownerHostId !== hostIdFor(engine)) return false;
  // A paused or disabled host autopilot daemon keeps its resident notifier process alive
  // while skipping cycles; never let that same host's autopilot DB row override the pause.
  if ((localResult.reason === 'paused' || localResult.reason === 'disabled') && ownerKind === 'autopilot') {
    return true;
  }
  if (
    (localResult.reason === 'stale_heartbeat' || localResult.reason === 'dead_pid' || localResult.reason === 'foreign_pid' || localResult.reason === 'self')
    && localResult.pid != null
    && ownerPid != null
    && Number(ownerPid) === localResult.pid
  ) {
    return true;
  }
  return false;
}

export async function detectLiveAutopilotForSync(
  engine: BrainEngine,
  sourceId: string,
  deps: LiveAutopilotGuardDeps = {},
): Promise<{ autopilot: DetectedLiveAutopilot; notifier: NotifierBlock | null } | null> {
  const canReadRawNotifier = Boolean(deps.readNotifier) || hasCapability(engine, 'raw_sql');
  const readNotifier = deps.readNotifier ?? readNotifierBlock;

  const { applicable: localApplicable, localResult } = await resolveLocalAutopilotForEngine(engine, deps);
  if (localApplicable && localResult?.live) {
    const notifierProbe = canReadRawNotifier
      ? await probeRead(() => readNotifier(engine, sourceId))
      : ({ ok: true, value: null } as const);
    return {
      autopilot: {
        source: 'local_daemon',
        resident_kind: 'autopilot',
        pid: localResult.pid,
        heartbeat_age_seconds: localResult.heartbeat_age_seconds,
        stale_after_seconds: localResult.stale_after_seconds,
        phase: localResult.phase,
        next_tick_at: localResult.next_tick_at,
      },
      notifier: notifierProbe.ok ? notifierProbe.value : null,
    };
  }

  // Without raw_sql (e.g., Rust engine), skip raw-SQL DB notifier reads so this
  // optional guard never triggers an unhandled capability refusal.
  if (!canReadRawNotifier) return null;

  // Secondary check: DB-level live, non-stalled autopilot notifier resident for this source
  // (catches multi-container Postgres deployments where autopilot runs on another host).
  const notifierProbe = await probeRead(() => readNotifier(engine, sourceId));
  const notifier = notifierProbe.ok ? notifierProbe.value : null;
  if (
    notifier?.resident?.live
    && notifier.resident.kind === 'autopilot'
    && !notifier.stalled
    && !isRejectedLocalResident(engine, localResult, notifier.resident.kind, notifier.resident.host_id, notifier.resident.pid)
  ) {
    const sameSingleOwnerHost = isSingleOwnerKind(engine.kind)
      && notifier.resident.host_id === hostIdFor(engine)
      && notifier.resident.pid !== null;
    if (!sameSingleOwnerHost || localAutopilotPidVerified(notifier.resident.pid!, deps)) {
      return {
        autopilot: {
          source: 'notifier_resident',
          resident_kind: 'autopilot',
          pid: notifier.resident.pid,
          heartbeat_age_seconds: null,
          stale_after_seconds: null,
          phase: null,
          next_tick_at: null,
        },
        notifier,
      };
    }
  }

  // Tertiary check (managed Postgres): a live, non-stalled resident notifier (e.g. serve or jobs)
  // actively watching this source's commits keeps it synced automatically even if autopilot's
  // lockfile lives in another container or home directory.
  if (
    isPostgresKind(engine.kind)
    && hasCapability(engine, 'managed_persistence')
    && notifier?.resident?.live
    && !notifier.stalled
    && notifier.observed_at !== null
    && !isRejectedLocalResident(engine, localResult, notifier.resident.kind, notifier.resident.host_id, notifier.resident.pid)
  ) {
    const managedProbe = await probeRead(() => readManagedMode(engine));
    if (managedProbe.ok && managedProbe.value) {
      return {
        autopilot: {
          source: 'notifier_resident',
          resident_kind: notifier.resident.kind,
          pid: notifier.resident.pid,
          heartbeat_age_seconds: null,
          stale_after_seconds: null,
          phase: null,
          next_tick_at: null,
        },
        notifier,
      };
    }
  }

  // Scoped DB fallback: only inspect notifier rows matching THIS sourceId so an
  // autopilot notifier watching a different source never vouches for this one.
  if (!deps.readNotifier) {
    const rowsProbe = await probeRead(() => engine.readNotifierStatusRows([sourceId]));
    const rows = rowsProbe.ok ? rowsProbe.value : [];
    for (const row of rows) {
      if (row.owner_kind !== 'autopilot') continue;
      if (row.reason === 'notifier_stalled' || row.state === 'operator_blocked') continue;
      if (isRejectedLocalResident(engine, localResult, row.owner_kind, row.owner_host_id, row.owner_pid)) continue;
      if (!notifierRowLive(engine, row, deps)) continue;
      return {
        autopilot: {
          source: 'notifier_resident',
          resident_kind: 'autopilot',
          pid: row.owner_pid === null || row.owner_pid === undefined ? null : Number(row.owner_pid),
          heartbeat_age_seconds: null,
          stale_after_seconds: null,
          phase: null,
          next_tick_at: null,
        },
        notifier,
      };
    }
  }

  return null;
}

/**
 * Pre-connect fast path for PGLite host brains whose exclusive DB lock is
 * currently held by a live local `gbrain autopilot` daemon. Runs before
 * `maybeDelegateSyncToPersistence` / `connectEngine` in `src/cli/main.ts` so
 * bare `gbrain sync` returns immediately instead of blocking in `runDrain` or
 * failing on the exclusive PGLite file lock.
 */
function extractAutopilotRepoFromCommand(command: string | null): string | null {
  if (!command) return null;
  const tokens = command.trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    let candidate: string | null = null;
    const repoEqMatch = /^--repo=(.+)$/.exec(tok);
    if (repoEqMatch) {
      candidate = repoEqMatch[1]!;
    } else if (tok === '--repo' && i + 1 < tokens.length && !tokens[i + 1]!.startsWith('-')) {
      candidate = tokens[i + 1]!;
    }
    if (!candidate) continue;
    const unquoted = candidate.replace(/^['"]|['"]$/g, '');
    const native = msysToNativePath(unquoted);
    if (isAbsolute(native) && existsSync(native)) return native;
  }
  return null;
}

function cwdMatchesAutopilotRepoRoot(cwd: string, repoPath: string): boolean {
  try {
    return canonicalFilesystemPath(msysToNativePath(cwd)) === canonicalFilesystemPath(msysToNativePath(repoPath));
  } catch { // silent-read-ok: fail closed to false when path cannot be canonicalized
    return false;
  }
}

export async function maybeHandlePreconnectLiveAutopilotBareSync(
  hostConfig: GBrainConfig | null,
  args: string[],
  deps: PreconnectGuardDeps = {},
): Promise<boolean> {
  if (!isBareSyncArgs(args)) return false;
  const env = deps.env ?? process.env;
  if (env.GBRAIN_SOURCE) return false;
  const cwd = deps.cwd ?? process.cwd();
  try {
    const engineFreeSource = resolveSourceIdEngineFree(null, cwd, { env: env.GBRAIN_SOURCE });
    if (engineFreeSource) return false;
  } catch { // silent-read-ok: fail open to normal CLI path so invalid source env/dotfile surfaces its refusal
    return false;
  }
  const explicitBrain = deps.explicitBrain !== undefined ? deps.explicitBrain : getCliOptions().brain;
  const brainId = deps.brainId ?? resolveBrainId(explicitBrain);
  if (brainId !== 'host') return false;
  if (localBrainEngine(hostConfig) !== 'pglite' || !hostConfig?.database_path) return false;

  const local = (deps.probeLocal ?? probeLiveAutopilot)();
  if (!local.live) return false;

  const holder = (deps.inspectPgliteHolder ?? inspectLockHolder)(hostConfig.database_path);
  if (!holder.held || holder.pid !== local.pid) return false;

  // Confirm cwd is the exact repo root this PGLite autopilot syncs.
  // Subdirectories could be separately registered scoped sources (#4342) without a
  // .gbrain-source file, and separate checkouts/unknown daemon repos cannot be verified
  // without opening the DB; fail open on all of them instead of exiting 0.
  const autopilotRepoPath = local.repo_path
    ?? extractAutopilotRepoFromCommand((deps.lockProbeDeps?.readProcessCommand ?? readProcessCommand)(local.pid));
  if (!autopilotRepoPath) return false;
  if (!cwdMatchesAutopilotRepoRoot(cwd, autopilotRepoPath)) return false;

  const jsonOut = args.includes('--json');
  const autopilotDesc = `PID ${local.pid}, heartbeat ${local.heartbeat_age_seconds}s ago`;
  const headerLine = `Autopilot is already running (${autopilotDesc}) and holds the PGLite database lock — skipping blocking foreground sync.`;
  const stateLine = '  Autopilot keeps this brain synced on its active background cycle.';
  const cmds = formatAutopilotNextCommands(explicitBrain, null, false);
  const humanLines = [headerLine, stateLine, cmds.checkLine, cmds.overrideLine];

  if (jsonOut) {
    const payload = {
      status: 'delegated_to_autopilot' as const,
      action: 'active' as const,
      source_id: null,
      managed: null,
      autopilot: {
        live: true as const,
        source: 'local_daemon' as const,
        resident_kind: 'autopilot',
        pid: local.pid,
        heartbeat_age_seconds: local.heartbeat_age_seconds,
        stale_after_seconds: local.stale_after_seconds,
        phase: local.phase,
        next_tick_at: local.next_tick_at,
      },
      next: {
        status_command: cmds.statusCmd,
        jobs_command: cmds.jobsCmd,
        verify_page_command: cmds.verifyCmd,
        foreground_command: cmds.foregroundCmd,
      },
      message: `${headerLine} ${stateLine.trim()}`,
    };
    await writeJsonDocument(JSON.stringify(payload));
    for (const line of humanLines) process.stderr.write(line + '\n');
  } else {
    for (const line of humanLines) console.log(line);
  }

  return true;
}

async function boundedGitProbe<T>(localPath: string, fn: (nativePath: string) => Promise<T>): Promise<T | null> {
  const nativePath = msysToNativePath(localPath);
  if (!existsSync(nativePath)) return null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race<ProbeResult<T>>([
      probeRead(() => fn(nativePath)),
      new Promise<ProbeResult<T>>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, error: 'git_probe_timeout' }), HEAD_PROBE_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    return res.ok ? res.value : null;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function boundedRevParseHead(localPath: string): Promise<string | null> {
  return boundedGitProbe(localPath, (p) => revParseHead(p));
}

async function boundedHasGitRemote(localPath: string): Promise<boolean> {
  const remotes = await boundedGitProbe(localPath, (p) => git(p, ['remote']));
  return typeof remotes === 'string' && remotes.trim().length > 0;
}

function sameLocalPath(a: string, b: string): boolean {
  try {
    return canonicalFilesystemPath(msysToNativePath(a)) === canonicalFilesystemPath(msysToNativePath(b));
  } catch {
    return msysToNativePath(a) === msysToNativePath(b);
  }
}

async function hasQueueWorkerForAutopilot(
  engine: BrainEngine,
  detected: { autopilot: DetectedLiveAutopilot },
  deps: LiveAutopilotGuardDeps,
): Promise<boolean> {
  if (!hasCapability(engine, 'minion_queue')) return false;
  if (isSingleOwnerKind(engine.kind)) return false;

  // 1. A live `jobs-worker` resident notifier IS a Minion queue worker.
  if (detected.autopilot.resident_kind === 'jobs-worker' || detected.autopilot.resident_kind === 'jobs') {
    return true;
  }

  // 2. Local worker registry confirms a live `gbrain jobs work` process on queue 'default'
  //    for this brain (covers standalone, supervised, and autopilot-spawned workers).
  if (
    deps.readWorkers !== undefined
    || detected.autopilot.source === 'local_daemon'
    || await localHostMatchesEngineForWorkers(engine, deps)
  ) {
    const readW = deps.readWorkers ?? (() => readWorkers(() => null));
    try {
      if (readW().some((w) => w.queue === 'default')) return true;
    } catch { // silent-read-ok: unreadable worker registry means worker liveness is unproven; fall through to DB checks
    }
  }

  // 3. DB-level worker evidence for multi-host Postgres where the worker runs on another host:
  //    a live `jobs-worker` notifier lease on any source, or an actively locked healthy job
  //    on queue 'default' (`wedge.active_healthy > 0`).
  if (hasCapability(engine, 'raw_sql')) {
    const rowsProbe = await probeRead(() => engine.readNotifierStatusRows(null));
    if (
      rowsProbe.ok
      && rowsProbe.value.some((r) => (r.owner_kind === 'jobs-worker' || r.owner_kind === 'jobs') && truthy(r.lease_live))
    ) {
      return true;
    }
    const statsProbe = await probeRead(() => new MinionQueue(engine).getStats({ queue: 'default' }));
    if (statsProbe.ok && (statsProbe.value.wedge?.active_healthy ?? 0) > 0) {
      return true;
    }
  }

  return false;
}

const toIso = (v: Date | string | null | undefined): string | null => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v.toISOString();
  const ms = Date.parse(String(v));
  return Number.isFinite(ms) ? new Date(ms).toISOString() : String(v);
};

/**
 * Intercepts bare `gbrain sync` (with optional `--json`) when a live autopilot
 * daemon or autopilot notifier resident is actively syncing the resolved source.
 * Returns true when handled (caller returns exit 0); false falls through to normal sync.
 */
export async function maybeHandleLiveAutopilotBareSync(
  engine: BrainEngine,
  args: string[],
  deps: LiveAutopilotGuardDeps = {},
): Promise<boolean> {
  if (!isBareSyncArgs(args)) return false;
  // Engines without raw_sql (e.g., Rust) cannot read SQL notifier/source tables; fail open cleanly.
  if (!hasCapability(engine, 'raw_sql')) return false;

  // Fail open on source resolution errors (e.g., invalid GBRAIN_SOURCE) so the
  // normal CLI path surfaces its canonical refusal instead of substituting 'default'.
  const resolvedProbe = await probeRead(async () => {
    const { resolveSourceWithTier } = await import('../../core/source-resolver.ts');
    return await resolveSourceWithTier(engine, null);
  });
  if (!resolvedProbe.ok) return false;
  const resolved = resolvedProbe.value;
  const sourceId = resolved.source_id;

  // Enforce #4583 default-write guard before delegating: on a bulk-non-default brain,
  // bare sync falling through to seed_default must fail open to resolveCliSyncSource's
  // refusal instead of queuing or reporting success for 'default'.
  if (resolved.tier === 'seed_default') {
    const guardProbe = await probeRead(async () => {
      const { assessDefaultWriteGuard, defaultWriteAllowedByEnv } = await import('../../core/source-resolver.ts');
      if (defaultWriteAllowedByEnv()) return false;
      return (await assessDefaultWriteGuard(engine)).shouldGuard;
    });
    if (!guardProbe.ok || guardProbe.value) return false;
  }

  // Mirror run.ts: company-brain sources (or incompatible profile refusals) stay on
  // the normal sync path so their policy and refusals are never bypassed.
  const companyProbe = await probeRead(() => getCompanyBrainProfile(engine, sourceId));
  if (!companyProbe.ok || companyProbe.value !== null) return false;

  const detected = await detectLiveAutopilotForSync(engine, sourceId, deps);
  if (!detected) return false;

  const canManagePersistence = hasCapability(engine, 'managed_persistence');
  const canReadLease = Boolean(deps.readLease) || hasCapability(engine, 'raw_sql');
  const readLease = deps.readLease ?? readLiveDrainLease;

  const [sourceProbe, leaseProbe, managedProbe] = await Promise.all([
    probeRead<SourceDetailRow | null>(() => engine.getSource(sourceId)),
    canReadLease ? probeRead(() => readLease(engine, sourceId)) : Promise.resolve({ ok: true, value: null } as const),
    canManagePersistence ? probeRead(() => readManagedMode(engine)) : Promise.resolve({ ok: true, value: false } as const),
  ]);

  // Propagate storage_error / malformed persistence singleton by failing open to normal sync.
  if (!managedProbe.ok) return false;
  if (!sourceProbe.ok) return false;

  const sourceRow = sourceProbe.value;
  const liveLease = leaseProbe.ok ? leaseProbe.value : null;
  const managed = managedProbe.value;
  const parsedConfig = sourceRow?.config ?? {};

  // Sources explicitly opted out of automatic sync must never be deferred to autopilot.
  if (parsedConfig?.syncEnabled === false) return false;

  // Single-owner PGLite autopilot runs inline on its configured brainDir (no Postgres
  // minion fan-out worker): if bare sync resolved a different registered checkout not
  // watched by a live notifier, fail open so normal synchronous sync updates that source.
  if (
    detected.autopilot.source === 'local_daemon'
    && isSingleOwnerKind(engine.kind)
    && sourceId !== 'default'
    && !(detected.notifier?.resident?.live && !detected.notifier.stalled)
  ) {
    const repoCfgProbe = await probeRead(() => engine.getConfig('sync.repo_path'));
    const autopilotRepoPath = repoCfgProbe.ok ? repoCfgProbe.value : null;
    if (!autopilotRepoPath || !sourceRow?.local_path || !sameLocalPath(sourceRow.local_path, autopilotRepoPath)) {
      return false;
    }
  }

  const isConnector = isConnectorSourceKind(parsedConfig?.kind);
  const [
    headCommit,
    hasLocalRemote,
    pullDisabled,
    chunkerVersionProbe,
    workingTreeCfgProbe,
    managedFailuresProbe,
    managedHoldsProbe,
  ] = await Promise.all([
    sourceRow?.local_path ? boundedRevParseHead(sourceRow.local_path) : Promise.resolve(null),
    !managed && sourceRow?.local_path ? boundedHasGitRemote(sourceRow.local_path) : Promise.resolve(false),
    !managed ? automaticGitPullDisabled(engine) : Promise.resolve(true),
    probeRead(() => readChunkerVersion(engine, sourceId)),
    probeRead(() => engine.getConfig('sync.include_working_tree')),
    managed && canManagePersistence
      ? probeRead(() => readManagedSyncFailures(engine, [sourceId]))
      : Promise.resolve({ ok: true, value: [] } as const),
    managed && canManagePersistence
      ? probeRead(() => readGitSourceHolds(engine, { sourceIds: [sourceId] }))
      : Promise.resolve({ ok: true, value: [] } as const),
  ]);

  const hasRemote = !managed && (sourceConfigHasRemoteUrl(parsedConfig) || hasLocalRemote);
  const allowPull = !managed && !pullDisabled && hasRemote;
  const lastSyncAtIso = toIso(sourceRow?.last_sync_at);

  const currentChunker = chunkerStamp();
  const chunkerNeedsReindex = !chunkerVersionProbe.ok || chunkerVersionProbe.value !== currentChunker;
  const workingTreeEnabled = !workingTreeCfgProbe.ok || workingTreeCfgProbe.value === 'true';
  const hasManagedHolds = managed
    ? (!managedHoldsProbe.ok || managedHoldsProbe.value.some((entry) => entry.holds.length > 0))
    : false;
  const hasPendingFailures = managed
    ? (!managedFailuresProbe.ok || managedFailuresProbe.value.length > 0 || hasManagedHolds)
    : unacknowledgedSyncFailures().some((f) => f.source_id === sourceId);

  const headMatches = headCommit !== null && sourceRow?.last_commit === headCommit;
  // Only declare already_up_to_date when HEAD matches last_commit AND no remote pull,
  // chunker upgrade, working-tree import, managed file hold, or pending sync failure remains.
  const upToDate = headMatches
    && !allowPull
    && !chunkerNeedsReindex
    && !workingTreeEnabled
    && !hasPendingFailures;

  let action: 'already_up_to_date' | 'queued' | 'coalesced' | 'nudged' | 'active' = 'active';
  let jobId: number | undefined;
  let markerInfo: { intent: string; wanted_head: string | null; generation: number } | undefined;

  if (upToDate) {
    action = 'already_up_to_date';
  } else if (sourceRow && (sourceRow.local_path || isConnector)) {
    if (!hasCapability(engine, 'raw_sql')) return false;
    const workerBacked = await hasQueueWorkerForAutopilot(engine, detected, deps);
    const markerIntent = allowPull ? 'pull' : 'freshness';

    // Without a Minion worker, a freshness marker whose wanted_head equals last_commit
    // is excluded by readDueMarkers; fail open so equal-HEAD work (stale chunker,
    // working-tree edits, held files, or pending failures) runs synchronously instead
    // of being silently dropped.
    if (!workerBacked && markerIntent === 'freshness' && headMatches) {
      return false;
    }

    const handoffProbe = await probeRead(async () => {
      const recorded = await recordTriggerMarker(engine, {
        sourceId,
        intent: markerIntent,
        requestedBy: 'sync_trigger',
      });
      if (!recorded) return null;
      if (!workerBacked) {
        // Inline/PGLite autopilot or minion_mode=off has no jobs worker: explicitly clear
        // any prior job_id preserved by upsertMarker's COALESCE so readOwedMarkers drains it.
        if (recorded.marker.job_id !== null) {
          await attachMarkerJob(engine, recorded.marker.source_id, recorded.marker.intent, recorded.marker.generation, null);
        }
        return { recorded, job: null };
      }
      const job = await new MinionQueue(engine).add('sync', {
        sourceId,
        noPull: !allowPull,
        noExtract: false,
        auto_embed_backfill: true,
        embed_reason: 'sync_trigger',
      }, { priority: -10, maxPending: 1 });
      await attachMarkerJob(engine, recorded.marker.source_id, recorded.marker.intent, recorded.marker.generation, job.id);
      return { recorded, job };
    });

    // Never swallow a failed handoff as exit 0: fail open so normal foreground sync runs
    // or surfaces the underlying storage/queue error.
    if (!handoffProbe.ok || !handoffProbe.value) return false;

    const { recorded, job } = handoffProbe.value;
    markerInfo = {
      intent: recorded.marker.intent,
      wanted_head: recorded.marker.wanted_head,
      generation: recorded.marker.generation,
    };
    if (job) {
      jobId = job.id;
      action = job.coalesced ? 'coalesced' : 'queued';
    } else {
      action = 'nudged';
    }
  }

  endSyncDispatchRead();

  const jsonOut = args.includes('--json');
  const { autopilot, notifier } = detected;
  const autopilotDesc = autopilot.source === 'local_daemon'
    ? `PID ${autopilot.pid}${autopilot.heartbeat_age_seconds !== null ? `, heartbeat ${autopilot.heartbeat_age_seconds}s ago` : ''}`
    : `live ${autopilot.resident_kind} notifier${autopilot.pid ? `, PID ${autopilot.pid}` : ''}`;

  const headerLine = `Autopilot is already running (${autopilotDesc}) and keeps the brain synced automatically — skipping blocking foreground sync.`;

  let stateLine: string;
  if (action === 'already_up_to_date' && headCommit) {
    stateLine = `  Source '${sourceId}' is already up to date at ${headCommit.slice(0, 8)}${lastSyncAtIso ? ` (last synced ${lastSyncAtIso})` : ''}.`;
  } else if (action === 'queued' && jobId !== undefined) {
    const commitRange = headCommit && sourceRow?.last_commit !== headCommit
      ? ` (${sourceRow?.last_commit ? `${sourceRow.last_commit.slice(0, 8)} → ` : ''}${headCommit.slice(0, 8)})`
      : allowPull
        ? ' (remote pull)'
        : '';
    stateLine = `  Source '${sourceId}'${commitRange}: queued background sync job #${jobId} for autopilot.`;
  } else if (action === 'coalesced' && jobId !== undefined) {
    stateLine = `  Source '${sourceId}' already has an active or queued sync job (#${jobId}); recorded a wanted marker${headCommit ? ` for ${headCommit.slice(0, 8)}` : ''}.`;
  } else if (action === 'nudged') {
    stateLine = `  Source '${sourceId}': recorded a ${markerInfo?.intent ?? 'freshness'} marker for autopilot's background sync loop${headCommit ? ` (${headCommit.slice(0, 8)})` : ''}.`;
  } else {
    stateLine = `  Source '${sourceId}' is managed by autopilot's background sync loop.`;
  }

  const holderLine = liveLease
    ? `  Active drainer: ${liveLease.holder.kind}${liveLease.holder.pid ? ` (PID ${liveLease.holder.pid})` : ''} holds the sync lease.`
    : null;

  const activeBrain = deps.explicitBrain !== undefined ? deps.explicitBrain : (deps.brainId && deps.brainId !== 'host' ? deps.brainId : getCliOptions().brain);
  const hasSourceTarget = Boolean(sourceRow && (sourceRow.local_path || isConnector));
  const cmds = formatAutopilotNextCommands(activeBrain, sourceId, hasSourceTarget);

  const humanLines = [headerLine, stateLine, ...(holderLine ? [holderLine] : []), cmds.checkLine, cmds.overrideLine];

  if (jsonOut) {
    const payload = {
      status: 'delegated_to_autopilot' as const,
      action,
      source_id: sourceId,
      managed,
      autopilot: {
        live: true as const,
        source: autopilot.source,
        resident_kind: autopilot.resident_kind,
        pid: autopilot.pid,
        heartbeat_age_seconds: autopilot.heartbeat_age_seconds,
        stale_after_seconds: autopilot.stale_after_seconds,
        phase: autopilot.phase,
        next_tick_at: autopilot.next_tick_at,
      },
      freshness: {
        last_commit: sourceRow?.last_commit ?? null,
        head_commit: headCommit,
        last_sync_at: lastSyncAtIso,
        up_to_date: upToDate,
        notifier_state: notifier?.state ?? null,
        drain_holder: liveLease ? { kind: liveLease.holder.kind, pid: liveLease.holder.pid, host: liveLease.holder.host } : null,
      },
      ...(jobId !== undefined ? { job_id: jobId } : {}),
      ...(markerInfo ? { intent: markerInfo.intent, wanted_head: markerInfo.wanted_head, marker_generation: markerInfo.generation } : {}),
      next: {
        status_command: cmds.statusCmd,
        jobs_command: cmds.jobsCmd,
        verify_page_command: cmds.verifyCmd,
        foreground_command: cmds.foregroundCmd,
      },
      message: `${headerLine} ${stateLine.trim()}`,
    };
    await writeJsonDocument(JSON.stringify(payload));
    for (const line of humanLines) process.stderr.write(line + '\n');
  } else {
    for (const line of humanLines) console.log(line);
  }

  return true;
}

/**
 * True when a scoped CLI sync should NOT follow another drainer's lease for up to
 * an hour because a live autopilot/managed notifier is actively keeping this source
 * synced and the caller did not request explicit waiting, budget, or recovery flags.
 * Setting `followDrainLease: false` closes the TOCTOU window between the pre-check
 * and `withDrainLease` acquisition inside `performSync`.
 */
export async function shouldSkipDrainLeaseFollowUnderAutopilot(
  engine: BrainEngine,
  args: string[],
  input: {
    sourceId: string;
    dryRun: boolean;
    watch: boolean;
    foreground: boolean;
    full?: boolean;
    retryFailed?: boolean;
    resetCheckpoint?: boolean;
    timeoutSeconds: number | undefined;
  },
  deps: LiveAutopilotGuardDeps = {},
): Promise<boolean> {
  if (
    input.dryRun
    || input.watch
    || input.foreground
    || input.full
    || input.retryFailed
    || input.resetCheckpoint
    || input.timeoutSeconds !== undefined
    || hasExplicitWaitOrBudgetArgs(args)
  ) {
    return false;
  }
  if (!hasCapability(engine, 'managed_persistence')) return false;
  const managedProbe = await probeRead(() => readManagedMode(engine));
  if (!managedProbe.ok || !managedProbe.value) return false;
  const detected = await detectLiveAutopilotForSync(engine, input.sourceId, deps);
  return detected !== null;
}

/**
 * When a caller targets a single source (`--source <id>`) WITHOUT requesting a
 * synchronous wait (`--foreground`, `--timeout`, `--hard-deadline`) or targeted
 * recovery/full flags (`--full`, `--retry-failed`, `--reset-checkpoint`) while
 * live autopilot is running AND another healthy drainer already holds that
 * source's drain lease, record a wanted marker and return the canonical
 * `drain_lease_held` resumable result immediately instead of polling for up to
 * an hour in `withDrainLease`.
 */
export async function maybeHandleAutopilotLeaseContention(
  engine: BrainEngine,
  args: string[],
  input: {
    sourceId: string;
    dryRun: boolean;
    watch: boolean;
    foreground: boolean;
    full?: boolean;
    retryFailed?: boolean;
    resetCheckpoint?: boolean;
    timeoutSeconds: number | undefined;
    resumeCommand: string;
    jsonOut: boolean;
  },
  deps: LiveAutopilotGuardDeps = {},
): Promise<SyncResult | null> {
  if (
    input.dryRun
    || input.watch
    || input.foreground
    || input.full
    || input.retryFailed
    || input.resetCheckpoint
    || input.timeoutSeconds !== undefined
    || hasExplicitWaitOrBudgetArgs(args)
  ) {
    return null;
  }

  if (!hasCapability(engine, 'managed_persistence')) return null;
  const managedProbe = await probeRead(() => readManagedMode(engine));
  if (!managedProbe.ok || !managedProbe.value) return null;

  const canReadLease = Boolean(deps.readLease) || hasCapability(engine, 'raw_sql');
  if (!canReadLease) return null;
  const readLease = deps.readLease ?? readLiveDrainLease;
  const leaseProbe = await probeRead(() => readLease(engine, input.sourceId));
  const lease = leaseProbe.ok ? leaseProbe.value : null;
  if (!lease || holderStalled(lease.holder, lease.db_now)) return null;

  const detected = await detectLiveAutopilotForSync(engine, input.sourceId, deps);
  if (!detected) return null;

  endSyncDispatchRead();
  const markerProbe = hasCapability(engine, 'raw_sql')
    ? await probeRead(() => recordTriggerMarker(engine, { sourceId: input.sourceId, intent: 'freshness', requestedBy: 'sync_trigger' }))
    : ({ ok: false, error: 'no_raw_sql' } as const);
  if (!markerProbe.ok || markerProbe.value === null) return null;

  const activeBrain = deps.explicitBrain !== undefined ? deps.explicitBrain : (deps.brainId && deps.brainId !== 'host' ? deps.brainId : getCliOptions().brain);
  const b = brainFlagPrefix(activeBrain);
  const holder = lease.holder;
  const who = `a ${holder.kind} drainer${holder.pid ? ` (pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''})` : ''}`;
  serr(
    `[sync] source ${input.sourceId} is already being synced by ${who} while autopilot is live; `
    + 'recorded a wanted marker and returning immediately instead of waiting. '
    + `Check gbrain ${b}sync status --source ${input.sourceId}, or pass --foreground or --timeout <dur> to wait.`,
  );

  const brainArgv = activeBrain ? ['--brain', activeBrain] : [];
  return leaseHeldResult(input.sourceId, holder, {
    resumeArgv: ['gbrain', ...brainArgv, 'sync', '--foreground', '--source', input.sourceId],
  });
}
