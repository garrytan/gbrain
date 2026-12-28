/**
 * Kill switches for write-path behaviors, read from one per-process snapshot.
 *
 * Every switch is on by default unless its entry says `defaultOn: false`. An
 * environment variable overrides the brain config key; `0` or `false` (either
 * source) turns a switch off, `1` or `true` turns it on. The snapshot
 * reads every switch key in one statement and is reused for SWITCH_TTL_MS, so
 * `gbrain config set <key> false` reaches a running `serve` within that time
 * without a round trip per write. Config writes are trusted-local only (no
 * remote operation writes config), so a remote caller cannot flip a switch.
 */
import type { SqlEngine } from './model.ts';
import { DEFAULT_PREPARATION_POLICY, PREPARATION_BUDGET_CONFIG_KEYS, resolvePreparationPolicy, type PreparationPolicy } from './preparation-budget.ts';
/**
 * Kill switches for write-path behaviors, read from one per-process snapshot.
 *
 * Every switch is on by default unless its entry says `defaultOn: false`. An
 * environment variable overrides the brain config key; `0` or `false` (either
 * source) turns a switch off, `1` or `true` turns it on. The snapshot
 * reads every switch key in one statement and is reused for SWITCH_TTL_MS, so
 * `gbrain config set <key> false` reaches a running `serve` within that time
 * without a round trip per write. Config writes are trusted-local only (no
 * remote operation writes config), so a remote caller cannot flip a switch.
 */
import type { RawSqlEngine } from './model.ts';
import { readConfigMap } from '../config-values.ts';
import { withoutReadDeadline } from '../read-deadline.ts';

export const WRITE_SWITCHES = {
  /** Phase 4.1/4.3/4.4: single page writes publish as a group of one, the own admission claims directly, publication reuses a warm connection. */
  single_write_group: { key: 'persistence.single_write_group', env: 'GBRAIN_SINGLE_WRITE_GROUP' },
  /** Phase 4.2: per-process cache of pre-admission reads that admission rechecks under lock. */
  preadmit_cache: { key: 'persistence.preadmit_cache', env: 'GBRAIN_PREADMIT_CACHE' },
  /** Batched waiver runs; `GBRAIN_SYNC_WAIVE_NOOP=0` wins over it. */
  waive_batch: { key: 'sync.waive_batch', env: 'GBRAIN_SYNC_WAIVE_BATCH' },
  /** Phase 4.5: a foreground write goes ahead of queued sync groups that do not name its page; off restores the FIFO and the sync side's pauses. */
  foreground_priority: { key: 'sync.foreground_priority', env: 'GBRAIN_SYNC_FOREGROUND_PRIORITY' },
  /** #6278: every preparation has a deadline and a counted attempt; off restores the 30 s budget for remember/put_page/edit_page only and never counts. */
  preparation_deadlines: { key: 'persistence.preparation_deadlines', env: 'GBRAIN_PREPARATION_DEADLINES' },
  /**
   * #6317 (B1): resident processes (`sync`, `jobs`, `autopilot`, `mcp`) defer to the first live full consumer of their host
   * (consumer-election.ts) instead of starting their own. Off by default until Phase 0's preregistered reading sets it.
   */
  single_consumer: { key: 'persistence.single_consumer', env: 'GBRAIN_SINGLE_CONSUMER', defaultOn: false },
  /**
   * Convergence PR B: a page write that meets a worktree refresh is admitted `deferred` and publishes after the refresh, instead
   * of being refused `worktree_refreshing`. Off by default; turned on per brain once every routed producer polls its receipts.
   */
  refresh_barrier: { key: 'persistence.refresh_barrier', env: 'GBRAIN_REFRESH_BARRIER', defaultOn: false },
  /**
   * GST-5715 PR 1: single-page inline fast-import of cleanly committed Git HEAD ahead of Postgres.
   * Off by default in PR 1 for canary soak.
   */
  fast_import_ahead: { key: 'persistence.fast_import_ahead', env: 'GBRAIN_FAST_IMPORT_AHEAD', defaultOn: false },
  /**
   * GST-5715 PR 1: owner-host pre-admission check, bounded probe, and durable 120 s dirty-file retryable wait
   * (also gates consumer Class 2 probe fallback). Off by default in PR 1 for canary soak.
   */
  uncommitted_precheck: { key: 'persistence.uncommitted_precheck', env: 'GBRAIN_UNCOMMITTED_PRECHECK', defaultOn: false },
  /**
   * GST-5715 PR 1: three-way (DB, HEAD, disk) fence on matched files and baseline pin verification in git-door/effect-git.
   * Off by default in PR 1 for canary soak.
   */
  three_way_head_fence: { key: 'persistence.three_way_head_fence', env: 'GBRAIN_THREE_WAY_HEAD_FENCE', defaultOn: false },
  /**
   * GST-5715 PR 1: observe-only drift classifier shadow telemetry (logs classification without altering any response).
   * Off by default.
   */
  drift_classifier_shadow: { key: 'persistence.drift_classifier_shadow', env: 'GBRAIN_DRIFT_CLASSIFIER_SHADOW', defaultOn: false },
} as const;
export type WriteSwitch = keyof typeof WRITE_SWITCHES;
export type WriteSwitches = Record<WriteSwitch, boolean>;
export const WRITE_SWITCH_KEYS: readonly string[] = Object.values(WRITE_SWITCHES).map(s => s.key);
export const SWITCH_TTL_MS = 5000;

/** `sync.write_through` as the write path and onboarding read it: on unless explicitly off (#6449 shares the predicate with activation). */
export function writeThroughConfigured(value: string | null | undefined): boolean {
  return !/^(false|0|off|no)$/i.test(value ?? 'true');
}
const off = (value: string | null | undefined) => typeof value === 'string' && /^(0|false)$/i.test(value.trim());
const on = (value: string | null | undefined) => typeof value === 'string' && /^(1|true)$/i.test(value.trim());
/** One snapshot read: the switches plus the #6278 preparation budgets (preparation-budget.ts), so a claim never reads config on its own. */
export interface WriteSwitchSnapshot { switches: WriteSwitches; preparation: PreparationPolicy }
const snapshots = new WeakMap<object, { at: number; generation: number; read: Promise<WriteSwitchSnapshot> }>();
let generation = 0;
const SNAPSHOT_KEYS: readonly string[] = [...WRITE_SWITCH_KEYS, ...PREPARATION_BUDGET_CONFIG_KEYS];

function resolve(configured: Map<string, string>): WriteSwitchSnapshot {
  const out = {} as WriteSwitches;
  for (const [name, { key, env, defaultOn }] of Object.entries(WRITE_SWITCHES) as Array<[WriteSwitch, { key: string; env: string; defaultOn?: boolean }]>) {
    const fromEnv = process.env[env];
    const fromConfig = configured.get(key);
    out[name] = off(fromEnv) ? false : on(fromEnv) ? true : fromConfig === undefined ? defaultOn ?? true : !off(fromConfig);
  }
  return { switches: out, preparation: resolvePreparationPolicy(configured) };
}

/** GST-3449: what a switch resolves to while its config key is unset (its env override, else its default); null for any other key. */
export function unsetWriteSwitch(key: string, env: Record<string, string | undefined>): { value: boolean; env: string; fromEnv: boolean } | null {
  const entry = (Object.values(WRITE_SWITCHES) as Array<{ key: string; env: string; defaultOn?: boolean }>).find(s => s.key === key);
  if (!entry) return null;
  const fromEnv = env[entry.env];
  if (off(fromEnv) || on(fromEnv)) return { value: on(fromEnv), env: entry.env, fromEnv: true };
  return { value: entry.defaultOn ?? true, env: entry.env, fromEnv: false };
}

/** Read-through views of an engine (preparation config, pre-admission cache) and the engine they read through. */
const views = new WeakMap<object, object>();
export function registerEngineView<T extends object>(view: T, engine: object): T { views.set(view, engine); return view; }
/** The engine a view reads through (itself when it is not a view), so a view shares its engine's snapshots and memos. */
export function viewedEngine<T extends object>(engine: T): T { return (views.get(engine) as T | undefined) ?? engine; }

/**
 * The switch snapshot of `engine`'s brain, at most SWITCH_TTL_MS old. A failed read is not kept.
 * `signal` cancels a read this call starts (the consumer's tick reads under its phase deadline).
 */
export function readWriteSwitches(viewed: RawSqlEngine, opts: { now?: () => number; signal?: AbortSignal } = {}): Promise<WriteSwitches> {
  return readWriteSwitchSnapshot(viewed, opts).then(snapshot => snapshot.switches);
}
/** The switches and the preparation budgets of `engine`'s brain, from the same snapshot. */
export function readWriteSwitchSnapshot(viewed: RawSqlEngine, opts: { now?: () => number; signal?: AbortSignal } = {}): Promise<WriteSwitchSnapshot> {
  const now = opts.now ?? Date.now;
  const engine = viewedEngine(viewed);
  const held = snapshots.get(engine);
  if (held && held.generation === generation && now() - held.at < SWITCH_TTL_MS) return held.read;
  // Shared by every caller for SWITCH_TTL_MS, so it takes no caller's read deadline (as the statement it replaced did not).
  const read = withoutReadDeadline(() => readConfigMap(engine, SNAPSHOT_KEYS, { signal: opts.signal })).then(resolve);
  snapshots.set(engine, { at: now(), generation, read });
  read.catch(() => { if (snapshots.get(engine)?.read === read) snapshots.delete(engine); });
  return read;
}
/**
 * GBRA-156: a whole-table config read this process just took (the CLI's connect-time merge) is the switch snapshot as of
 * that read, kept for SWITCH_TTL_MS like any other; a snapshot already held is left alone.
 */
export function seedWriteSwitchSnapshot(viewed: object, rows: Record<string, string>, now: number = Date.now()): void {
  const engine = viewedEngine(viewed);
  const held = snapshots.get(engine);
  if (held && held.generation === generation && now - held.at < SWITCH_TTL_MS) return;
  snapshots.set(engine, { at: now, generation, read: Promise.resolve(resolve(new Map(Object.entries(rows)))) });
}
/** The preparation budgets in effect (defaults when the read fails). */
export async function readPreparationPolicy(engine: RawSqlEngine): Promise<PreparationPolicy> {
  return readWriteSwitchSnapshot(engine).then(snapshot => snapshot.preparation, () => ({ ...DEFAULT_PREPARATION_POLICY }));
}

export async function writeSwitchOn(engine: SqlEngine, name: WriteSwitch): Promise<boolean> {
  return (await readWriteSwitches(engine))[name];
}

/** GST-5715: report every active env-var override for write switches so rollback drills verify env does not beat DB config. */
export function writeSwitchEnvOverrides(env: Record<string, string | undefined>): Array<{ name: WriteSwitch; key: string; env: string; value: boolean }> {
  const out: Array<{ name: WriteSwitch; key: string; env: string; value: boolean }> = [];
  for (const [name, entry] of Object.entries(WRITE_SWITCHES) as Array<[WriteSwitch, { key: string; env: string; defaultOn?: boolean }]>) {
    const raw = env[entry.env];
    if (off(raw) || on(raw)) out.push({ name, key: entry.key, env: entry.env, value: on(raw) });
  }
  return out;
}

/** Test seam: the next read of every engine sees the current config. */
export function resetWriteSwitches(): void { generation++; }
