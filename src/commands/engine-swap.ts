/**
 * `gbrain engine swap --to rust` (PRs S5a and S5b): the plan, the run, its status and its resume.
 *
 *   --plan [--json]            read only: the verdict, every criterion, the policy, the blockers, routes, disk and the
 *                              plan hash (S5a);
 *   --yes --expect <hash>      runs the persisted states (src/core/engine-swap/run.ts) when the plan for the same brain
 *                              state has that hash and nothing refuses;
 *   --resume                   continues the recorded run from its last state;
 *   --status [--json]          prints the run record, without opening any engine.
 *
 * Dispatched before connectEngine() from `gbrain engine` (src/cli/commands/engine.ts). Without `--yes` the run gives
 * `confirmation_required` (exit 3) with the plan hash; it never prompts. Every refusal comes before the first write. This
 * build swaps a PGLite brain only (`--to rust`); a Postgres brain refuses `checkpoint_unavailable`, and there is no
 * failback command.
 *
 * Exit codes: 0 done (plan shown, run succeeded, status shown); 1 refused or failed (`refresh_unsettled`, `not_ready`,
 * `swap_not_open`, ...); 2 usage; 3 confirmation, a topology decision, a mounted brain (`team_brain`), managed storage
 * (`managed_storage`) or no shadow (`no_shadow`). `--json` prints one document on stdout; progress goes to stderr.
 */
import { existsSync, readdirSync, readFileSync, statfsSync } from 'node:fs';
import { join } from 'node:path';
import { writeCliError } from '../cli/cli-error.ts';
import { writeJsonDocument } from '../core/cli-force-exit.ts';
import { loadConfig, toEngineConfig, type GBrainConfig } from '../core/config.ts';
import { getCliOptions } from '../core/cli-options.ts';
import type { BrainEngine } from '../core/engine.ts';
import { noBrainError } from '../core/engine-connect.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import { inspectLockHolder } from '../core/pglite-lock.ts';
import { localHostId } from '../core/persistence/identity.ts';
import { blockerRefusal } from '../core/engine-swap/gates.ts';
import { findSwapRecordPath, readSwapRecord, swapRecordPath, type SwapRecord } from '../core/engine-swap/record.ts';
import { routeOverrideRefusal, subprocessProber } from '../core/engine-swap/route.ts';
import { assertSwapMayRun, runSwapStates, startRecord, type RustSide, type SwapRunDeps } from '../core/engine-swap/run.ts';
import { swapSourceKind } from '../core/engine-swap/source.ts';
import { shadowBrainKey, shadowDirFor } from '../shadow/state.ts';
import { ENGINE_SELECTING_ENV, planEngineSwap, type ServiceDefinition, type SwapPlan, type SwapPlanInputs } from '../core/engine-swap/plan.ts';
import { mountedBrainError, swapRefusal, SWAP_RECOVERY } from '../core/engine-swap/refusals.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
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

const HELP = `gbrain engine swap — move this brain to the Rust engine

  gbrain engine swap --to rust --plan [--json]            the plan and its hash; writes nothing
  gbrain engine swap --to rust --yes --expect <hash>     run the swap the plan describes
  gbrain engine swap --to rust --resume [--json]         continue a stopped run from its last state
  gbrain engine swap --status [--json]                   the recorded run, without opening the brain

This build swaps a PGLite brain to rust once the opt-in swap opens (Thu Dec 3) and the shadow evidence comes from a
build at or above the swap floor. See docs/guides/engine-swap.md.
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
    ...p.criteria.flatMap(c => [`  ${String(c.n).padStart(2)}. [${c.state}] ${c.name}: ${c.detail}`, ...(c.lines ?? []).map(l => `       ${l}`)]),
    `Engine-selecting variables set (names only): ${p.routes.env.length ? p.routes.env.join(', ') : 'none'}`,
    `Service definitions: ${p.routes.services.length ? p.routes.services.map(s => `${s.name} (${s.kind}${s.unread ? '; unreadable, names unknown' : s.sets.length ? `; sets ${s.sets.join(', ')}` : ''})`).join('; ') : 'none found'}`,
    `Free disk at ${p.disk.path || '(unknown)'}: ${p.disk.free_bytes === null ? 'unknown' : `${(p.disk.free_bytes / 2 ** 30).toFixed(1)} GiB`}`,
    `Capability report: ${p.deferred.capability_report}`,
    `Expected write pause: ${p.deferred.expected_write_pause}`,
    ...p.blockers.map(b => `Blocked: ${b.reason} (${b.detail}): ${SWAP_RECOVERY[b.reason].blocker}`),
    p.reason ? `A run would refuse with engine_swap_refused (${p.reason}): ${SWAP_RECOVERY[p.reason].blocker}` : 'READY is evidence, not permission: the swap needs its own approval.',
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

export interface EngineSwapCliDeps extends Pick<SwapPlanInputs, 'readShadowStatus' | 'readEpochId' | 'now' | 'rustServes' | 'clock' | 'sleep'> {
  env?: Readonly<Record<string, string | undefined>>;
  home?: string;
  /** Directory whose file system the plan reports free space for (default: home). */
  dataDir?: string;
  /** Opens the brain without migrating it (default: the configured engine). */
  openEngine?: () => Promise<BrainEngine>;
  /** Resolves the selected brain id (default: resolveBrainId, which reads --brain, GBRAIN_BRAIN_ID and .gbrain-mount). */
  resolveBrain?: (explicit: string | null) => string;
  /** The global --brain value (default: getCliOptions().brain). */
  cliBrain?: string | null;
  out?: (text: string) => void;
  err?: (text: string) => void;
  writeError?: (e: unknown, opts: { json: boolean }) => number;
  /** The run's seams (tests): the Rust side of state 3, the route probe, the addon check, the lock check, the build floor. */
  run?: Partial<Pick<SwapRunDeps, 'openRust' | 'prober' | 'fs' | 'beforeState' | 'intervalRows' | 'minAdapterVersion'>> & {
    addonCheck?: () => Promise<OperationError | null>;
    brainInUse?: (databasePath: string) => boolean;
  };
}

function loadedConfig(): GBrainConfig {
  const config = loadConfig();
  if (!config) throw noBrainError();
  return config;
}

async function openConfiguredEngine(configured?: GBrainConfig): Promise<BrainEngine> {
  const config = configured ?? loadedConfig();
  // Read only: PGLite creates a database at a missing path on connect, so a missing store is refused, never made.
  const engineConfig = toEngineConfig(config);
  // A brain with no server URL is a file datastore: its path must already exist.
  // An existing directory is not enough: PGLite runs initdb on a directory with no PG_VERSION.
  if (!engineConfig.database_url && (!engineConfig.database_path || !existsSync(join(engineConfig.database_path, 'PG_VERSION')))) {
    throw opError('no_brain', `No brain exists at ${engineConfig.database_path ?? '(no path configured)'}; the swap plan creates nothing.`,
      'Check the configured path with `gbrain engine status --json`; nothing was created.', { docs: 'docs/guides/engine-swap.md#plan' });
  }
  const { createEngine } = await import('../core/engine-factory.ts');
  const engine = await createEngine(engineConfig);
  await engine.connect(engineConfig);
  return engine;
}

async function defaultAddonCheck(): Promise<OperationError | null> {
  const { loadRustEngineAddon } = await import('../core/rust-engine/addon-loader.ts');
  const load = await loadRustEngineAddon();
  return load.ok ? null : opError(load.code, load.message, 'Install the Rust engine addon for this gbrain release, then run the plan again.', { reason: load.reason });
}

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

function renderStatus(r: SwapRecord | null): string {
  if (!r) return 'No engine swap run is recorded for this brain.';
  const lines = [
    `Engine swap run ${r.run_id}: ${r.state} (${r.brain.engine} -> rust), plan ${r.plan_hash}, policy ${r.policy_hash}`,
    `  started ${r.started_at}; updated ${r.updated_at}`,
    r.checkpoint ? `  checkpoint ${r.checkpoint.path} (${r.checkpoint.bytes} bytes, sha256 ${r.checkpoint.sha256.slice(0, 16)})` : '',
    r.fence ? `  write fence on ${r.fence.tables} table(s) since ${r.fence.at}; ${r.fence.drained} request(s) drained` : '',
    r.verify ? `  verified ${r.verify.digests.length} relation digest(s), ${r.verify.allocators.length} allocator(s), probe ${r.verify.probe}` : '',
    r.switch ? (r.state === 'switched' || r.state === 'succeeded' ? `  authority switched at ${r.switch.at} (was ${r.switch.previous.engine})` : `  authority switch prepared at ${r.switch.at} (the old engine, ${r.switch.previous.engine}, is recorded)`) : '',
    r.probe ? `  route probe: ${r.probe.effective_engine ?? 'none'} ${r.probe.ok ? 'answered' : 'failed'}` : '',
    r.error ? `  stopped at ${r.error.state}: ${r.error.code}${r.error.reason ? ` (${r.error.reason})` : ''}, diagnostic ${r.error.diagnostic_id}. Continue with --resume.` : '',
  ];
  return lines.filter(Boolean).join('\n');
}

/** The brain this run moves, as a config: the configured one, or (a `--resume` after the authority switch, when the config
 * names the Rust store) the PGLite brain the run record names. */
function runSource(config: GBrainConfig, resume: boolean): { config: GBrainConfig; record: SwapRecord | null } {
  if (swapSourceKind(config) !== 'rust') return { config, record: null };
  const path = resume ? findSwapRecordPath(null, config.database_path) : null;
  const record = path ? readSwapRecord(path) : null;
  if (!record || record.state === 'succeeded') throw usage('This brain already runs on the Rust engine.');
  return { config: { ...config, engine: record.brain.engine as GBrainConfig['engine'], database_path: record.brain.database_path }, record };
}

/** Runs the command; returns the exit code. */
export async function runEngineSwap(args: readonly string[], deps: EngineSwapCliDeps = {}): Promise<number> {
  const parsed = parseEngineSwapArgs(args);
  const out = deps.out ?? ((t: string) => { void writeJsonDocument(t, s => { process.stdout.write(`${s}\n`); }); });
  const err = deps.err ?? ((t: string) => { process.stderr.write(`${t}\n`); });
  const writeError = deps.writeError ?? ((e: unknown, o: { json: boolean }) => writeCliError(e, 'engine swap', o));
  if (parsed.help) { out(HELP.trimEnd()); return 0; }
  if (parsed.unsupported.length) return writeError(usage(`Not a flag of engine swap: ${parsed.unsupported.join(' ')}.`), parsed);
  const modes = [parsed.plan, parsed.yes || parsed.expect !== undefined, parsed.resume, parsed.status].filter(Boolean).length;
  if (modes > 1) return writeError(usage('Use one of --plan, --yes --expect <hash>, --resume or --status.'), parsed);
  if (!parsed.status && parsed.to !== 'rust') return writeError(usage(`--to ${parsed.to ?? '(missing)'} is not available: this build moves a brain to rust only.`), parsed);
  if (parsed.yes && !parsed.expect) return writeError(usage('--yes needs --expect <plan hash>: read it with gbrain engine swap --to rust --plan.'), parsed);
  if (parsed.expect !== undefined && !parsed.yes) return writeError(usage('--expect needs --yes: the run is approved with both.'), parsed);
  let brainId: string;
  // The global --brain flag is stripped into getCliOptions() before dispatch; a local one wins.
  const explicitBrain = parsed.brain ?? (deps.cliBrain !== undefined ? deps.cliBrain : getCliOptions().brain) ?? null;
  try { brainId = (deps.resolveBrain ?? resolveBrainId)(explicitBrain); } catch (e) { return writeError(e, parsed); }
  if (brainId !== HOST_BRAIN_ID) return writeError(mountedBrainError(brainId), parsed);
  if (parsed.status) {
    try {
      const config = loadedConfig();
      const path = findSwapRecordPath(shadowBrainKey(toEngineConfig(config)), config.database_path);
      const record = path ? readSwapRecord(path) : null;
      out(parsed.json ? JSON.stringify({ schema_version: 1, run: record }, null, 2) : renderStatus(record));
      return 0;
    } catch (e) { return writeError(e, parsed); }
  }
  const running = parsed.yes || parsed.resume;
  let engine: BrainEngine | null = null;
  try {
    const source = running ? runSource(loadedConfig(), parsed.resume) : null;
    const config = source?.config ?? null;
    if (running && config) {
      if (swapSourceKind(config) === 'postgres') {
        throw swapRefusal('checkpoint_unavailable', 'this build swaps only a PGLite brain, and this brain is on Postgres.',
          'The recovery checkpoint is a copy of a PGLite data directory; this build takes no checkpoint of a Postgres brain, so it writes nothing to one.');
      }
      const path = toEngineConfig(config).database_path;
      if (path && (deps.run?.brainInUse ?? ((p: string) => inspectLockHolder(p).held))(path)) {
        throw swapRefusal('brain_in_use', 'another process holds this brain (a gbrain serve, a shadow-serving process or a running command).',
          'The swap holds the brain for the whole run, so the writer must stop first. Stop it (gbrain serve stop, or end the command), then run the swap again.');
      }
    }
    engine = await (deps.openEngine ?? (() => openConfiguredEngine(config ?? undefined)))();
    const env = deps.env ?? process.env;
    const home = deps.home ?? env.HOME ?? '';
    const dataDir = deps.dataDir ?? home;
    const envNames = ENGINE_SELECTING_ENV.filter(v => (env[v] ?? '') !== '');
    const services = home ? serviceDefinitions(home) : [];
    const configured = config ?? loadConfig();
    const brainKey = source?.record?.brain.key ?? (configured ? shadowBrainKey(toEngineConfig(configured)) : null);
    const shadowDir = source?.record?.shadow_dir ?? (brainKey ? shadowDirFor(brainKey) : '');
    const runDeps = (): SwapRunDeps => {
      if (!brainKey || !config) throw noBrainError();
      return {
        primary: engine!, config, brainKey, shadowDir, rustStore: join(shadowDir, 'store'), hostId: localHostId(),
        openRust: deps.run?.openRust ?? defaultOpenRust(engine!, shadowDir),
        prober: deps.run?.prober ?? subprocessProber(),
        routeCheck: () => routeOverrideRefusal(envNames, services),
        recordPath: swapRecordPath(brainKey), fs: deps.run?.fs, now: deps.now ? () => deps.now! : undefined,
        progress: line => err(line), beforeState: deps.run?.beforeState, intervalRows: deps.run?.intervalRows,
        minAdapterVersion: deps.run?.minAdapterVersion,
      };
    };
    // The swap gates (open time, build floor, PGLite source) come before the record and the plan: a closed swap reads and waits for nothing.
    if (running) assertSwapMayRun(runDeps());
    if (parsed.resume) {
      // A resume reads the record, not a plan: the run re-checks what its steps left (the checkpoint, the fence), the
      // swap gates and the storage mode itself (runSwapStates).
      const existing = readSwapRecord(swapRecordPath(runDeps().brainKey));
      if (!existing) throw usage('No swap run of this brain is recorded; start one with --yes --expect <plan hash>.');
      const done = await runSwapStates(existing, runDeps());
      out(parsed.json ? JSON.stringify({ schema_version: 1, run: done }, null, 2) : `${renderStatus(done)}\nThe brain now runs on the Rust engine; the old engine stays fenced as the way back.`);
      return 0;
    }
    const plan = await planEngineSwap(engine, {
      readShadowStatus: deps.readShadowStatus, readEpochId: deps.readEpochId, now: deps.now, rustServes: deps.rustServes, clock: deps.clock, sleep: deps.sleep,
      envNames, services,
      disk: { path: dataDir, free_bytes: dataDir ? freeBytes(dataDir) : null },
      remoteMcpConfigured: !!configured?.remote_mcp,
      lockStorageMode: running,
    });
    if (parsed.plan) {
      out(parsed.json ? JSON.stringify(plan, null, 2) : renderPlanText(plan));
      return 0;
    }
    if (!running) {
      // No approval: the plan's hash and how to approve it; nothing ran (the graduation contract).
      throw opError('confirmation_required', `The swap needs your approval of plan ${plan.plan_hash} (verdict ${plan.verdict}). Nothing was written.`,
        `Read it with gbrain engine swap --to rust --plan, then run gbrain engine swap --to rust --yes --expect ${plan.plan_hash}.`,
        { docs: 'docs/guides/engine-swap.md#run', fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--yes', '--expect', plan.plan_hash], consent: [], actor: 'user', requires_exclusive: true,
          why: 'Moves this brain to the Rust engine under the plan the user read.', user_message: `Run the engine swap the plan describes (plan ${plan.plan_hash})?` } });
    }
    // Every refusal comes before the first write: the hash, then what the Rust engine cannot serve, then readiness,
    // then the swap gates, routes and the addon.
    const run = runDeps();
    if (parsed.expect !== plan.plan_hash) {
      throw opError('preview_changed', `The plan changed: its hash is ${plan.plan_hash}, not ${parsed.expect}. Nothing was written.`,
        'Read the plan again and confirm the new hash.', { docs: 'docs/guides/engine-swap.md#plan',
          fix: { argv: ['gbrain', 'engine', 'swap', '--to', 'rust', '--plan', '--json'], consent: [], actor: 'agent', requires_exclusive: false, why: 'Reads the current plan and its hash.' } });
    }
    if (plan.blockers.length) throw blockerRefusal(plan.blockers[0]!);
    if (plan.reason) {
      throw swapRefusal(plan.reason, `the readiness verdict is NOT READY (${plan.criteria.filter(c => c.gating && c.state !== 'pass').map(c => `criterion ${c.n} ${c.state}`).join(', ')}).`,
        'There is no override: keep the shadow running and read the report until the plan says READY.',
        plan.reason === 'not_ready' ? { argv: ['gbrain', 'engine', 'shadow', 'report', '--json'], consent: [], actor: 'agent', requires_exclusive: false, docs: SWAP_RECOVERY.not_ready.anchor, why: 'The shadow report lists what each criterion still needs.' } : undefined);
    }
    const override = run.routeCheck();
    if (override) throw override;
    const addon = await (deps.run?.addonCheck ?? defaultAddonCheck)();
    if (addon) throw addon;
    const record = startRecord(run, plan.plan_hash, plan.policy_hash);
    const done = await runSwapStates(record, run);
    out(parsed.json ? JSON.stringify({ schema_version: 1, run: done }, null, 2) : `${renderStatus(done)}\nThe brain now runs on the Rust engine; the old engine stays fenced as the way back.`);
    return 0;
  } catch (e) {
    return writeError(e, parsed);
  } finally {
    if (engine) await engine.disconnect().catch(() => undefined);
  }
}
