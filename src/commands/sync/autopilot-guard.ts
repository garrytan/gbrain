/**
 * Non-blocking guard for bare `gbrain sync` (and lock-contended `--source` runs)
 * when a live `gbrain autopilot` daemon is already keeping the brain synced.
 *
 * Fails open on every non-live state (no autopilot, dead/foreign PID, stale
 * heartbeat, paused/disabled daemon, mounted brain, in-memory test store,
 * sync-disabled source, non-CLI programmatic callers, or source-resolution
 * error) so keyless PGLite, classic local brains, CI, programmatic handlers,
 * and explicit overrides keep their existing synchronous behavior unchanged.
 */
import { existsSync } from 'node:fs';
import type { BrainEngine, SourceDetailRow } from '../../core/engine.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';
import type { SyncResult } from '../sync.ts';
import {
  probeLiveAutopilot,
  type LiveAutopilotStatus,
} from '../autopilot-liveness.ts';
import {
  classifyAutopilotLockHolder,
  type AutopilotLockProbeDeps,
} from '../../core/autopilot-lock.ts';
import { loadConfig } from '../../core/config.ts';
import { resolveBrainId } from '../../core/brain-resolver.ts';
import { getCliOptions } from '../../core/cli-options.ts';
import { serr } from '../../core/console-prefix.ts';
import { writeJsonDocument } from '../../core/cli-force-exit.ts';
import { msysToNativePath } from '../../core/path-confine.ts';
import { readManagedMode } from '../../core/persistence/ownership.ts';
import { managedFilesystemDatastorePath } from '../../core/persistence/filesystem-guard.ts';
import { canonicalFilesystemPath } from '../../core/persistence/root-registry.ts';
import { hostIdFor } from '../../core/persistence/identity.ts';
import { automaticGitPullDisabled } from '../../core/persistence/automatic-sync-policy.ts';
import { sourceConfigHasRemoteUrl } from '../../core/sources-load.ts';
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
      return unreachable;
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
  hostConfig?: { engine?: string } | null;
  isInMemoryEngine?: (engine: BrainEngine) => boolean;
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

/** True when the caller explicitly requested synchronous waiting or a runtime budget. */
export function hasExplicitWaitOrBudgetArgs(args: readonly string[]): boolean {
  return args.some((a) =>
    a === '--foreground'
    || a === '--timeout'
    || a === '--hard-deadline'
    || a === '--no-hard-deadline',
  );
}

function localAutopilotAppliesToEngine(engine: BrainEngine, deps: LiveAutopilotGuardDeps): boolean {
  const brainId = deps.brainId ?? resolveBrainId(getCliOptions().brain);
  if (brainId !== 'host') return false;
  if (deps.probeLocal) return true;
  const isInMemory = deps.isInMemoryEngine
    ? deps.isInMemoryEngine(engine)
    : isSingleOwnerKind(engine.kind) && !managedFilesystemDatastorePath(engine);
  if (isInMemory) return false;
  const cfg = deps.hostConfig !== undefined ? deps.hostConfig : loadConfig();
  if (cfg?.engine && cfg.engine !== engine.kind) return false;
  return true;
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

export async function detectLiveAutopilotForSync(
  engine: BrainEngine,
  sourceId: string,
  deps: LiveAutopilotGuardDeps = {},
): Promise<{ autopilot: DetectedLiveAutopilot; notifier: NotifierBlock | null } | null> {
  const readNotifier = deps.readNotifier ?? readNotifierBlock;

  if (localAutopilotAppliesToEngine(engine, deps)) {
    const local = (deps.probeLocal ?? probeLiveAutopilot)();
    if (local.live) {
      const notifierProbe = await probeRead(() => readNotifier(engine, sourceId));
      return {
        autopilot: {
          source: 'local_daemon',
          resident_kind: 'autopilot',
          pid: local.pid,
          heartbeat_age_seconds: local.heartbeat_age_seconds,
          stale_after_seconds: local.stale_after_seconds,
          phase: local.phase,
          next_tick_at: local.next_tick_at,
        },
        notifier: notifierProbe.ok ? notifierProbe.value : null,
      };
    }
  }

  // Secondary check: DB-level live, non-stalled autopilot notifier resident for this source
  // (catches multi-container Postgres deployments where autopilot runs on another host).
  const notifierProbe = await probeRead(() => readNotifier(engine, sourceId));
  const notifier = notifierProbe.ok ? notifierProbe.value : null;
  if (notifier?.resident?.live && notifier.resident.kind === 'autopilot' && !notifier.stalled) {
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
    && notifier?.resident?.live
    && !notifier.stalled
    && notifier.observed_at !== null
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

  // Fail open on source resolution errors (e.g., invalid GBRAIN_SOURCE) so the
  // normal CLI path surfaces its canonical refusal instead of substituting 'default'.
  const resolvedProbe = await probeRead(async () => {
    const { resolveSourceWithTier } = await import('../../core/source-resolver.ts');
    return (await resolveSourceWithTier(engine, null)).source_id;
  });
  if (!resolvedProbe.ok) return false;
  const sourceId = resolvedProbe.value;

  const detected = await detectLiveAutopilotForSync(engine, sourceId, deps);
  if (!detected) return false;

  const readLease = deps.readLease ?? readLiveDrainLease;
  const [sourceProbe, leaseProbe, managedProbe] = await Promise.all([
    probeRead<SourceDetailRow | null>(() => engine.getSource(sourceId)),
    probeRead(() => readLease(engine, sourceId)),
    probeRead(() => readManagedMode(engine)),
  ]);

  const sourceRow = sourceProbe.ok ? sourceProbe.value : null;
  const liveLease = leaseProbe.ok ? leaseProbe.value : null;
  const managed = managedProbe.ok ? managedProbe.value : false;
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

  endSyncDispatchRead();

  const jsonOut = args.includes('--json');
  const isConnector = isConnectorSourceKind(parsedConfig?.kind);
  const [headCommit, hasLocalRemote, pullDisabled] = await Promise.all([
    sourceRow?.local_path ? boundedRevParseHead(sourceRow.local_path) : Promise.resolve(null),
    !managed && sourceRow?.local_path ? boundedHasGitRemote(sourceRow.local_path) : Promise.resolve(false),
    !managed ? automaticGitPullDisabled(engine) : Promise.resolve(true),
  ]);
  const hasRemote = !managed && !pullDisabled && (sourceConfigHasRemoteUrl(parsedConfig) || hasLocalRemote);
  const lastSyncAtIso = toIso(sourceRow?.last_sync_at);
  // Unmanaged checkouts with a git remote may have upstream commits even when local
  // HEAD matches last_commit, so only skip queueing when managed or local-only.
  const upToDate = headCommit !== null && sourceRow?.last_commit === headCommit && !hasRemote;

  let action: 'already_up_to_date' | 'queued' | 'coalesced' | 'active' = 'active';
  let jobId: number | undefined;
  let markerInfo: { intent: string; wanted_head: string | null; generation: number } | undefined;

  if (upToDate) {
    action = 'already_up_to_date';
  } else if (sourceRow && (sourceRow.local_path || isConnector)) {
    const enqueueProbe = await probeRead(async () => {
      const recorded = await recordTriggerMarker(engine, { sourceId, requestedBy: 'sync_trigger' });
      const job = await new MinionQueue(engine).add('sync', {
        sourceId,
        ...(managed ? { noPull: true } : hasRemote ? { noPull: false } : recorded?.marker.intent === 'freshness' ? { noPull: true } : {}),
        noExtract: false,
        auto_embed_backfill: true,
        embed_reason: 'sync_trigger',
      }, { priority: -10, maxPending: 1 });
      if (recorded) {
        await attachMarkerJob(engine, recorded.marker.source_id, recorded.marker.intent, recorded.marker.generation, job.id);
      }
      return { recorded, job };
    });
    if (enqueueProbe.ok) {
      const { recorded, job } = enqueueProbe.value;
      if (recorded) {
        markerInfo = {
          intent: recorded.marker.intent,
          wanted_head: recorded.marker.wanted_head,
          generation: recorded.marker.generation,
        };
      }
      jobId = job.id;
      action = job.coalesced ? 'coalesced' : 'queued';
    } else {
      action = 'active';
    }
  }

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
      : hasRemote
        ? ' (remote pull)'
        : '';
    stateLine = `  Source '${sourceId}'${commitRange}: queued background sync job #${jobId} for autopilot.`;
  } else if (action === 'coalesced' && jobId !== undefined) {
    stateLine = `  Source '${sourceId}' already has an active or queued sync job (#${jobId}); recorded a wanted marker${headCommit ? ` for ${headCommit.slice(0, 8)}` : ''}.`;
  } else {
    stateLine = `  Source '${sourceId}' is managed by autopilot's background sync loop.`;
  }

  const holderLine = liveLease
    ? `  Active drainer: ${liveLease.holder.kind}${liveLease.holder.pid ? ` (PID ${liveLease.holder.pid})` : ''} holds the sync lease.`
    : null;

  const hasSourceTarget = Boolean(sourceRow && (sourceRow.local_path || isConnector));
  const statusCmd = hasSourceTarget
    ? `gbrain sync status --source ${sourceId} --json`
    : 'gbrain status --section sync --json';
  const jobsCmd = 'gbrain jobs list --name sync --json';
  const verifyCmd = 'gbrain get <slug>';
  const foregroundCmd = hasSourceTarget
    ? `gbrain sync --foreground --source ${sourceId}`
    : 'gbrain sync --foreground --source <id>';

  const checkLine = hasSourceTarget
    ? `  Check fast:   gbrain sync status --source ${sourceId}  |  gbrain jobs list --name sync  |  ${verifyCmd}`
    : `  Check fast:   gbrain status --section sync  |  gbrain jobs list --name sync  |  ${verifyCmd}`;
  const overrideLine = hasSourceTarget
    ? `  Run inline:   gbrain sync --foreground  (or target one source: gbrain sync --source ${sourceId} --no-pull)`
    : '  Run inline:   gbrain sync --foreground  (or target one source: gbrain sync --source <id> --no-pull)';

  const humanLines = [headerLine, stateLine, ...(holderLine ? [holderLine] : []), checkLine, overrideLine];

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
        status_command: statusCmd,
        jobs_command: jobsCmd,
        verify_page_command: verifyCmd,
        foreground_command: foregroundCmd,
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
 * When a caller targets a single source (`--source <id>`) WITHOUT requesting a
 * synchronous wait (`--foreground`, `--timeout`, `--hard-deadline`) while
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
    timeoutSeconds: number | undefined;
    resumeCommand: string;
    jsonOut: boolean;
  },
  deps: LiveAutopilotGuardDeps = {},
): Promise<SyncResult | null> {
  if (input.dryRun || input.watch || input.foreground || input.timeoutSeconds !== undefined || hasExplicitWaitOrBudgetArgs(args)) {
    return null;
  }

  const managedProbe = await probeRead(() => readManagedMode(engine));
  if (!managedProbe.ok || !managedProbe.value) return null;

  const readLease = deps.readLease ?? readLiveDrainLease;
  const leaseProbe = await probeRead(() => readLease(engine, input.sourceId));
  const lease = leaseProbe.ok ? leaseProbe.value : null;
  if (!lease || holderStalled(lease.holder, lease.db_now)) return null;

  const detected = await detectLiveAutopilotForSync(engine, input.sourceId, deps);
  if (!detected) return null;

  endSyncDispatchRead();
  await probeRead(() => recordTriggerMarker(engine, { sourceId: input.sourceId, requestedBy: 'sync_trigger' }));

  const holder = lease.holder;
  const who = `a ${holder.kind} drainer${holder.pid ? ` (pid ${holder.pid}${holder.host ? ` on ${holder.host}` : ''})` : ''}`;
  serr(
    `[sync] source ${input.sourceId} is already being synced by ${who} while autopilot is live; `
    + 'recorded a wanted marker and returning immediately instead of waiting. '
    + `Check gbrain sync status --source ${input.sourceId}, or pass --foreground or --timeout <dur> to wait.`,
  );

  return leaseHeldResult(input.sourceId, holder, {
    resumeArgv: ['gbrain', 'sync', '--foreground', '--source', input.sourceId, '--no-pull'],
  });
}
