/**
 * `gbrain engine swap --to rust` (PRs S5a and S5b): the plan, the run, its status and its resume.
 *
 *   --plan [--json]            read only: the verdict, every criterion, the policy, the capability report, the write
 *                              pause, routes, disk and the plan hash (S5a);
 *   --yes --expect <hash>      runs the persisted states (src/core/engine-swap/run.ts) when the plan for the same brain
 *                              state has that hash and nothing refuses;
 *   --resume [--expect <hash>] continues the recorded run from its last state; --expect approves the current managed plan
 *                              for a run approved before the brain used managed storage;
 *   --status [--json]          prints the run record, without opening any engine.
 *
 * Dispatched before connectEngine() from `gbrain engine`. Without `--yes` the run gives `confirmation_required`
 * (exit 3) with the plan hash; it never prompts. Every refusal comes before the first write. A PGLite
 * or Postgres brain swaps; `--to pglite|postgres` is failback (src/commands/engine-swap-failback.ts).
 *
 * Exit codes: 0 done (plan shown, run succeeded, status shown); 1 refused or failed; 2 usage; 3 confirmation, a
 * topology decision, a mounted brain (`team_brain`), managed storage (`managed_storage`) or no shadow (`no_shadow`). `--json` prints one document on stdout; progress goes to stderr.
 */
import { swapSourceKind } from '../core/engine-swap/source.ts';
import { postgresCheckpointUnavailable, postgresSessionsInUse, type PgTools } from '../core/engine-swap/pg-checkpoint.ts';
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { writeCliError } from '../cli/cli-error.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { loadConfig, loadConfigFileOnly, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { getCliOptions } from '../core/cli-options.ts';
import type { BrainEngine } from '../core/engine.ts';
import { noBrainError } from '../core/engine-connect.ts';
import { opError, OperationError } from '../core/ops/contract.ts';
import type { SwapFenceMarker } from '../core/rust-engine/store.ts';
import { inspectLockHolder } from '../core/pglite-lock.ts';
import { localHostId } from '../core/persistence/identity.ts';
import { blockerRefusal } from '../core/engine-swap/gates.ts';
import { readSwapRecord, REAL_FS, swapRecordPath, swapRunDir, writeSwapRecord, type SwapRecord } from '../core/engine-swap/record.ts';
import { routeOverrideRefusal, savedDatabaseUrl, subprocessProber, withServedCheck, type RouteProber } from '../core/engine-swap/route.ts';
import { storeProbeCredential, type ProbeTokenCall } from '../core/engine-swap/probe-token.ts';
import { plannedProbeTarget, probeServedUntil, probeUrl, SERVED_PROBE_WINDOW_MS, type ProbeWindow, type ServedProbeInput, type ServedProbeVerdict } from '../core/engine-swap/served-probe.ts';
import { RUST_SERVER_TLS_CERT_ENV } from '../core/rust-engine/served/listener.ts';
import { RUST_SERVER_TOKEN_ENV } from '../core/rust-engine/served/engine.ts';
import { recordedPrevious, runSwapStates, startRecord, type RustSide, type SwapRunDeps } from '../core/engine-swap/run.ts';
import { registerGraduationRunInProcess } from '../core/persistence/graduation-custody.ts';
import { readConfiguredShadowStatus } from '../shadow/status-document.ts';
import { freshGapEvidence, type GapEvidenceReader } from '../core/engine-swap/seed-gap-recheck.ts';
import type { ShadowStatus } from '../core/engine-swap/readiness.ts';
import { shadowBrainKey, shadowDirFor } from '../shadow/state.ts';
import { ENGINE_SELECTING_ENV, MANAGED_SWAP_ENV, planEngineSwap, type ServiceDefinition, type SwapPlan, type SwapPlanInputs } from '../core/engine-swap/plan.ts';
import {
  managedReapprovalError, managedResumeError, mountedBrainError, nothingToResumeError, swapRefusal, SWAP_RECOVERY, type ResumeFence,
} from '../core/engine-swap/refusals.ts';
import { primaryFenceState } from '../core/engine-swap/fence.ts';
import { configDestination, resolveSwapDestination, type SwapDestinationProbe } from '../core/engine-swap/destination.ts';
import { readStoreBrainId, swapStoreDir } from '../shadow/store-identity.ts';
import { rustMultiuserOfBrain } from '../core/rust-engine/multiuser-switch.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { failbackRecordPath, runEngineFailback, type FailbackCliDeps } from './engine-swap-failback.ts';
import { resolveBrainId } from '../core/brain-resolver.ts';

export interface EngineSwapArgs {
  to?: string; brain?: string; plan: boolean; json: boolean; help: boolean; yes: boolean; expect?: string;
  resume: boolean; status: boolean; unsupported: string[];
}

export function parseEngineSwapArgs(args: readonly string[]): EngineSwapArgs {
  const out: EngineSwapArgs = { plan: false, json: false, help: false, yes: false, resume: false, status: false, unsupported: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === 'swap') continue;
    if (a === '--to') { out.to = args[++i]; continue; }
    if (a === '--plan' || a === '--dry-run') { out.plan = true; continue; }
    if (a === '--json') { out.json = true; continue; }
    if (a === '--brain') { out.brain = args[++i]; continue; }
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    if (a === '--yes') { out.yes = true; continue; }
    if (a === '--expect') { out.expect = args[++i]; continue; }
    if (a === '--resume') { out.resume = true; continue; }
    if (a === '--status') { out.status = true; continue; }
    out.unsupported.push(a);
  }
  return out;
}

const HELP = `gbrain engine swap — move this brain to the Rust engine, or back

  gbrain engine swap --to rust --plan [--json]            the plan and its hash; writes nothing
  gbrain engine swap --to rust --yes --expect <hash>     run the swap the plan describes
  gbrain engine swap --to rust --resume [--json]         continue a stopped run from its last state
  gbrain engine swap --to rust --resume --expect <hash>  continue it, approving the current managed plan for the run
  gbrain engine swap --status [--json]                   the recorded run, without opening the brain
  gbrain engine swap --to pglite|postgres --plan [--json]   failback: what is copied back and every loss; writes nothing
  gbrain engine swap --to pglite|postgres --yes --expect <hash>   copy Rust's writes back, verify, move authority back
  gbrain engine swap --to pglite|postgres --resume       finish a failback that stopped after its switch

A PGLite or Postgres brain swaps to rust; failback returns it to the engine it swapped from.
See docs/guides/engine-swap.md.
`;

function usage(message: string): ReturnType<typeof opError> {
  return opError('invalid_params', message, 'Run `gbrain engine swap --to rust --plan` to read the plan.',
    { docs: 'docs/guides/engine-swap.md#plan' });
}

export function renderPlanText(p: SwapPlan): string {
  const lines = [
    `Engine swap plan: ${p.from} -> ${p.to}   verdict: ${p.verdict}${p.reason ? ` (${p.reason})` : ''}   plan ${p.plan_hash}`,
    p.shadow ? '' : 'No shadow runs for this brain, so there is no readiness evidence yet. Seed one with `gbrain engine shadow seed`, then start it with `gbrain engine shadow start`.',
    'Worktree refreshes: none unfinished.',
    'Readiness:',
    `Readiness policy: ${p.policy.text} (hash ${p.policy.hash})`,
    ...p.criteria.flatMap(c => [`  ${String(c.n).padStart(2)}. [${c.state}] ${c.name}: ${c.detail}`, ...(c.lines ?? []).map(l => `       ${l}`)]),
    `Engine-selecting variables set (names only): ${p.routes.env.length ? p.routes.env.join(', ') : 'none'}`,
    `Service definitions: ${p.routes.services.length ? p.routes.services.map(s => `${s.name} (${s.kind}${s.unread ? '; unreadable, names unknown' : s.sets.length ? `; sets ${s.sets.join(', ')}` : ''})`).join('; ') : 'none found'}`,
    `Free disk at ${p.disk.path || '(unknown)'}: ${p.disk.free_bytes === null ? 'unknown' : `${(p.disk.free_bytes / 2 ** 30).toFixed(1)} GiB`}`,
    `Readiness policy: ${p.policy.text} (policy ${p.policy.hash})`,
    ...(p.policy.brain_ref ? [`Brain reference (binds a dated override): ${p.policy.brain_ref}`] : []),
    `Capability report: Rust serves ${p.capability_report.served.length} capabilities; ${p.capability_report.lost.length ? `not served: ${p.capability_report.lost.map(l => `${l.capability} (${l.members.length} member(s))`).join(', ')}` : 'nothing this brain uses is lost'}`,
    p.seed.gaps.source === 'fresh'
      ? `Seed gaps: ${p.seed.gaps.total} row(s) with no home in the Rust store, counted on the primary at ${p.seed.gaps.observed_at}${p.seed.gaps.total ? ` (${Object.entries(p.seed.gaps.by_gap).map(([g, n]) => `${g} ${n}`).join(', ')})` : ''}`
      : `Seed gaps: the count on the primary failed (${p.seed.gaps.fresh_error}); the seed counted ${p.seed.gaps.total ?? 'unknown'} at ${p.seed.gaps.observed_at ?? 'an unknown time'}, so criterion 1 has no evidence`,
    ...p.seed.named_losses,
    `Expected write pause: about ${p.write_pause.seconds} s (${p.write_pause.basis})`,
    ...p.blockers.map(b => `Blocked: ${b.reason} (${b.detail}): ${SWAP_RECOVERY[b.reason].blocker}`),
    ...(p.managed_known_losses ?? []).map(loss => `Managed mode on a Rust brain, known loss: ${loss}`),
    ...(p.served_probe_known_losses ?? []).map(loss => `Brain server check, known loss: ${loss}`),
    p.reason ? `A run would refuse with engine_swap_refused (${p.reason}): ${SWAP_RECOVERY[p.reason].blocker}` : 'READY is evidence, not permission: the swap needs its own approval.',
    `Way back: ${p.way_back.statement}`,
    ...p.way_back.known_limits.map(l => `Known limit: ${l}`),
    ...p.way_back.remote_limits.map(l => `Named loss for remote callers: ${l}`),
    `Failback accepted losses (counted by its plan): ${p.way_back.accepted_losses.join(', ')}`,
    p.way_back.losses
      ? `Failback does not carry (no Rust read call returns it, or failback does not write it back), ${p.way_back.losses.not_carried_tables.length} table(s): ${p.way_back.losses.not_carried_tables.join(', ') || 'none'}; fields: ${Object.entries(p.way_back.losses.not_carried_fields).map(([t, c]) => c.map(x => `${t}.${x}`).join(', ')).join(', ') || 'none'}`
      : 'Failback does not carry: unknown (the schema of this brain could not be read).',
    p.way_back.fingerprint_rule,
    ...p.collation.lines,
    'Nothing was written.',
  ];
  return lines.filter(Boolean).join('\n');
}

/** launchd and systemd user definitions with gbrain in the name, and the engine-selecting names each one sets. */
export function serviceDefinitions(home: string): ServiceDefinition[] {
  const dirs: Array<[string, ServiceDefinition['kind']]> = [
    [join(home, 'Library', 'LaunchAgents'), 'launchd'],
    [join(home, '.config', 'systemd', 'user'), 'systemd'],
  ];
  const out: ServiceDefinition[] = [];
  for (const [dir, kind] of dirs) {
    if (!existsSync(dir)) continue;
    let names: string[];
    try { names = readdirSync(dir); } catch { continue; }
    for (const name of names.filter(n => /gbrain/i.test(n)).sort()) {
      let text: string;
      try {
        text = readFileSync(join(dir, name), 'utf8');
      } catch {
        // Unreadable: the names it sets are unknown, so the plan says so instead of listing none.
        out.push({ name, kind, sets: [], unread: 'read_failed' });
        continue;
      }
      // Whole-word names only, by token set (no dynamic regular expression).
      const words = new Set(text.split(/[^A-Za-z0-9_]+/));
      out.push({ name, kind, sets: ENGINE_SELECTING_ENV.filter(v => words.has(v)) });
    }
  }
  return out;
}

function freeBytes(path: string): number | null {
  try { const s = statfsSync(path); return Number(s.bavail) * Number(s.bsize); } catch { return null; }
}

export interface EngineSwapCliDeps extends Pick<SwapPlanInputs, 'readShadowStatus' | 'readEpochId' | 'now' | 'policy' | 'rustServes' | 'clock' | 'sleep' | 'readGapEvidence'> {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  /** Directory whose file system the plan reports free space for (default: home). */
  dataDir?: string;
  /** Reads the free bytes of the file system holding a path (default: statfs). The disk is shared, so two reads differ
   * whenever anything else writes; a caller that compares two plans byte for byte passes a fixed reader. */
  freeBytes?: (path: string) => number | null;
  /** Opens the brain without migrating it (default: the configured engine). */
  openEngine?: () => Promise<BrainEngine>;
  /** Resolves the selected brain id (default: resolveBrainId, which reads --brain, GBRAIN_BRAIN_ID and .gbrain-mount). */
  resolveBrain?: (explicit: string | null) => string;
  /**
   * Reads the swap destination's facts from a probe instead of this host's configuration (tests). Default: the
   * configuration only (destination.ts `configDestination`), since no server can serve the shadow store before the cutover.
   */
  resolveDestination?: SwapDestinationProbe;
  /** This host's `rust_server.url` (default: read from the gbrain config file). */
  rustServerUrl?: () => string | null;
  /** The brain id of the Rust store the swap moves to (default: its `FORMAT` file, store-identity.ts; never opened). */
  storeBrainId?: () => string | null;
  /** The global --brain value (default: getCliOptions().brain). */
  cliBrain?: string | null;
  out?: (text: string) => void;
  err?: (text: string) => void;
  writeError?: (e: unknown, opts: { json: boolean }) => number;
  /** The run's seams (tests): the Rust side of state 3, the route probe, the addon check, the lock check. */
  run?: Partial<Pick<SwapRunDeps, 'openRust' | 'storeFence' | 'prober' | 'probeCredential' | 'fs' | 'beforeState' | 'onStep' | 'intervalRows'>> & {
    addonCheck?: () => Promise<OperationError | null>;
    brainInUse?: (databasePath: string) => boolean;
    /** A Postgres brain: other gbrain sessions on its database (default: pg_stat_activity by application_name). */
    postgresSessions?: (engine: BrainEngine) => Promise<number>;
    /** A Postgres brain: the checkpoint precheck and pg_dump/pg_restore (default: the system tools). */
    pgTools?: PgTools;
    checkpointFreeBytes?: (dir: string) => number | null;
    /** The brain server check of a plan with a served destination (default: served-probe.ts `probeServedUntil`). */
    servedProbe?: (input: ServedProbeInput, window: ProbeWindow) => Promise<ServedProbeVerdict>;
  };
  /** Failback's seams (`--to pglite|postgres`). */
  failback?: FailbackCliDeps;
}

function loadedConfig(): GBrainConfig {
  const config = loadConfig();
  if (!config) throw noBrainError();
  return config;
}

/** Refuses a PGLite config whose data directory does not exist: PGLite runs initdb on a directory with no PG_VERSION,
 * so connecting would make a fresh empty brain. A swap only reads and fences the brain it found, never makes one. */
function refuseMissingPglite(engineConfig: ReturnType<typeof toEngineConfig>): void {
  if (!engineConfig.database_url && (!engineConfig.database_path || !existsSync(join(engineConfig.database_path, 'PG_VERSION')))) {
    throw opError('no_brain', `No brain exists at ${engineConfig.database_path ?? '(no path configured)'}; the swap plan creates nothing.`,
      'Check the configured path with `gbrain engine status --json`; nothing was created.', { docs: 'docs/guides/engine-swap.md#plan' });
  }
}

async function openConfiguredEngine(): Promise<BrainEngine> {
  const engineConfig = toEngineConfig(loadedConfig());
  refuseMissingPglite(engineConfig);
  const { createEngine } = await import('../core/engine-factory.ts');
  const engine = await createEngine(engineConfig);
  await engine.connect(engineConfig);
  return engine;
}

/** This host's `rust_server.url`, or null when the config has none (a config that fails to load fails the command). */
function configuredRustServerUrl(): string | null {
  return loadConfig()?.rust_server?.url ?? null;
}

/** The brain id of the Rust store a swap of the configured brain moves to, or null (store-identity.ts). */
function configuredStoreBrainId(): string | null {
  const config = loadConfig();
  const store = config ? swapStoreDir(config) : null;
  return store ? readStoreBrainId(store) : null;
}

/** The swap run a `--resume` on a brain whose config already names the Rust store continues: a run killed after its
 * switch was published and before `succeeded`. Null when there is none (the brain finished its swap or never had one). */
function unfinishedRustRun(config: GBrainConfig): { record: SwapRecord; path: string } | null {
  const path = failbackRecordPath(config);
  const record = path ? readSwapRecord(path) : null;
  return path && record && (record.state === 'verified' || record.state === 'switched') ? { record, path } : null;
}

/** The old engine's config for a run resumed from the Rust route: the recorded previous authority and the private
 * database_url saved for this run (never the Rust store the config names now). */
function recordedSourceConfig(config: GBrainConfig, record: SwapRecord): GBrainConfig {
  const previous = recordedPrevious(record, { brainKey: record.brain.key });
  const url = previous.database_url_saved ? savedDatabaseUrl({ runDir: swapRunDir(record.brain.key), runId: record.run_id }) : null;
  if (previous.database_url_saved && !url) {
    throw swapRefusal('verification_incomplete', 'the database_url the swap saved for the old primary is missing.', 'The run cannot reopen the old Postgres primary without it. Nothing was written.');
  }
  const next: Record<string, unknown> = { ...config, engine: previous.engine, database_path: previous.database_path };
  delete next.database_url;
  if (!previous.database_path) delete next.database_path;
  if (url) next.database_url = url;
  return next as unknown as GBrainConfig;
}

/** Opens the old primary for a run resumed from the Rust route. A run past cutover is the only connection the old
 * primary's gate admits, so this process carries the run's custody first. */
async function openRecordedPrimary(source: GBrainConfig, record: SwapRecord): Promise<{ engine: BrainEngine; release: () => void }> {
  const engineConfig = toEngineConfig(source);
  refuseMissingPglite(engineConfig);
  const release = registerGraduationRunInProcess(record.run_id);
  try {
    const { createEngine } = await import('../core/engine-factory.ts');
    const engine = await createEngine(engineConfig);
    await engine.connect(engineConfig);
    return { engine, release };
  } catch (error) {
    release();
    throw error;
  }
}

/** The brain key of the configured brain (the shadow directory name), without opening it. */
function brainKeyOf(config: GBrainConfig): string {
  const key = shadowBrainKey(toEngineConfig(config));
  if (!key) throw noBrainError();
  return key;
}

async function defaultAddonCheck(): Promise<OperationError | null> {
  const { loadRustEngineAddon } = await import('../core/rust-engine/addon-loader.ts');
  const load = await loadRustEngineAddon();
  return load.ok ? null : opError(load.code, load.message, 'Install the Rust engine addon for this gbrain release, then run the plan again.', { reason: load.reason });
}

/** The Rust store as an engine (the probe token's mint and removal): its owner, or a client of the owner that serves
 * it. Always this machine's store: never a brain server client, even when the environment names one (a mint routed to
 * a server would land in a different store, or fail). */
export async function openRustStoreEngine(store: string): Promise<BrainEngine> {
  const { loadRustEngineAddon } = await import('../core/rust-engine/addon-loader.ts');
  const { openRustEngine } = await import('../core/rust-engine.ts');
  const loaded = await loadRustEngineAddon();
  if (!loaded.ok) {
    const { addonMismatch, addonMissing } = await import('../core/rust-engine/addon-errors.ts');
    throw loaded.code === 'rust_engine_addon_mismatch'
      ? addonMismatch(loaded.reason as Parameters<typeof addonMismatch>[0], loaded.message)
      : addonMissing(loaded.reason as Parameters<typeof addonMissing>[0], loaded.message);
  }
  // Never creates a store: the final check just read this one, so a missing store is an error.
  const engine = openRustEngine({ addon: loaded.addon, databasePath: store, createStore: false });
  await engine.connect({ engine: 'rust', database_path: store, create_store: false });
  return engine;
}

/** How many times a fence call is tried when the store's owner went away under it (a shadow child that is exiting). */
const STORE_FENCE_ATTEMPTS = 3;

/**
 * Production store-fence call (rust-engine/swap-fence-op.ts): a client of the process that owns the Rust store (a
 * `gbrain serve`, a shadow child) sends it whole; with no owner, this process opens the store (never creating it), runs
 * it and closes the store. Every op is idempotent for one run, so an owner that went away mid-call is tried again.
 */
export function defaultStoreFence(
  rustStore: string,
  deps: { sleep?: (ms: number) => Promise<void>; env?: Record<string, string | undefined> } = {},
): NonNullable<SwapRunDeps['storeFence']> {
  return async (op, runId) => {
    const [{ loadRustAddon }, { openRustEngine }, { forwardWholeOperation }, { engineSwapFence }] = await Promise.all([
      import('../core/rust-engine/addon-loader.ts'), import('../core/rust-engine.ts'),
      import('../core/rust-engine/owner-ipc/whole-op.ts'), import('../core/rust-engine/swap-fence-op.ts'),
    ]);
    const addon = await loadRustAddon(deps.env ? { env: deps.env } : undefined);
    const sleep = deps.sleep ?? ((ms: number) => new Promise<void>(r => setTimeout(r, ms)));
    const once = async (): Promise<SwapFenceMarker | null> => {
      const engine = openRustEngine({ addon, databasePath: rustStore, createStore: false });
      try {
        await engine.connect({ engine: 'rust', database_path: rustStore, create_store: false } as never);
        return await (forwardWholeOperation<SwapFenceMarker | null>(engine, 'engineSwapFence', [op, runId]) ?? engineSwapFence(engine, op, runId));
      } finally {
        await engine.disconnect().catch(() => undefined);
      }
    };
    const ownerWentAway = (error: unknown) => error instanceof OperationError && error.code === 'owner_unavailable';
    const attempt = (n: number): Promise<SwapFenceMarker | null> => once().catch(async (error: unknown) => {
      if (n >= STORE_FENCE_ATTEMPTS || !ownerWentAway(error)) throw error;
      await sleep(250 * n);
      return attempt(n + 1);
    });
    return attempt(1);
  };
}

/** The plan's fresh gap count: the addon's seed plan, read without a store, counted on the primary. */
async function defaultGapEvidence(engine: BrainEngine): ReturnType<GapEvidenceReader> {
  const [{ loadRustEngineAddon }, { readSeedPlanWithoutStore }] = await Promise.all([import('../core/rust-engine/addon-loader.ts'), import('../core/rust-engine/store.ts')]);
  const load = await loadRustEngineAddon();
  if (!load.ok) throw Object.assign(new Error(load.message), { code: load.code });
  return freshGapEvidence(engine, () => readSeedPlanWithoutStore(load.addon));
}

/**
 * Production probe token call (rust-engine/swap-probe-token-op.ts): a client of the Rust store's owner sends it whole,
 * so the owner mints or removes the token as the swap run; with no owner it runs on this process's own engine.
 */
export const defaultProbeTokenCall: ProbeTokenCall = async (engine, op, runId, expiresAt) => {
  const [{ forwardWholeOperation }, { engineSwapProbeToken }] = await Promise.all([
    import('../core/rust-engine/owner-ipc/whole-op.ts'), import('../core/rust-engine/swap-probe-token-op.ts'),
  ]);
  const args = expiresAt === undefined ? [op, runId] : [op, runId, expiresAt];
  return await (forwardWholeOperation<{ token: string } | null>(engine, 'engineSwapProbeToken', args) ?? engineSwapProbeToken(engine, op, runId, expiresAt));
};

/** Production Rust side of state 3: the shadow child owns the store, the read source reads the primary. */
function defaultOpenRust(primary: BrainEngine, dir: string): () => Promise<RustSide> {
  return async () => {
    const [{ ShadowSupervisor }, { shadowChildArgv }, { openReadSource }] = await Promise.all([
      import('../shadow/supervisor.ts'), import('../shadow/attach.ts'), import('../shadow/read-pool.ts'),
    ]);
    const supervisor = new ShadowSupervisor({ dir, argv: shadowChildArgv(dir), stillEnabled: () => true });
    const reads = openReadSource(primary);
    return {
      rpc: (method, args, timeoutMs) => supervisor.request(method, args, timeoutMs),
      reads,
      close: async () => { supervisor.stop(); await reads.close(); },
    };
  };
}

/**
 * The route prober of a run: the fresh-process probe, plus the brain server check when the plan bound a served
 * destination (served-probe.ts `plannedProbeTarget`: config evidence with a listen address and a store brain id).
 * The check presents the run's short-lived probe token (minted in the Rust store after the final check, removed before
 * the run ends), else this host's owner server token read by name; neither is printed. It trusts the certificate this
 * host serves with when one is configured, else the system store.
 */
export function runProber(base: RouteProber, evidence: Parameters<typeof plannedProbeTarget>[0], env: Readonly<Record<string, string | undefined>>,
  probe: (input: ServedProbeInput, window: ProbeWindow) => Promise<ServedProbeVerdict>, progress: (line: string) => void): RouteProber {
  return runProberFor(base, plannedProbeTarget(evidence), env, probe, progress);
}

/** `runProber` for a target already chosen: the plan's, or (on --resume) the one the run record carries. */
export function runProberFor(base: RouteProber, target: ReturnType<typeof plannedProbeTarget>, env: Readonly<Record<string, string | undefined>>,
  probe: (input: ServedProbeInput, window: ProbeWindow) => Promise<ServedProbeVerdict>, progress: (line: string) => void): RouteProber {
  if (!target) return base;
  return withServedCheck(base, (credential) => {
    // The run's probe token (probe-token.ts) when it minted one, else this host's owner server token by name.
    const token = credential?.token || env[RUST_SERVER_TOKEN_ENV] || undefined;
    const certPath = env[RUST_SERVER_TLS_CERT_ENV];
    let ca: Buffer | undefined;
    try { ca = certPath ? readFileSync(certPath) : undefined; } catch (e) {
      // An unreadable trust anchor is a failed check, never a quiet fall back to the system store.
      return Promise.resolve({ ok: false, url: probeUrl(target.listen), reason: 'tls_failed', detail: `cannot read ${RUST_SERVER_TLS_CERT_ENV} (${(e as NodeJS.ErrnoException).code ?? 'error'})` });
    }
    // Printed once: the run does not start the server; the user (or a service manager) brings it up on the switched config.
    let told = false;
    const onRetry = (v: ServedProbeVerdict) => {
      if (told) return;
      told = true;
      progress(`engine swap: waiting for the brain server at ${v.url} (up to ${SERVED_PROBE_WINDOW_MS / 1000} s; writes stay paused until it answers)`);
    };
    return probe({ ...target, token, ca }, { onRetry });
  });
}

/**
 * The brain server a resumed run probes: the target its record carries, which `startRecord` wrote from the approved
 * plan, never the destination this host's config names now (removing the served switch after the plan must not let a
 * served plan pass on the fresh-process probe alone). A target recorded for another plan is refused. A record written
 * before the field existed has no target, so the config decides, as it did when that run started; the run says so.
 */
export function resumedProbeTarget(record: SwapRecord, evidence: Parameters<typeof plannedProbeTarget>[0], progress: (line: string) => void): ReturnType<typeof plannedProbeTarget> {
  if (!Object.hasOwn(record, 'probe_target')) {
    progress('engine swap: this run record has no recorded brain server target (an older gbrain started the run), so the probe follows this host\'s config.');
    return plannedProbeTarget(evidence);
  }
  const recorded = record.probe_target;
  if (!recorded) return null;
  if (recorded.plan_hash !== record.plan_hash) {
    throw swapRefusal('verification_incomplete', `the run record's brain server probe target belongs to plan ${recorded.plan_hash}, not to the run's plan ${record.plan_hash}.`,
      'Nothing was probed or changed. The run record was edited or mixed up: read it with gbrain engine swap --to rust --status and report it.');
  }
  return { listen: recorded.listen, expectedBrainId: recorded.expectedBrainId };
}

function renderStatus(r: SwapRecord | null): string {
  if (!r) return 'No engine swap run is recorded for this brain.';
  const lines = [
    `Engine swap run ${r.run_id}: ${r.state} (${r.brain.engine} -> rust), plan ${r.plan_hash}, policy ${r.policy_hash}`,
    `  started ${r.started_at}; updated ${r.updated_at}`,
    r.checkpoint ? `  checkpoint ${r.checkpoint.path} (${r.checkpoint.bytes} bytes, sha256 ${r.checkpoint.sha256.slice(0, 16)})` : '',
    r.fence ? `  write fence on ${r.fence.tables} table(s) since ${r.fence.at}; ${r.fence.drained} request(s) drained` : '',
    r.verify ? `  verified ${r.verify.digests.length} relation digest(s), ${r.verify.allocators.length} allocator(s), probe ${r.verify.probe}` : '',
    r.switch ? `  authority switched at ${r.switch.at} (was ${r.switch.previous.engine})` : '',
    r.probe ? `  route probe: ${r.probe.effective_engine ?? 'none'} ${r.probe.ok ? 'answered' : 'failed'}` : '',
    r.probe?.served ? `  brain server check at ${r.probe.served.url}: ${r.probe.served.ok ? 'ok' : `${r.probe.served.reason} (${r.probe.served.detail})`}` : '',
    r.error ? `  stopped at ${r.error.state}: ${r.error.code}${r.error.reason ? ` (${r.error.reason})` : ''}, diagnostic ${r.error.diagnostic_id}. Continue with --resume.` : '',
    r.failback ? `  failback to ${r.failback.target} (plan ${r.failback.plan_hash}): ${r.failback.state}${r.failback.copy ? `; ${r.failback.copy.pages} page(s) and ${r.failback.copy.facts} fact(s) copied back` : ''}` : '',
    r.failback?.error ? `  failback stopped at ${r.failback.error.state}: ${r.failback.error.code}, diagnostic ${r.failback.error.diagnostic_id}.` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

function previewChanged(planHash: string, expect: string | undefined): OperationError {
  return opError('preview_changed', `The plan changed: its hash is ${planHash}, not ${expect}. Nothing was written.`,
    'Read the plan again and confirm the new hash.', { docs: 'docs/guides/engine-swap.md#plan',
      fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Reads the current plan and its hash.' } });
}

interface PreRunChecks { plan: SwapPlan; runDeps: SwapRunDeps; brainKey: string; engine: BrainEngine; postgresSource: boolean; deps: EngineSwapCliDeps }

/**
 * The refusals a run passes before its first write: what the Rust engine cannot serve, readiness, routes, the addon and, for a
 * run that has not written its checkpoint yet (`checkpoint`), the Postgres checkpoint precheck. A new run and a resume whose
 * write fence is not up both pass them: the plan is read again on every invocation, and nothing the plan refuses may start.
 */
async function preRunChecks(c: PreRunChecks, checkpoint: boolean): Promise<void> {
  const { plan } = c;
  if (plan.blockers.length) throw blockerRefusal(plan.blockers[0]!);
  if (plan.reason) {
    throw swapRefusal(plan.reason, `the readiness verdict is NOT READY (${plan.criteria.filter(x => x.gating && x.state !== 'pass').map(x => `criterion ${x.n} ${x.state}`).join(', ')}).`,
      'There is no override: keep the shadow running and read the report until the plan says READY.',
      plan.reason === 'not_ready' ? { argv: ['gbrain', 'engine', 'shadow', 'report', '--json'], consent: [], actor: 'agent', requires_exclusive: false, docs: SWAP_RECOVERY.not_ready.anchor, why: 'The shadow report lists what each criterion still needs.' } : undefined);
  }
  const override = c.runDeps.routeCheck();
  if (override) throw override;
  const addon = await (c.deps.run?.addonCheck ?? defaultAddonCheck)();
  if (addon) throw addon;
  if (checkpoint && c.postgresSource) {
    const short = await postgresCheckpointUnavailable(c.engine, swapRunDir(c.brainKey), { tools: c.deps.run?.pgTools, freeBytes: c.deps.run?.checkpointFreeBytes });
    if (short) throw short;
  }
}

/**
 * The record `--resume` continues. A run whose write fence is not fully up (`planned`, `checkpointed`; down or partial)
 * passes the pre-run refusals again (preRunChecks). A run approved without managed mode (`managed` false, or missing on an older record) on a
 * brain that is managed now continues only when the user approves the current managed plan with `--expect <hash>`; the
 * record then says `managed` and every managed check of the run still applies.
 */
async function resumeRecord(existing: SwapRecord, expect: string | undefined, c: PreRunChecks): Promise<SwapRecord> {
  const fence = await primaryFenceState(c.engine, existing.run_id);
  if (expect !== undefined && expect !== c.plan.plan_hash) throw previewChanged(c.plan.plan_hash, expect);
  if (c.plan.managed_known_losses !== undefined && existing.managed !== true) {
    if (expect === undefined) throw managedReapprovalError(existing, c.plan.plan_hash, fence);
    existing.managed = true;
    existing.updated_at = (c.runDeps.now?.() ?? new Date()).toISOString();
    writeSwapRecord(c.runDeps.recordPath, existing, c.runDeps.fs ?? REAL_FS);
  }
  // A partial fence leaves tables writable, so a blocker (an OAuth client, a token) can appear there since the stop too.
  if (fence.state !== 'up' && (existing.state === 'planned' || existing.state === 'checkpointed')) await preRunChecks(c, existing.state === 'planned');
  return existing;
}

/** Runs the command; returns the exit code. */
export async function runEngineSwap(args: readonly string[], deps: EngineSwapCliDeps = {}): Promise<number> {
  const parsed = parseEngineSwapArgs(args);
  const out = deps.out ?? ((t: string) => { void writeJsonDocument(t, s => { process.stdout.write(`${s}\n`); }); });
  const err = deps.err ?? ((t: string) => { process.stderr.write(`${t}\n`); });
  const writeError = deps.writeError ?? ((e: unknown, o: { json: boolean }) => writeCliError(e, 'engine swap', o));
  if (parsed.help) { out(HELP.trimEnd()); return 0; }
  if (parsed.unsupported.length) return writeError(usage(`Not a flag of engine swap: ${parsed.unsupported.join(' ')}.`), parsed);
  // `--resume --expect <hash>` approves the managed plan for a recorded run (managedReapprovalError); --expect is its own mode otherwise.
  const modes = [parsed.plan, parsed.yes || (parsed.expect !== undefined && !parsed.resume), parsed.resume, parsed.status].filter(Boolean).length;
  if (modes > 1) return writeError(usage('Use one of --plan, --yes --expect <hash>, --resume or --status.'), parsed);
  if (!parsed.status && parsed.to !== 'rust' && parsed.to !== 'pglite' && parsed.to !== 'postgres') {
    return writeError(usage(`--to ${parsed.to ?? '(missing)'} is not an engine: use rust, or pglite / postgres to fail back.`), parsed);
  }
  if (parsed.yes && !parsed.expect) return writeError(usage('--yes needs --expect <plan hash>: read it with gbrain engine swap --to rust --plan.'), parsed);
  // A failback resumes on the hash its record approved, so it would ignore a supplied one: refuse it instead.
  if (parsed.resume && parsed.expect !== undefined && parsed.to !== 'rust') {
    return writeError(usage(`--resume --expect <hash> approves the managed plan of a swap to rust only; resume a failback with gbrain engine swap --to ${parsed.to} --resume.`), parsed);
  }
  let brainId: string;
  // The global --brain flag is stripped into getCliOptions() before dispatch; a local one wins.
  const explicitBrain = parsed.brain ?? (deps.cliBrain !== undefined ? deps.cliBrain : getCliOptions().brain) ?? null;
  try { brainId = (deps.resolveBrain ?? resolveBrainId)(explicitBrain); } catch (e) { return writeError(e, parsed); }
  if (brainId !== HOST_BRAIN_ID) return writeError(mountedBrainError(brainId), parsed);
  if (parsed.status) {
    try {
      const statusPath = failbackRecordPath(loadConfigFileOnly() ?? loadedConfig()) ?? swapRecordPath(brainKeyOf(loadedConfig()));
      const record = readSwapRecord(statusPath);
      out(parsed.json ? JSON.stringify({ schema_version: 1, run: record }, null, 2) : renderStatus(record));
      return 0;
    } catch (e) { return writeError(e, parsed); }
  }
  if (parsed.to === 'pglite' || parsed.to === 'postgres') {
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    try {
      return await runEngineFailback({ to: parsed.to, plan: parsed.plan, json: parsed.json, yes: parsed.yes, expect: parsed.expect, resume: parsed.resume },
        { out, err, envNames: ENGINE_SELECTING_ENV.filter(v => (env[v] ?? '') !== ''), services: home ? serviceDefinitions(home) : [] }, deps.failback);
    } catch (e) { return writeError(e, parsed); }
  }
  const running = parsed.yes || parsed.resume;
  let engine: BrainEngine | null = null;
  /** The graduation custody a run resumed from the Rust route carries in this process; released when the command ends. */
  let releaseCustody: (() => void) | null = null;
  try {
    const loaded = running ? loadedConfig() : null;
    // A run killed after its switch was published resumes from the Rust route: the old engine, brain key, shadow
    // directory and store come from its record, and no new plan runs against the Rust brain.
    const resumed = parsed.resume && loaded && swapSourceKind(loaded) === 'rust' ? unfinishedRustRun(loaded) : null;
    const config = resumed && loaded ? recordedSourceConfig(loaded, resumed.record) : loaded;
    if (running && config) {
      const path = toEngineConfig(config).database_path;
      const kind = swapSourceKind(config);
      switch (kind) {
        case 'pglite': break;
        case 'postgres': break;
        case 'rust':
          throw usage('This brain already runs on the Rust engine.');
        default: {
          const unreachable: never = kind;
          throw usage(`Unknown engine ${String(unreachable)}.`);
        }
      }
      if (path && (deps.run?.brainInUse ?? ((p: string) => inspectLockHolder(p).held))(path)) {
        throw swapRefusal('brain_in_use', 'another process holds this brain (a gbrain serve, a shadow-serving process or a running command).',
          'The swap holds the brain for the whole run, so the writer must stop first. Stop it (gbrain serve stop, or end the command), then run the swap again.');
      }
    }
    if (resumed && config) {
      const opened = await openRecordedPrimary(config, resumed.record);
      engine = opened.engine;
      releaseCustody = opened.release;
      // The record was read before the old primary's lock was ours: read it again now, so a run another process moved
      // on in between is continued from where it is, and a record replaced by another run is not resumed at all.
      const now = readSwapRecord(resumed.path);
      if (!now || now.run_id !== resumed.record.run_id) {
        throw swapRefusal('brain_in_use', 'another process changed this swap\'s run record while this resume started.',
          'Read gbrain engine swap --status, then run gbrain engine swap --to rust --resume again if the run is not finished.');
      }
      resumed.record = now;
    } else {
      engine = await (deps.openEngine ?? openConfiguredEngine)();
    }
    const postgresSource = running && config && swapSourceKind(config) === 'postgres';
    if (postgresSource && (await (deps.run?.postgresSessions ?? postgresSessionsInUse)(engine)) > 0) {
      throw swapRefusal('brain_in_use', 'another gbrain process is connected to this brain\'s database (a gbrain serve, a worker, a shadow-serving process or a running command).',
        'The write fence refuses their writes for the whole run, so stop them first (gbrain serve, gbrain jobs work, autopilot), then run the swap again.');
    }
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const dataDir = deps.dataDir ?? home;
    // The switch is the environment OR the brain's config row, read through the engine it runs on now (the shadow
    // replays that row into the destination store). The destination itself is read from the destination, never from
    // `engine`; with the switch off nothing about it is read at all.
    const multiuser = await rustMultiuserOfBrain(engine, env);
    // With the switch off, `{ multiuser: false }` carries only the switch (no evidence counts; managed_storage reads it).
    const evidence = !multiuser ? null : deps.resolveDestination
      ? await resolveSwapDestination(brainId, deps.resolveDestination)
      : configDestination(brainId, { env, multiuser, rustServerUrl: (deps.rustServerUrl ?? configuredRustServerUrl)(), storeBrainId: deps.storeBrainId ?? configuredStoreBrainId });
    const destination = evidence ? { multiuser, expectedBrainId: brainId, destination: evidence } : { multiuser: false };
    const envNames = ENGINE_SELECTING_ENV.filter(v => (env[v] ?? '') !== '');
    const services = home ? serviceDefinitions(home) : [];
    const configured = config ?? loadConfig();
    const brainKey = resumed ? resumed.record.brain.key : configured ? shadowBrainKey(toEngineConfig(configured)) : null;
    const shadowDir = resumed ? resumed.record.shadow_dir : brainKey ? shadowDirFor(brainKey) : '';
    const primary = engine;
    // A run that succeeded has nothing left to resume, whatever the brain's mode now (a failback can move the config back).
    // A resume from the Rust route re-read its record under the old primary's lock: a run another process finished in
    // between is reported finished, not refused.
    const recorded = resumed ? resumed.record : parsed.resume && brainKey ? readSwapRecord(swapRecordPath(brainKey)) : null;
    if (!resumed && recorded?.state === 'succeeded') throw nothingToResumeError(recorded);
    const plan = resumed ? null : await planEngineSwap(primary, {
      // The one status builder `gbrain engine shadow status --json` prints (src/shadow/status-document.ts).
      readShadowStatus: deps.readShadowStatus ?? (async (primary) => (await readConfiguredShadowStatus(() => (configured ? toEngineConfig(configured) : null), deps.now, primary)) as ShadowStatus | null),
      readEpochId: deps.readEpochId, now: deps.now, policy: deps.policy, rustServes: deps.rustServes, clock: deps.clock, sleep: deps.sleep,
      destination,
      envNames, services,
      disk: { path: dataDir, free_bytes: dataDir ? (deps.freeBytes ?? freeBytes)(dataDir) : null },
      remoteMcpConfigured: !!configured?.remote_mcp,
      readGapEvidence: deps.readGapEvidence ?? defaultGapEvidence,
      managedSwapEnv: env[MANAGED_SWAP_ENV],
    }).catch(async (e: unknown) => {
      // A refused resume names the recorded run and the fence as the primary has it, never "nothing changed"
      // (refusals.ts managedResumeError). A fence that cannot be read counts as up: the message never claims writes work.
      if (!recorded || !(e instanceof OperationError) || e.reason !== 'managed_storage') throw e;
      throw managedResumeError(e, recorded, await primaryFenceState(primary, recorded.run_id).catch((): ResumeFence => ({ state: 'up' })));
    });
    if (!running && parsed.plan && plan) {
      out(parsed.json ? JSON.stringify(plan, null, 2) : renderPlanText(plan));
      return 0;
    }
    if (!running && plan) {
      // No approval: the plan's hash and how to approve it; nothing ran (the graduation contract).
      throw opError('confirmation_required', `The swap needs your approval of plan ${plan.plan_hash} (verdict ${plan.verdict}). Nothing was written.`,
        `Read it with gbrain engine swap --to rust --plan, then run gbrain engine swap --to rust --yes --expect ${plan.plan_hash}.`,
        { docs: 'docs/guides/engine-swap.md#run', fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--yes', '--expect', plan.plan_hash], consent: [], actor: 'user', requires_exclusive: true,
          why: 'Moves this brain to the Rust engine under the plan the user read.', user_message: `Run the engine swap the plan describes (plan ${plan.plan_hash})?` } });
    }
    if (!brainKey || !config) throw noBrainError();
    const recordPath = resumed ? resumed.path : swapRecordPath(brainKey);
    // A resumed run probes the target its record carries; a new run, the one its plan bound.
    const probeTarget = parsed.resume && recorded ? resumedProbeTarget(recorded, evidence, line => err(line)) : plannedProbeTarget(evidence);
    const runDeps: SwapRunDeps = {
      primary: engine, config, brainKey, shadowDir, rustStore: resumed ? resumed.record.rust_store : join(shadowDir, 'store'), hostId: localHostId(),
      ...(postgresSource && config?.database_url ? { postgres: { url: config.database_url, tools: deps.run?.pgTools } } : {}),
      openRust: deps.run?.openRust ?? defaultOpenRust(engine, shadowDir),
      storeFence: deps.run?.storeFence ?? (defaultStoreFence(resumed ? resumed.record.rust_store : join(shadowDir, 'store'))),
      prober: runProberFor(deps.run?.prober ?? subprocessProber(), probeTarget, env, deps.run?.servedProbe ?? probeServedUntil, line => err(line)),
      probeTarget,
      // Only a plan with a served destination checks the brain server, so only it mints a probe token.
      ...(probeTarget ? { probeCredential: deps.run?.probeCredential ?? storeProbeCredential(() => openRustStoreEngine(resumed ? resumed.record.rust_store : join(shadowDir, 'store')), defaultProbeTokenCall) } : {}),
      routeCheck: () => routeOverrideRefusal(envNames, services),
      recordPath, fs: deps.run?.fs, now: deps.now ? () => deps.now! : undefined,
      progress: line => err(line), beforeState: deps.run?.beforeState, onStep: deps.run?.onStep, intervalRows: deps.run?.intervalRows,
      managedSwapEnv: env[MANAGED_SWAP_ENV],
    };
    let record: SwapRecord;
    if (parsed.resume) {
      if (!recorded) throw usage('No swap run of this brain is recorded; start one with --yes --expect <plan hash>.');
      // A run resumed from the Rust route is past cutover: it has no plan to check again (the run's own steps still refuse).
      record = plan ? await resumeRecord(recorded, parsed.expect, { plan, runDeps, brainKey, engine, postgresSource: !!postgresSource, deps }) : recorded;
    } else if (!plan) {
      throw usage('A swap run resumed from the Rust route takes --resume only.');
    } else {
      // Every refusal comes before the first write: the hash, then what the Rust engine cannot serve, then readiness,
      // then routes and the addon.
      if (parsed.expect !== plan.plan_hash) throw previewChanged(plan.plan_hash, parsed.expect);
      await preRunChecks({ plan, runDeps, brainKey, engine, postgresSource: !!postgresSource, deps }, true);
      record = startRecord(runDeps, plan.plan_hash, plan.policy.hash, plan.managed_known_losses !== undefined, plan.seed.gaps.plan_digest);
    }
    const done = await runSwapStates(record, runDeps);
    out(parsed.json ? JSON.stringify({ schema_version: 1, run: done }, null, 2) : `${renderStatus(done)}\nThe brain now runs on the Rust engine; the old engine stays fenced as the way back.`);
    return 0;
  } catch (e) {
    return writeError(e, parsed);
  } finally {
    if (engine) await engine.disconnect().catch(() => undefined);
    releaseCustody?.();
  }
}
