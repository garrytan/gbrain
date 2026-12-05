/**
 * #6696 (A4): pushed capacity warnings, from a per-engine snapshot that one
 * light forecast (capacity-forecast.ts) fills at most once a minute (the
 * #6650 `cachedTerminalSummary` pattern); a write never computes a forecast.
 *
 * `write_capacity_low` (notice kind `info`, so `gbrain notices mute
 * write_capacity_low` mutes it on receipts) names every cumulative cap at or
 * past 80% or out within `persistence.capacity.warn_days`. Write and sync
 * receipts carry it at most once an hour per process per scope and resource;
 * `gbrain sync status`, doctor and autopilot cycle output carry it every time.
 * `write_capacity_backpressure` (kind `degraded`, never muted) fires once
 * when a scope passes the background pause line (A5), again only after it
 * clears and passes it anew.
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
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import type { Notice } from '../agent-output.ts';
import { deleteNoticeCacheFileAsync, readNoticeCacheFileAsync, writeNoticeCacheFileAsync } from '../notice-ledger.ts';
import { principalKey, type JournalLimits, type Principal, type SqlEngine } from './model.ts';
import { BACKGROUND_PRODUCERS } from './admission-origin.ts';
import { readCapacityConfig, readCapacityForecast, type CapacityConfig, type CapacityForecast } from './capacity-forecast.ts';
import { readJournalLimits, recordForecastRates } from './limits.ts';
import { CAPACITY_VERIFY } from './capacity-verify.ts';
import { deadlineBoundEngine, deadlineFailure, engineCacheKey, withStatementDeadline } from '../statement-deadline.ts';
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

const snapshots = new WeakMap<object, { at: number; value: Promise<CapacitySnapshot> }>();
/** Per engine: when each scope|resource last showed `write_capacity_low`, and which are inside the pause. */
let noticeState = new WeakMap<object, { lowShownAt: Map<string, number>; pausedShown: Set<string> }>();

const UNKNOWN: CapacitySnapshot = { rows: [], low: [], paused: [], pause_pct: 0, status: 'unknown' };
const DISK_CACHE_VERSION = 1;
const DISK_CACHE_MAX_ENTRIES = 32;

type RecordedRate = Parameters<typeof recordForecastRates>[3][number];
interface DiskSnapshotEntry {
  v: number;
  at: number;
  fingerprint: string;
  snapshot: CapacitySnapshot;
  firstId: string | null;
  means: RecordedRate[];
}

export const CAPACITY_SNAPSHOT_CACHE_DIR = 'capacity-snapshots';

function asEngineKind(raw: unknown): BrainEngine['kind'] | null {
  switch (raw) {
    case 'postgres':
    case 'pglite':
    case 'rust':
      return raw;
    default:
      return null;
  }
}

export function snapshotDiskCacheKey(engine: object): string | null {
  const root = engineKey(engine) as {
    kind?: unknown;
    databasePath?: string;
    _savedConfig?: { database_url?: string; database_path?: string } | null;
  };
  const kind = asEngineKind(root.kind);
  if (!kind) return null;
  let identity: string | null = null;
  switch (kind) {
    case 'postgres': {
      const rawUrl = root._savedConfig?.database_url;
      if (!rawUrl) return null;
      try {
        const parsed = new URL(rawUrl);
        const host = parsed.hostname.toLowerCase();
        const hostParam = parsed.searchParams.get('host') ?? '';
        const hostAddr = parsed.searchParams.get('hostaddr') ?? '';
        if (!host && !hostParam && !hostAddr) return null;
        // Never hash passwords or arbitrary secret query parameters; include full routing identity
        // (host, Unix socket ?host=, ?hostaddr=, port, db, decoded username for pooler/role routing, and ?options=).
        identity = JSON.stringify({
          kind,
          host,
          hostParam,
          hostAddr,
          port: parsed.port || parsed.searchParams.get('port') || '5432',
          db: parsed.pathname,
          user: decodeURIComponent(parsed.username),
          options: parsed.searchParams.get('options') ?? '',
        });
      } catch { // silent-read-ok: malformed connection URL skips disk cache and falls through to live DB read
        return null;
      }
      break;
    }
    case 'pglite': {
      const dbPath = root._savedConfig?.database_path;
      if (!dbPath || dbPath === 'memory://') return null;
      identity = JSON.stringify({ kind, path: resolve(dbPath) });
      break;
    }
    case 'rust': {
      const dbPath = root.databasePath ?? root._savedConfig?.database_path;
      if (!dbPath) return null;
      identity = JSON.stringify({ kind, path: resolve(dbPath) });
      break;
    }
    default: {
      const unreachable: never = kind;
      return unreachable;
    }
  }
  return identity ? createHash('sha256').update(identity).digest('hex') : null;
}

function snapshotConfigFingerprint(limits: JournalLimits, config: CapacityConfig, brainId: string): string {
  return [
    brainId,
    limits.brainLifetimeIds, limits.brainTerminalBytes,
    limits.principalLifetimeIds, limits.principalTerminalBytes,
    config.warnDays, config.failDays, config.retentionDays, config.pauseShare,
  ].map(String).join('|');
}

function isValidAttention(row: unknown): row is CapacityAttention {
  if (!row || typeof row !== 'object') return false;
  const r = row as Record<string, unknown>;
  return typeof r.scope === 'string'
    && (r.resource === 'lifetime_ids' || r.resource === 'terminal_bytes')
    && typeof r.used === 'number' && Number.isFinite(r.used)
    && typeof r.limit === 'number' && Number.isFinite(r.limit)
    && typeof r.pct === 'number' && Number.isFinite(r.pct)
    && (r.days_to_exhaustion === null || (typeof r.days_to_exhaustion === 'number' && Number.isFinite(r.days_to_exhaustion)))
    && typeof r.config_key === 'string'
    && typeof r.recommended_limit === 'number' && Number.isFinite(r.recommended_limit)
    && typeof r.command === 'string';
}

function isValidDiskEntry(entry: unknown): entry is DiskSnapshotEntry {
  if (!entry || typeof entry !== 'object') return false;
  const e = entry as Record<string, unknown>;
  const snap = e.snapshot as Record<string, unknown> | undefined;
  if (e.v !== DISK_CACHE_VERSION || typeof e.at !== 'number' || !Number.isFinite(e.at) || typeof e.fingerprint !== 'string') return false;
  if (!snap || snap.status !== 'ok' || typeof snap.pause_pct !== 'number' || !Number.isFinite(snap.pause_pct)) return false;
  if (!Array.isArray(snap.rows) || !Array.isArray(snap.low) || !Array.isArray(snap.paused)) return false;
  if (!snap.rows.every(isValidAttention) || !snap.low.every(isValidAttention) || !snap.paused.every(isValidAttention)) return false;
  if (e.firstId !== null && typeof e.firstId !== 'string') return false;
  if (!Array.isArray(e.means)) return false;
  return e.means.every(m => {
    if (!m || typeof m !== 'object') return false;
    const r = m as Record<string, unknown>;
    return typeof r.scope === 'string'
      && (r.resource === 'lifetime_ids' || r.resource === 'terminal_bytes')
      && typeof r.perDay === 'number' && Number.isFinite(r.perDay)
      && typeof r.netPerDay === 'number' && Number.isFinite(r.netPerDay);
  });
}

async function readDiskCapacitySnapshot(diskKey: string, now: number): Promise<DiskSnapshotEntry | null> {
  const raw = await readNoticeCacheFileAsync(CAPACITY_SNAPSHOT_CACHE_DIR, `${diskKey}.json`);
  if (!isValidDiskEntry(raw)) return null;
  if (now < raw.at || now - raw.at >= CAPACITY_SNAPSHOT_TTL_MS) return null;
  return raw;
}

async function writeDiskCapacitySnapshot(diskKey: string, entry: DiskSnapshotEntry): Promise<void> {
  await writeNoticeCacheFileAsync(CAPACITY_SNAPSHOT_CACHE_DIR, `${diskKey}.json`, entry, { maxFiles: DISK_CACHE_MAX_ENTRIES });
}

async function readBrainIdentity(engine: object): Promise<string | null> {
  const fn = (engine as Partial<Pick<BrainEngine, 'readPersistenceBrainId'>>).readPersistenceBrainId;
  if (typeof fn !== 'function') return null;
  return fn.call(engine);
}

function buildSnapshot(forecast: CapacityForecast, share: number): CapacitySnapshot {
  const attention = (row: CapacityForecast['rows'][number]): CapacityAttention => ({ scope: row.scope, resource: row.resource, used: row.used, limit: row.limit,
    pct: row.pct, days_to_exhaustion: row.days_to_exhaustion, config_key: row.config_key, recommended_limit: row.recommended_limit,
    command: `gbrain config set ${row.config_key} ${row.recommended_limit}` });
  return { rows: forecast.rows.map(attention), low: forecast.rows.filter(row => row.status !== 'ok').map(attention),
    paused: forecast.rows.filter(row => row.used >= Math.floor(row.limit * share)).map(attention), pause_pct: Math.round(share * 100), status: 'ok' };
}

/** Clear both in-process and per-brain local disk snapshot entries (called after compaction frees receipt bytes). */
export function invalidateCapacitySnapshotCache(engine: object): void {
  snapshots.delete(engineCacheKey(engine));
  const diskKey = snapshotDiskCacheKey(engine);
  if (diskKey) void deleteNoticeCacheFileAsync(CAPACITY_SNAPSHOT_CACHE_DIR, `${diskKey}.json`);
}

/**
 * The snapshot for `engine`, shared by every caller within CAPACITY_SNAPSHOT_TTL_MS (in flight included), keyed on the real
 * engine behind any deadline wrapper and persisted per brain across one-shot CLI processes under
 * `GBRAIN_HOME/notices/capacity-snapshots/<hash>.json` (async bounded I/O, verified against live `brain_id`, limits and config,
 * zero database writes, #8810). Cold misses issue every DB read in one parallel wave. The fetch is bounded at
 * CAPACITY_FETCH_BOUND_MS; a fetch that timed out is dropped from the cache (the next caller fetches again), any other failed
 * read is cached as `unknown`.
 */
export function cachedCapacitySnapshot(engine: JournalEngine, now: number = Date.now()): Promise<CapacitySnapshot> {
  const cacheKey = engineCacheKey(engine);
  const hit = snapshots.get(cacheKey);
  if (hit && now >= hit.at && now - hit.at < CAPACITY_SNAPSHOT_TTL_MS) return hit.value;
  const bounded = deadlineBoundEngine(engine);
  const startedAt = Date.now();
  const fetch = withStatementDeadline({ startedAt, deadlineAt: startedAt + CAPACITY_FETCH_BOUND_MS, expired: false },
    async () => {
      const diskKey = snapshotDiskCacheKey(engine);
      const diskCandidate = diskKey ? await readDiskCapacitySnapshot(diskKey, now) : null;
      if (diskCandidate) {
        const [config, limits, brainId] = await Promise.all([
          readCapacityConfig(bounded),
          readJournalLimits(bounded),
          readBrainIdentity(bounded),
        ]);
        if (brainId !== null && diskCandidate.fingerprint === snapshotConfigFingerprint(limits, config, brainId)) {
          recordForecastRates(engine, diskCandidate.firstId, config.retentionDays, diskCandidate.means, diskCandidate.at);
          return { snapshot: diskCandidate.snapshot, at: diskCandidate.at };
        }
        let rates: { firstId: string | null; means: RecordedRate[] } | undefined;
        const forecast = await readCapacityForecast(bounded, {
          light: true,
          limits,
          config: Promise.resolve(config),
          onRates: info => { rates = info; },
        });
        const snapshot = buildSnapshot(forecast, config.pauseShare);
        if (diskKey && brainId !== null) {
          await writeDiskCapacitySnapshot(diskKey, {
            v: DISK_CACHE_VERSION,
            at: now,
            fingerprint: snapshotConfigFingerprint(limits, config, brainId),
            snapshot,
            firstId: rates?.firstId ?? null,
            means: rates?.means ?? [],
          });
        }
        return { snapshot, at: now };
      }
      // Cold miss: issue config, limits, optional brain_id, and the forecast inputs together in one parallel wave.
      const configPromise = readCapacityConfig(bounded);
      const limitsPromise = readJournalLimits(bounded);
      const brainIdPromise = diskKey ? readBrainIdentity(bounded) : Promise.resolve(null);
      let rates: { firstId: string | null; means: RecordedRate[] } | undefined;
      const forecastPromise = readCapacityForecast(bounded, {
        light: true,
        limits: limitsPromise,
        config: configPromise,
        onRates: info => { rates = info; },
      });
      const [config, limits, brainId, forecast] = await Promise.all([configPromise, limitsPromise, brainIdPromise, forecastPromise]);
      const snapshot = buildSnapshot(forecast, config.pauseShare);
      if (diskKey && brainId !== null) {
        await writeDiskCapacitySnapshot(diskKey, {
          v: DISK_CACHE_VERSION,
          at: now,
          fingerprint: snapshotConfigFingerprint(limits, config, brainId),
          snapshot,
          firstId: rates?.firstId ?? null,
          means: rates?.means ?? [],
        });
      }
      return { snapshot, at: now };
    });
  const entry: { at: number; value: Promise<CapacitySnapshot> } = { at: now, value: undefined! };
  const value: Promise<CapacitySnapshot> = fetch.then(({ snapshot, at }): CapacitySnapshot => {
    entry.at = at;
    return snapshot;
  }).catch((error: unknown): CapacitySnapshot => {
    if (deadlineFailure(error) && snapshots.get(cacheKey)?.value === value) snapshots.delete(cacheKey);
    return UNKNOWN;
  });
  entry.value = value;
  snapshots.set(cacheKey, entry);
  return value;
}

/** The shared snapshot, or `unknown` for this call alone when it is not ready by `deadlineAt` (the fetch keeps going for later callers). */
export async function capacitySnapshotWithin(engine: JournalEngine, deadlineAt: number, now: number = Date.now()): Promise<CapacitySnapshot> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<CapacitySnapshot>((resolve) => { timer = setTimeout(() => resolve(UNKNOWN), Math.max(0, deadlineAt - Date.now())); });
  try {
    return await Promise.race([cachedCapacitySnapshot(engine, now), late]);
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
 * into the pause, in either mode. `scopes` limits both to the scopes a
 * caller may see (a remote client: the brain and its own principal).
 * `deadlineAt` bounds the wait for the shared snapshot (`capacitySnapshotWithin`); `snapshot` reuses one the caller
 * already read. An unknown snapshot yields no notices and changes no throttle or pause-transition state.
 */
export async function capacityNotices(engine: JournalEngine, opts: { throttle: boolean; now?: number; scopes?: string[]; deadlineAt?: number; snapshot?: CapacitySnapshot } = { throttle: true }): Promise<Notice[]> {
  const now = opts.now ?? Date.now();
  const snapshot = opts.snapshot ?? (opts.deadlineAt !== undefined ? await capacitySnapshotWithin(engine, opts.deadlineAt, now) : await cachedCapacitySnapshot(engine, now));
  if (snapshot.status === 'unknown') return [];
  const visible = (row: CapacityAttention) => !opts.scopes || opts.scopes.includes(row.scope);
  const stateKey = engineKey(engine);
  let state = noticeState.get(stateKey);
  if (!state) noticeState.set(stateKey, state = { lowShownAt: new Map(), pausedShown: new Set() });
  const { lowShownAt, pausedShown } = state;
  const notices: Notice[] = [];
  const candidates = snapshot.low.filter(visible);
  const low = opts.throttle ? candidates.filter(row => now - (lowShownAt.get(key(row)) ?? -Infinity) >= CAPACITY_NOTICE_INTERVAL_MS) : candidates;
  if (low.length) {
    if (opts.throttle) for (const row of low) lowShownAt.set(key(row), now);
    notices.push(lowNotice(low));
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

/** #6696 (A4): a write receipt's capacity notices, throttled hourly per scope; a remote caller sees only the brain and its own principal. Never throws. */
export async function writeReceiptCapacityNotices(engine: JournalEngine, ctx: { remote?: boolean; auth?: { principal?: Principal } }): Promise<Notice[]> {
  const scopes = ctx.remote === false ? undefined : ['brain', ...(ctx.auth?.principal ? [principalKey(ctx.auth.principal)] : [])];
  return capacityNotices(engine, { throttle: true, scopes, deadlineAt: Date.now() + CAPACITY_READ_WAIT_MS }).catch(() => []);
}
