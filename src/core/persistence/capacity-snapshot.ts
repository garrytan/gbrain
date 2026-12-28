/**
 * #6696 (A4): pushed capacity warnings, from a per-engine snapshot that one
 * light forecast (capacity-forecast.ts) fills at most once a minute (the
 * #6650 `cachedTerminalSummary` pattern); a write never computes a forecast.
 *
 * `write_capacity_low` (notice kind `info`, so `gbrain notices mute
 * write_capacity_low` mutes it on receipts and skips the 7-day forecast walk)
 * names every cumulative cap at or past 80% or out within
 * `persistence.capacity.warn_days`. Write and sync receipts carry it at most
 * once an hour per process per scope and resource; `gbrain sync status`,
 * doctor and autopilot cycle output carry it every time.
 * `write_capacity_backpressure` (kind `degraded`, never muted) fires once
 * when a scope passes the background pause line (A5), again only after it
 * clears and passes it anew — even when `write_capacity_low` is muted, via
 * a lightweight counter-only check that never runs the 7-day forecast walk.
 *
 * #6803 C4: the shared fetch carries its own server-side bound
 * (CAPACITY_FETCH_BOUND_MS) and a timed-out fetch is never cached, so the next
 * caller fetches again. Read paths that must answer quickly (`gbrain sync
 * status`, write and sync receipts) wait on the shared fetch only until one
 * absolute deadline (`capacitySnapshotWithin`, CAPACITY_READ_WAIT_MS) and get
 * `unknown` for that call alone. An unknown snapshot yields no notices and
 * leaves the throttle and pause-transition state as it was, so a pause that
 * continues across a slow read is neither cleared nor announced again.
 */
import type { Notice } from '../agent-output.ts';
import { DEFAULT_JOURNAL_LIMITS, principalKey, type JournalLimits, type Principal, type SqlEngine } from './model.ts';
import { BACKGROUND_PRODUCERS } from './admission-origin.ts';
import { readCapacityConfig, readCapacityForecast } from './capacity-forecast.ts';
import { journalLimitKey, readJournalLimits, recommendedLimit } from './limits.ts';
import { CAPACITY_VERIFY } from './capacity-verify.ts';
import { readCapacityCounters } from './capacity-view.ts';
import { deadlineBoundEngine, deadlineFailure, withStatementDeadline } from '../statement-deadline.ts';
import { engineKey } from '../engine-key.ts';
import type { BrainEngine } from '../engine.ts';
/** An engine that reads the journal limits (the snapshot's forecast does). */
type JournalEngine = SqlEngine & Pick<BrainEngine, 'readJournalLimitRows' | 'readCapacityForecastInputs' | 'getConfigValues'>;

export const CAPACITY_SNAPSHOT_TTL_MS = 60_000;
export const CAPACITY_NOTICE_INTERVAL_MS = 60 * 60_000;
/** Server-side bound of the shared snapshot fetch. */
export const CAPACITY_FETCH_BOUND_MS = 10_000;
/** How long a status read or receipt waits for the shared fetch. */
export const CAPACITY_READ_WAIT_MS = 1_500;

export interface CapacityAttention {
  scope: string; resource: 'lifetime_ids' | 'terminal_bytes'; used: number; limit: number; pct: number;
  days_to_exhaustion: number | null; config_key: string; recommended_limit: number; command: string;
}
export interface CapacitySnapshot {
  /** Every cumulative cap of every scope (the /metrics gauges). */
  rows: CapacityAttention[];
  /** Caps at or past the warn percentage or out within the warn days. */
  low: CapacityAttention[];
  /** Caps past the background pause line: background producers refuse there. */
  paused: CapacityAttention[];
  pause_pct: number;
  status: 'ok' | 'unknown';
}

export interface SharedCapacityCacheEntry {
  at: number;
  snapshot: CapacitySnapshot;
  expiresAt?: number;
}

/** Host-provided cross-process snapshot cache (injected from CLI/host so core stays free of filesystem reads). */
export interface SharedCapacityCache {
  read(engine: object, now: number): SharedCapacityCacheEntry | null;
  write(engine: object, at: number, snapshot: CapacitySnapshot): void;
  invalidate?(engine: object, now?: number): void;
}

export const CAPACITY_LOW_NOTICE_CODE = 'write_capacity_low';

interface FullSnapshotEntry {
  at: number;
  fetchedAt: number;
  value: Promise<CapacitySnapshot>;
  resolved?: CapacitySnapshot;
  fromDisk?: boolean;
  expiresAt?: number;
}
interface PausedOnlyEntry {
  at: number;
  value: Promise<CapacitySnapshot>;
}
interface EngineSnapshotSlot {
  full?: FullSnapshotEntry;
  paused?: PausedOnlyEntry;
}

let snapshots = new WeakMap<object, EngineSnapshotSlot>();
/** Per engine: when each scope|resource last showed `write_capacity_low`, and which are inside the pause. */
let noticeState = new WeakMap<object, { lowShownAt: Map<string, number>; pausedShown: Set<string> }>();
let defaultSharedCache: SharedCapacityCache | null = null;

const UNKNOWN: CapacitySnapshot = { rows: [], low: [], paused: [], pause_pct: 0, status: 'unknown' };
export const UNKNOWN_CAPACITY_SNAPSHOT: CapacitySnapshot = UNKNOWN;

export function setDefaultSharedCapacityCache(cache: SharedCapacityCache | null): void {
  defaultSharedCache = cache;
}

function resolveSharedCache(override?: SharedCapacityCache | null): SharedCapacityCache | null {
  return override === undefined ? defaultSharedCache : override;
}

function readSharedSafe(shared: SharedCapacityCache | null, engine: object, now: number): SharedCapacityCacheEntry | null {
  if (!shared) return null;
  try {
    const entry = shared.read(engine, now);
    return entry && entry.snapshot.status === 'ok' ? entry : null;
  } catch { // silent-read-ok: cross-process disk cache is best-effort and fails open
    return null;
  }
}

function writeSharedSafe(shared: SharedCapacityCache | null, engine: object, at: number, snapshot: CapacitySnapshot): void {
  if (!shared || snapshot.status !== 'ok') return;
  try {
    shared.write(engine, at, snapshot);
  } catch { /* best-effort fail-open */ }
}

function getOrCreateSlot(cacheKey: object): EngineSnapshotSlot {
  let slot = snapshots.get(cacheKey);
  if (!slot) snapshots.set(cacheKey, slot = {});
  return slot;
}

/**
 * The snapshot for `engine`, shared by every caller within CAPACITY_SNAPSHOT_TTL_MS (in flight included), keyed on the real
 * engine behind any wrapper (`engineKey`), and optionally backed by a cross-process shared disk cache. The fetch is bounded at
 * CAPACITY_FETCH_BOUND_MS; a fetch that timed out is dropped from the cache (the next caller fetches again), any other
 * failed read is cached in-process as `unknown` and never written to the shared disk cache.
 */
export function cachedCapacitySnapshot(
  engine: JournalEngine,
  now: number = Date.now(),
  opts: { sharedCache?: SharedCapacityCache | null } = {},
): Promise<CapacitySnapshot> {
  const cacheKey = engineKey(engine);
  const slot = getOrCreateSlot(cacheKey);
  const hit = slot.full;
  const liveOnly = opts.sharedCache === null;
  const hitFresh = hit !== undefined
    && !(liveOnly && hit.fromDisk)
    && now - hit.at < CAPACITY_SNAPSHOT_TTL_MS
    && (hit.expiresAt === undefined || now < hit.expiresAt);
  if (hitFresh) return hit.value;
  const shared = resolveSharedCache(opts.sharedCache);
  const disk = readSharedSafe(shared, engine, now);
  if (disk && (!hit || hit.fromDisk || disk.at > hit.fetchedAt)) {
    const value = Promise.resolve(disk.snapshot);
    slot.full = { at: now, fetchedAt: disk.at, value, resolved: disk.snapshot, fromDisk: true, expiresAt: disk.expiresAt };
    return value;
  }
  const bounded = deadlineBoundEngine(engine);
  const startedAt = Date.now();
  const fetch = withStatementDeadline({ startedAt, deadlineAt: startedAt + CAPACITY_FETCH_BOUND_MS, expired: false },
    () => {
      const config = readCapacityConfig(bounded);
      return Promise.all([readCapacityForecast(bounded, { light: true, config }), config]);
    });
  const entry: FullSnapshotEntry = { at: now, fetchedAt: now, value: Promise.resolve(UNKNOWN) };
  const value: Promise<CapacitySnapshot> = fetch.then(([forecast, { pauseShare: share }]): CapacitySnapshot => {
    const attention = (row: typeof forecast.rows[number]): CapacityAttention => ({ scope: row.scope, resource: row.resource, used: row.used, limit: row.limit,
      pct: row.pct, days_to_exhaustion: row.days_to_exhaustion, config_key: row.config_key, recommended_limit: row.recommended_limit,
      command: `gbrain config set ${row.config_key} ${row.recommended_limit}` });
    const snapshot: CapacitySnapshot = { rows: forecast.rows.map(attention), low: forecast.rows.filter(row => row.status !== 'ok').map(attention),
      paused: forecast.rows.filter(row => row.used >= Math.floor(row.limit * share)).map(attention), pause_pct: Math.round(share * 100), status: 'ok' };
    entry.resolved = snapshot;
    if (snapshots.get(cacheKey)?.full === entry) writeSharedSafe(shared, engine, now, snapshot);
    return snapshot;
  }).catch((error: unknown): CapacitySnapshot => {
    entry.resolved = UNKNOWN;
    if (deadlineFailure(error) && snapshots.get(cacheKey)?.full === entry) delete snapshots.get(cacheKey)!.full;
    return UNKNOWN;
  });
  entry.value = value;
  slot.full = entry;
  return value;
}

/**
 * Synchronously reads an already-settled in-process or fresh shared disk snapshot without issuing any database query
 * and without blocking behind an in-flight forecast fetch.
 */
export function peekCachedCapacitySnapshot(
  engine: JournalEngine,
  now: number = Date.now(),
  opts: { sharedCache?: SharedCapacityCache | null } = {},
): CapacitySnapshot | null {
  const cacheKey = engineKey(engine);
  const hit = snapshots.get(cacheKey)?.full;
  const liveOnly = opts.sharedCache === null;
  if (hit && !(liveOnly && hit.fromDisk) && now - hit.at < CAPACITY_SNAPSHOT_TTL_MS && (hit.expiresAt === undefined || now < hit.expiresAt)) {
    return hit.resolved?.status === 'ok' ? hit.resolved : null;
  }
  const shared = resolveSharedCache(opts.sharedCache);
  const disk = readSharedSafe(shared, engine, now);
  if (!disk) return null;
  if (!hit || hit.fromDisk || disk.at > hit.fetchedAt) {
    getOrCreateSlot(cacheKey).full = { at: now, fetchedAt: disk.at, value: Promise.resolve(disk.snapshot), resolved: disk.snapshot, fromDisk: true, expiresAt: disk.expiresAt };
  }
  return disk.snapshot;
}

async function computePausedOnly(bounded: JournalEngine): Promise<CapacitySnapshot> {
  const [limits, config] = await Promise.all([readJournalLimits(bounded), readCapacityConfig(bounded)]);
  const pausePct = Math.round(config.pauseShare * 100);
  const hasFiniteCap = [limits.brainLifetimeIds, limits.brainTerminalBytes, limits.principalLifetimeIds, limits.principalTerminalBytes].some(Number.isFinite);
  if (!hasFiniteCap) return { rows: [], low: [], paused: [], pause_pct: pausePct, status: 'ok' };
  const counters = await readCapacityCounters(bounded as BrainEngine);
  const paused: CapacityAttention[] = [];
  for (const counter of counters) {
    const prefix = counter.key === 'brain' ? 'brain' : 'principal';
    for (const resource of ['lifetime_ids', 'terminal_bytes'] as const) {
      const setting = `${prefix}${resource === 'lifetime_ids' ? 'LifetimeIds' : 'TerminalBytes'}` as keyof JournalLimits;
      const limit = limits[setting] ?? DEFAULT_JOURNAL_LIMITS[setting];
      if (!Number.isFinite(limit)) continue;
      const used = Number(counter[resource]);
      if (used < Math.floor(limit * config.pauseShare)) continue;
      const pct = limit > 0 ? Math.round(used / limit * 1000) / 10 : used > 0 ? 100 : 0;
      const configKey = journalLimitKey(setting);
      const rec = recommendedLimit(resource, used, limit, { perDay: 0, netPerDay: 0 }, 0);
      paused.push({ scope: counter.key, resource, used, limit, pct, days_to_exhaustion: null, config_key: configKey, recommended_limit: rec,
        command: `gbrain config set ${configKey} ${rec}` });
    }
  }
  return { rows: [], low: [], paused, pause_pct: pausePct, status: 'ok' };
}

/**
 * Lightweight counter-only backpressure check used when `write_capacity_low` is muted and no fresh cached snapshot
 * exists. Never calls `readCapacityForecastInputs` or walks `persistence_requests` / `persistence_effects`.
 */
export async function pausedOnlyCapacitySnapshot(
  engine: JournalEngine,
  now: number = Date.now(),
  deadlineAt?: number,
): Promise<CapacitySnapshot> {
  const cacheKey = engineKey(engine);
  const slot = getOrCreateSlot(cacheKey);
  const hit = slot.paused;
  let value: Promise<CapacitySnapshot>;
  if (hit && now - hit.at < CAPACITY_SNAPSHOT_TTL_MS) {
    value = hit.value;
  } else {
    const bounded = deadlineBoundEngine(engine);
    const startedAt = Date.now();
    const entry: PausedOnlyEntry = { at: now, value: Promise.resolve(UNKNOWN) };
    value = withStatementDeadline({ startedAt, deadlineAt: startedAt + CAPACITY_FETCH_BOUND_MS, expired: false },
      () => computePausedOnly(bounded)).catch((error: unknown): CapacitySnapshot => {
      if (deadlineFailure(error) && snapshots.get(cacheKey)?.paused === entry) delete snapshots.get(cacheKey)!.paused;
      return UNKNOWN;
    });
    entry.value = value;
    slot.paused = entry;
  }
  if (deadlineAt === undefined) return value;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<CapacitySnapshot>((resolve) => { timer = setTimeout(() => resolve(UNKNOWN), Math.max(0, deadlineAt - Date.now())); });
  try {
    return await Promise.race([value, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** Drops the in-process and cross-process cached snapshot for `engine` (e.g. after a cap or threshold config change). */
export function invalidateCapacitySnapshot(engine: object, opts: { sharedCache?: SharedCapacityCache | null; now?: number } = {}): void {
  snapshots.delete(engineKey(engine));
  const shared = resolveSharedCache(opts.sharedCache);
  if (shared?.invalidate) {
    try { shared.invalidate(engine, opts.now ?? Date.now()); } catch { /* best-effort fail-open */ }
  }
}

/** The shared snapshot, or `unknown` for this call alone when it is not ready by `deadlineAt` (the fetch keeps going for later callers). */
export async function capacitySnapshotWithin(
  engine: JournalEngine,
  deadlineAt: number,
  now: number = Date.now(),
  opts: { sharedCache?: SharedCapacityCache | null } = {},
): Promise<CapacitySnapshot> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<CapacitySnapshot>((resolve) => { timer = setTimeout(() => resolve(UNKNOWN), Math.max(0, deadlineAt - Date.now())); });
  try {
    return await Promise.race([cachedCapacitySnapshot(engine, now, opts), late]);
  } finally {
    clearTimeout(timer);
  }
}

const key = (row: CapacityAttention) => `${row.scope}|${row.resource}`;
const describe = (row: CapacityAttention) => `${row.scope} ${row.resource} ${row.used}/${row.limit} (${row.pct}%`
  + `${row.days_to_exhaustion !== null ? `, about ${row.days_to_exhaustion} day(s) left` : ''})`;
const VERIFY = CAPACITY_VERIFY;

/**
 * GST-2107: this notice rides receipts, sync status and cycle output whatever the call did, so it says first that it is not a
 * refusal and its fix is the read-only forecast; the cap raise stays in doctor's finding for the brain host's operator, never in
 * the tail of a write an agent may read as a refusal.
 */
function lowNotice(rows: CapacityAttention[]): Notice {
  return { code: 'write_capacity_low', kind: 'info',
    why: `This notice is not a refusal: writes still work, and this call's own result says what it did. Write capacity is running low: ${rows.map(describe).join('; ')}; admission refuses only at the cap. `
      + 'gbrain doctor --only persistence_capacity --json reads the forecast and the remedy for the brain host.',
    fix: { argv: [...VERIFY.argv], mcp: VERIFY.mcp, consent: [], actor: 'agent', requires_exclusive: false,
      why: 'Reads which cap is running low, its forecast and the remedy, read-only; nothing needs to change for this call.', verify: VERIFY,
      docs: 'docs/guides/concurrent-writes.md#quota-near-exhaustion' } };
}

function pausedNotice(rows: CapacityAttention[], pausePct: number): Notice {
  const [first] = rows;
  return { code: 'write_capacity_backpressure', kind: 'degraded',
    why: `Background writes are paused: ${rows.map(describe).join('; ')} passed the ${pausePct}% pause line (persistence.capacity.background_pause_pct). `
      + `Paused: ${BACKGROUND_PRODUCERS.join(', ')}. Interactive writes keep the rest of the cap.`,
    fix: { argv: ['gbrain', 'config', 'set', first!.config_key, String(first!.recommended_limit)], consent: [], actor: 'host_admin', requires_exclusive: false,
      why: 'Moves the pause line by raising the cap; request ids never free, receipt bytes free as receipts compact.', verify: VERIFY,
      docs: 'docs/guides/write-refusals.md#write_capacity_backpressure' } };
}

/**
 * The capacity notices one output carries. `throttle` (write and sync
 * receipts) shows `write_capacity_low` at most once an hour per process per
 * brain, scope and resource; unthrottled (sync status, doctor, cycle output) shows it
 * whenever a cap needs attention. The pause notice fires on each transition
 * into the pause, in either mode, even when `write_capacity_low` is muted (via
 * a counter-only check that never runs the 7-day forecast walk). `scopes` limits both
 * to the scopes a caller may see (a remote client: the brain and its own principal).
 * `deadlineAt` bounds the wait for the shared snapshot (`capacitySnapshotWithin`); `snapshot` reuses one the caller
 * already read. An unknown snapshot yields no notices and changes no throttle or pause-transition state.
 */
export async function capacityNotices(
  engine: JournalEngine,
  opts: {
    throttle: boolean;
    now?: number;
    scopes?: string[];
    deadlineAt?: number;
    snapshot?: CapacitySnapshot;
    muted?: ReadonlySet<string>;
    sharedCache?: SharedCapacityCache | null;
  } = { throttle: true },
): Promise<Notice[]> {
  const now = opts.now ?? Date.now();
  const lowMuted = opts.muted?.has(CAPACITY_LOW_NOTICE_CODE) === true;
  let snapshot: CapacitySnapshot;
  if (opts.snapshot !== undefined) {
    snapshot = opts.snapshot;
  } else if (lowMuted) {
    const cached = peekCachedCapacitySnapshot(engine, now, { sharedCache: opts.sharedCache });
    snapshot = cached ?? await pausedOnlyCapacitySnapshot(engine, now, opts.deadlineAt);
  } else {
    snapshot = opts.deadlineAt !== undefined
      ? await capacitySnapshotWithin(engine, opts.deadlineAt, now, { sharedCache: opts.sharedCache })
      : await cachedCapacitySnapshot(engine, now, { sharedCache: opts.sharedCache });
  }
  if (snapshot.status === 'unknown') return [];
  const visible = (row: CapacityAttention) => !opts.scopes || opts.scopes.includes(row.scope);
  const stateKey = engineKey(engine);
  let state = noticeState.get(stateKey);
  if (!state) noticeState.set(stateKey, state = { lowShownAt: new Map(), pausedShown: new Set() });
  const { lowShownAt, pausedShown } = state;
  const notices: Notice[] = [];
  if (!lowMuted) {
    const candidates = snapshot.low.filter(visible);
    const low = opts.throttle ? candidates.filter(row => now - (lowShownAt.get(key(row)) ?? -Infinity) >= CAPACITY_NOTICE_INTERVAL_MS) : candidates;
    if (low.length) {
      if (opts.throttle) for (const row of low) lowShownAt.set(key(row), now);
      notices.push(lowNotice(low));
    }
  }
  const pausedNow = new Set(snapshot.paused.map(key));
  for (const shown of pausedShown) if (!pausedNow.has(shown)) pausedShown.delete(shown);
  const started = snapshot.paused.filter(row => visible(row) && !pausedShown.has(key(row)));
  if (started.length) {
    for (const row of started) pausedShown.add(key(row));
    notices.push(pausedNotice(started, snapshot.pause_pct));
  }
  return notices;
}

export function __resetCapacityNoticesForTests(): void {
  noticeState = new WeakMap();
}

export function __resetCapacitySnapshotCacheForTests(): void {
  snapshots = new WeakMap();
}

/** #6696 (A4): a write receipt's capacity notices, throttled hourly per scope; a remote caller sees only the brain and its own principal. Never throws. */
export async function writeReceiptCapacityNotices(
  engine: JournalEngine,
  ctx: { remote?: boolean; auth?: { principal?: Principal } },
  opts: { muted?: ReadonlySet<string>; sharedCache?: SharedCapacityCache | null } = {},
): Promise<Notice[]> {
  const scopes = ctx.remote === false ? undefined : ['brain', ...(ctx.auth?.principal ? [principalKey(ctx.auth.principal)] : [])];
  return capacityNotices(engine, {
    throttle: true,
    scopes,
    deadlineAt: Date.now() + CAPACITY_READ_WAIT_MS,
    muted: opts.muted,
    sharedCache: opts.sharedCache,
  }).catch(() => []);
}
