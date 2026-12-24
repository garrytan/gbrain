/**
 * OpenClaw lane for always-loaded core memory and the context-pressure
 * notice (core-memory.ts, pressure.ts). One core assembly per TTL window,
 * shared across sessions of the process (core is per brain + source, not per
 * session); staleness of ordinary edits of at most CORE_MEMO_TTL_MS is
 * accepted. The pressure notice fires once per session until its next
 * compaction (at the warn ratio, or earlier when the context grows fast),
 * only when a remember tool is available. Nightly learning's count line (learning/push.ts) rides the same fetch and is
 * added once per session for each run that recorded unseen items. The at_risk block (household/at-risk.ts: what
 * needs the owner this week) rides the serve's fetch, only on the owner's lane, and is added once per session; the
 * direct-Postgres path cannot tell whose lane it is, so it never carries the block.
 *
 * #5575 ENG-11: the memo's identity is the brain's trust policy generation
 * plus the core_delivery eligibility (eligibility/generation.ts). Every
 * delivery inside the window revalidates it first (the serve answers
 * `coreTrust.unchanged` without assembling; the direct Postgres path reads
 * it itself), so a tier change, quarantine transition, floor or `trust.%`
 * config change or purge is never answered from the memo. A failed or timed
 * out refresh or revalidation delivers no core block and drops the memo; it
 * never serves the previous value. A serve that cannot report an identity
 * (older serve, unreadable generation) is delivered fresh and not memoized.
 */
import type { BrainEngine } from '../engine.ts';
import type { ReadEligibility } from '../eligibility/policy.ts';
import { pressureNotice, readPressureGate, shouldWarn, type PressureGate } from './pressure.ts';
import { loadContextModule } from './load-warning.ts';

export const CORE_MEMO_TTL_MS = 60_000;
/**
 * Dedicated per-turn ceiling for OpenClaw core memory fetches (#12048).
 * Decoupled from CHECKPOINT_POLL_TIMEOUT_MS (600ms) so remote Postgres/Supabase
 * transaction poolers do not silently drop core memory on cold or warm turns.
 */
export const CORE_FETCH_TIMEOUT_MS = 2500;
/** Cooldown between core-lane timeout warnings so a degraded DB never floods host logs. */
export const CORE_TIMEOUT_WARN_INTERVAL_MS = 60_000;

export interface OpenClawCoreLogger {
  warn(message: string): void;
}

/** Nightly learning's count line (learning/push.ts), with the run that recorded the newest unseen item. */
export interface LearnedLine { text: string; run_id: string }
interface CoreFetch { text: string; pressure: PressureGate | null; learned?: LearnedLine | null; atRisk?: string | null }

/**
 * One refresh: a fresh core with its trust identity (null: do not memoize),
 * `unchanged` when the memo's identity still holds (pressure re-read), or
 * null when the fetch failed (deliver nothing).
 */
export type CoreRefresh =
  | { kind: 'fresh'; value: CoreFetch; identity: string | null }
  | { kind: 'unchanged'; identity: string; pressure: PressureGate | null; learned?: LearnedLine | null; atRisk?: string | null }
  | null;

/** A core fetch given the memo's identity (when one is still inside the TTL window). */
export type CoreFetcher = (sessionId: string | null, memoIdentity: string | null) => Promise<CoreRefresh>;

export const CORE_IDENTITY_V2_PREFIX = 'v2/';

/** True only for a v2 withdrawal-aware core identity safe for memo reuse. */
export function isV2CoreIdentity(identity: string | null | undefined): identity is string {
  return typeof identity === 'string' && identity.startsWith(CORE_IDENTITY_V2_PREFIX);
}

async function coreTrustIdentityWithPolicy(
  engine: BrainEngine,
  sourceId = 'default',
): Promise<{ identity: string; policy: ReadEligibility } | null> {
  try {
    const [genMod, brainMod, coreMod, digestMod] = await Promise.all([
      loadContextModule('src/core/eligibility/generation.ts', () => import('../eligibility/generation.ts')),
      loadContextModule('src/core/brain-ref.ts', () => import('../brain-ref.ts')),
      loadContextModule('src/core/core-memory.ts', () => import('../core-memory.ts')),
      loadContextModule('src/core/context/compiled-withdrawal-digest.ts', () => import('./compiled-withdrawal-digest.ts')),
    ]);
    const sources = coreMod.sessionCoreSources(sourceId);
    const [proactive, brainRef, wdDigest, members] = await Promise.all([
      genMod.proactiveCacheIdentity({ engine }, 'core_delivery'),
      brainMod.readBrainRef(engine),
      digestMod.readCoreWithdrawalDigest(engine, sources),
      coreMod.coreMembersDigest(engine, sources),
    ]);
    if (!proactive.identity) return null;
    return {
      identity: `${CORE_IDENTITY_V2_PREFIX}brain=${brainRef ?? 'none'}/sources=${sources.join(',')}/${proactive.identity}/wd=${wdDigest}/pages=${members}`,
      policy: proactive.policy,
    };
  } catch { // silent-read-ok: fail-closed trust identity returns null so core block is neither delivered nor cached
    return null;
  }
}

/** A core identity without its set of always-loaded pages, to tell a changed trust policy or withdrawal from a page that was only added. */
export const coreTrustOf = (identity: string | null | undefined): string | null => identity?.replace(/\/pages=[^/]*$/, '') ?? null;

/**
 * The core_delivery cache identity (v2: brain + session core sources + trust
 * policy generation/eligibility + world withdrawal digest + the pages that aren't owner-only); null when any piece
 * cannot be read. Read before the core content.
 */
export async function coreTrustIdentity(engine: BrainEngine, sourceId = 'default'): Promise<string | null> {
  return (await coreTrustIdentityWithPolicy(engine, sourceId))?.identity ?? null;
}

/** The learned count line for a source, or null (none, turned off, or unreadable). Read on every refresh, never memoized. */
export async function learnedLineFromEngine(engine: BrainEngine, sourceId: string): Promise<LearnedLine | null> {
  try {
    const { learnedPushLine } = await loadContextModule('src/core/learning/push.ts', () => import('../learning/push.ts'));
    const line = await learnedPushLine(engine, sourceId);
    return line ? { text: line.text, run_id: line.run_id } : null;
  } catch { // silent-read-ok: the count line is optional; a failed read must never drop core memory, and the next refresh reads it again
    return null;
  }
}

/** The owner's at_risk block for a source, or null (off, nothing due, or unreadable). Read on every refresh, never memoized. */
export async function atRiskLineFromEngine(engine: BrainEngine, sourceId: string): Promise<string | null> {
  try {
    const { atRiskOwnerSection } = await loadContextModule('src/core/household/at-risk.ts', () => import('../household/at-risk.ts'));
    return (await atRiskOwnerSection(engine, sourceId))?.text ?? null;
  } catch { // silent-read-ok: the at_risk block is optional; a failed read must never drop core memory, and the next session reads it again
    return null;
  }
}

/**
 * The direct-engine refresh: trust identity completes before core page assembly
 * (#5575 ENG-11) while independent metadata reads (pressure gate, learned line,
 * and on a cold miss core settings) execute concurrently to cut remote pooler
 * round-trips (#12048). The serve's coreOnly arm follows the same trust order.
 */
export async function refreshCoreFromEngine(
  engine: BrainEngine,
  sourceId: string,
  memoIdentity: string | null,
  opts?: { deadlineHit?: () => boolean },
): Promise<CoreRefresh> {
  const coldMiss = !isV2CoreIdentity(memoIdentity);
  const coreModPromise = coldMiss
    ? loadContextModule('src/core/core-memory.ts', () => import('../core-memory.ts'))
    : null;
  const [trust, pressure, learned, prefetchedSettings] = await Promise.all([
    coreTrustIdentityWithPolicy(engine, sourceId),
    // silent-read-ok: pressure notice is optional; failed read never drops core memory
    readPressureGate(engine, true).catch(() => null),
    learnedLineFromEngine(engine, sourceId),
    coreModPromise
      // silent-read-ok: fallback lets loadCoreBlock read core settings directly
      ? coreModPromise.then((m) => m.readCoreSettings(engine)).catch(() => undefined)
      : Promise.resolve(undefined),
  ]);
  if (trust === null || opts?.deadlineHit?.()) return null;
  const { identity, policy } = trust;
  if (isV2CoreIdentity(identity) && identity === memoIdentity) {
    return { kind: 'unchanged', identity, pressure, learned };
  }
  const { loadCoreBlock } = await (coreModPromise ?? loadContextModule('src/core/core-memory.ts', () => import('../core-memory.ts')));
  if (opts?.deadlineHit?.()) return null;
  const block = await loadCoreBlock(engine, {
    sessionSourceId: sourceId,
    excludePrivate: true,
    eligibility: policy,
    ...(prefetchedSettings ? { settings: prefetchedSettings } : {}),
  });
  return { kind: 'fresh', value: { text: block.text, pressure, learned }, identity };
}

export function normalizeAvailableTools(raw: unknown): Set<string> | undefined {
  if (raw == null || typeof raw === 'string') return undefined;
  try {
    if (typeof (raw as Iterable<unknown>)[Symbol.iterator] !== 'function') return undefined;
    const out = new Set<string>();
    for (const item of raw as Iterable<unknown>) {
      if (typeof item === 'string') out.add(item);
    }
    return out;
  } catch { // silent-read-ok: malformed availableTools iterator must not abort assemble()
    return undefined;
  }
}

/** The engine's token estimate for a message list (chars / 4 per message; content-less messages count 0, #2880). */
export function estimateMessageTokens(msgs: ReadonlyArray<{ content?: unknown }>): number {
  return msgs.reduce((sum, m) => {
    if (!m || typeof m !== 'object') return sum;
    let text: string | undefined;
    if (typeof m.content === 'string') {
      text = m.content;
    } else if (m.content !== undefined) {
      try {
        text = JSON.stringify(m.content);
      } catch { // silent-read-ok: circular or non-serializable message content counts as 0 tokens
        text = '';
      }
    }
    return sum + (typeof text === 'string' ? Math.ceil(text.length / 4) : 0);
  }, 0);
}

export interface OpenClawCoreParts {
  /** Stable always-loaded core memory block (empty when absent, disabled, or failed). */
  coreText: string;
  /** Verified v2 trust+withdrawal identity when core resolved with one, else null. */
  identity: string | null;
  /** Volatile per-turn one-shot notices (learned, atRisk, pressureNotice). */
  dynamicNotices: string[];
  /** The at_risk block as it reads now, when this fetch asked for it. */
  atRisk?: string | null;
  /** True when the underlying fetch failed or timed out (callers must never cache a failed build). */
  failed: boolean;
}

export interface OpenClawCoreLane {
  /** Parts to append after the live context block: the core block and, when due, the pressure notice. */
  additions(input: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string> }): Promise<string[]>;
  /** Split static core block vs volatile one-shot notices for frozen-prefix tail-ephemeral mode. */
  parts(input: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string>; recheckAtRisk?: boolean }): Promise<OpenClawCoreParts>;
  /** A compaction starts a new segment: the session may be warned again. */
  compacted(sessionId: string | null): void;
}

export interface OpenClawCoreLaneOptions {
  workspaceDir?: string;
  timeoutMs: number;
  fetcher?: CoreFetcher;
  /** Optional host logger (e.g. OpenClaw plugin `api.logger`) for rate-limited timeout warnings. */
  logger?: OpenClawCoreLogger;
  /** Minimum interval between timeout warnings (default CORE_TIMEOUT_WARN_INTERVAL_MS). */
  timeoutWarnIntervalMs?: number;
  /** Clock seam for tests. Default: `Date.now`. */
  now?(): number;
  /** Scheduler seam: run `fn` once after `ms`, optionally returning a cancel callback. Default: a real timer that does not hold the process open. Tests fire the deadline by hand instead of racing a wall clock. */
  later?(ms: number, fn: () => void): (() => void) | void;
}

const CORE_FETCH_TIMEOUT = Symbol('core_fetch_timeout');

function realLater(ms: number, fn: () => void): () => void {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
  return () => clearTimeout(t);
}

interface InternalOpenClawCoreLane {
  lane: OpenClawCoreLane;
  setLogger(logger: OpenClawCoreLogger | undefined): void;
}

function buildOpenClawCoreLane(opts: OpenClawCoreLaneOptions): InternalOpenClawCoreLane {
  let memo: { at: number; identity: string; value: CoreFetch } | null = null;
  let activeLogger: OpenClawCoreLogger | undefined = opts.logger;
  const nowFn = opts.now ?? Date.now;
  const warnIntervalMs = opts.timeoutWarnIntervalMs ?? CORE_TIMEOUT_WARN_INTERVAL_MS;
  let lastTimeoutWarnAt: number | null = null;
  let suppressedTimeouts = 0;
  const warned = new Set<string>();
  /** The run whose learned line each session already got: one line per run per session, compactions included. */
  const learnedRun = new Map<string, string>();
  const atRiskShown = new Set<string>();
  const lastTokens = new Map<string, number>();

  function warnTimeout(): void {
    if (!activeLogger) return;
    const now = nowFn();
    if (lastTimeoutWarnAt !== null && now - lastTimeoutWarnAt < warnIntervalMs) {
      suppressedTimeouts += 1;
      return;
    }
    const suppressed = suppressedTimeouts;
    suppressedTimeouts = 0;
    lastTimeoutWarnAt = now;
    const suffix = suppressed > 0 ? ` (${suppressed} earlier timeout${suppressed === 1 ? '' : 's'} suppressed)` : '';
    try {
      activeLogger.warn(
        `[gbrain] OpenClaw core memory fetch timed out after ${opts.timeoutMs}ms; skipping core block for this turn${suffix}. Check database or pooler latency.`,
      );
    } catch {
      // silent-read-ok: a host logger failure must never break fail-open context assembly
    }
  }

  async function fetchCore(sessionId: string | null, memoIdentity: string | null, recheckAtRisk: boolean): Promise<CoreRefresh> {
    const wantAtRisk = recheckAtRisk || !atRiskShown.has(sessionId ?? 'default');
    let timedOut = false;
    const deadlineHit = () => timedOut;
    const work = opts.fetcher ? opts.fetcher(sessionId, memoIdentity).catch(() => null) : (async (): Promise<CoreRefresh> => {
      try {
        const { loadConfig } = await loadContextModule('src/core/config.ts', () => import('../config.ts'));
        const cfg = loadConfig();
        if (cfg?.engine === 'pglite' && cfg.database_path) {
          const ipc = await loadContextModule('src/core/context/resolve-ipc.ts', () => import('./resolve-ipc.ts'));
          const secret = ipc.readIpcSecretForConfig(cfg);
          const sock = ipc.resolveSocketPathForConfig(cfg);
          if (!secret || !sock || timedOut) return null;
          // bankOnly rides along for version skew: an older serve without the
          // coreOnly arm takes the no-op banking arm instead of assembling.
          // Give the IPC socket slightly more than opts.timeoutMs so the lane's
          // own deadline wins and emits the rate-limited timeout warning while
          // still cleaning up stalled sockets shortly after.
          const res = await ipc.requestContextPack(
            sock,
            {
              secret, coreOnly: true, bankOnly: true, ...(wantAtRisk ? { atRisk: true } : {}),
              ...(memoIdentity ? { coreIdentity: memoIdentity } : {}),
              ...(sessionId ? { sessionId } : {}),
              ...(process.env.GBRAIN_SOURCE ? { sourceId: process.env.GBRAIN_SOURCE } : {}),
            },
            { timeoutMs: opts.timeoutMs + 50 },
          );
          if (res === ipc.IPC_UNAVAILABLE || !('ok' in res) || !res.ok || !res.block) {
            if (!timedOut && res !== ipc.IPC_UNAVAILABLE && 'ok' in res && res.ok && !res.block && res.degradedReason === 'server_budget') {
              warnTimeout();
            }
            return null;
          }
          const trust = res.block.coreTrust;
          const pressure = res.block.pressure ?? null;
          const learned = res.block.learned ?? null;
          const atRisk = res.block.atRisk ?? null;
          if (trust?.unchanged) {
            return memoIdentity && isV2CoreIdentity(trust.identity) && trust.identity === memoIdentity
              ? { kind: 'unchanged', identity: trust.identity, pressure, learned, atRisk }
              : null;
          }
          const identity = isV2CoreIdentity(trust?.identity) ? trust.identity : null;
          return { kind: 'fresh', value: { text: res.block.core?.text ?? '', pressure, learned, atRisk }, identity };
        }
        const { getDirectPostgresEngine, isPostgres } = await loadContextModule('src/core/context/reflex.ts', () => import('./reflex.ts'));
        if (!isPostgres(cfg)) return { kind: 'fresh', value: { text: '', pressure: null }, identity: null };
        const pg = await getDirectPostgresEngine(cfg);
        if (!pg || timedOut) return null;
        const { resolveSourceId } = await loadContextModule('src/core/source-resolver.ts', () => import('../source-resolver.ts'));
        const sourceId = await resolveSourceId(pg, null, opts.workspaceDir);
        if (timedOut) return null;
        return await refreshCoreFromEngine(pg, sourceId, memoIdentity, { deadlineHit });
      } catch { // silent-read-ok: fail-open core lane drops core block on error so assemble() never throws
        return null;
      }
    })();
    const timerRef: { cancel?: () => void } = {};
    const deadline = new Promise<typeof CORE_FETCH_TIMEOUT>((resolve) => {
      const stop = (opts.later ?? realLater)(opts.timeoutMs, () => {
        timedOut = true;
        resolve(CORE_FETCH_TIMEOUT);
      });
      if (typeof stop === 'function') timerRef.cancel = stop;
    });
    let res: CoreRefresh | typeof CORE_FETCH_TIMEOUT;
    try {
      res = await Promise.race([work, deadline]);
    } finally {
      timerRef.cancel?.();
    }
    if (res === CORE_FETCH_TIMEOUT) {
      warnTimeout();
      return null;
    }
    return res;
  }

  async function getCore(sessionId: string | null, recheckAtRisk = false): Promise<{ value: CoreFetch; identity: string | null; failed: boolean }> {
    const live = memo && nowFn() - memo.at < CORE_MEMO_TTL_MS ? memo : null;
    const refresh = await fetchCore(sessionId, live?.identity ?? null, recheckAtRisk);
    if (
      refresh === null ||
      (refresh.kind === 'unchanged' && (!isV2CoreIdentity(refresh.identity) || refresh.identity !== live?.identity))
    ) {
      memo = null;
      return { value: { text: '', pressure: null }, identity: null, failed: true };
    }
    if (refresh.kind === 'unchanged') {
      return {
        value: { text: live!.value.text, pressure: refresh.pressure, learned: refresh.learned ?? null, atRisk: refresh.atRisk ?? null },
        identity: refresh.identity,
        failed: false,
      };
    }
    const v2Identity = isV2CoreIdentity(refresh.identity) ? refresh.identity : null;
    memo = v2Identity ? { at: nowFn(), identity: v2Identity, value: refresh.value } : null;
    return { value: refresh.value, identity: v2Identity, failed: false };
  }

  async function buildParts({ sessionId, messages, tokenBudget, availableTools, recheckAtRisk }: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string>; recheckAtRisk?: boolean }): Promise<OpenClawCoreParts> {
    const estimatedTokens = estimateMessageTokens(messages);
    let core: CoreFetch = { text: '', pressure: null };
    let identity: string | null = null;
    let failed = false;
    try {
      const res = await getCore(sessionId, recheckAtRisk);
      core = res.value;
      identity = res.identity;
      failed = res.failed;
    } catch {
      // fail-open: core delivery failure never breaks context assembly
      failed = true;
    }
    const coreText = core.text && process.env.GBRAIN_CORE !== '0' ? core.text : '';
    const dynamicNotices: string[] = [];
    const gate = core.pressure;
    const window = gate?.context_window ?? tokenBudget ?? 0;
    const key = sessionId ?? 'default';
    if (core.learned && learnedRun.get(key) !== core.learned.run_id) {
      learnedRun.set(key, core.learned.run_id);
      dynamicNotices.push(core.learned.text);
    }
    if (core.atRisk && !atRiskShown.has(key)) {
      atRiskShown.add(key);
      dynamicNotices.push(core.atRisk);
    }
    const safeTools = normalizeAvailableTools(availableTools);
    const rememberTool = safeTools ? [...safeTools].some((t) => /(^|[_.:-])remember$/.test(t)) : false;
    const growth = Math.max(0, estimatedTokens - (lastTokens.get(key) ?? estimatedTokens));
    lastTokens.set(key, estimatedTokens);
    if (gate?.enabled && rememberTool && window > 0 && !warned.has(key) && process.env.GBRAIN_PRESSURE !== '0'
      && shouldWarn({ used: estimatedTokens, window, warnRatio: gate.warn_ratio, growth })) {
      warned.add(key);
      dynamicNotices.push(pressureNotice(Math.min(99, Math.round((estimatedTokens / window) * 100))));
    }
    return { coreText, identity, dynamicNotices, atRisk: core.atRisk ?? null, failed };
  }

  const lane: OpenClawCoreLane = {
    parts: buildParts,
    async additions(input) {
      const p = await buildParts(input);
      return p.coreText ? [p.coreText, ...p.dynamicNotices] : p.dynamicNotices;
    },
    compacted(sessionId) {
      warned.delete(sessionId ?? 'default');
      lastTokens.delete(sessionId ?? 'default');
    },
  };

  return {
    lane,
    setLogger(logger) {
      if (logger) activeLogger = logger;
    },
  };
}

export function createOpenClawCoreLane(opts: OpenClawCoreLaneOptions): OpenClawCoreLane {
  return buildOpenClawCoreLane(opts).lane;
}

const lanes = new Map<string, InternalOpenClawCoreLane>();

/** One lane per engine workspace, so the memo and warned set outlive a single assemble() call. */
export function openClawCoreLane(
  workspaceDir: string | undefined,
  timeoutMs: number = CORE_FETCH_TIMEOUT_MS,
  logger?: OpenClawCoreLogger,
): OpenClawCoreLane {
  const key = workspaceDir ?? '';
  let entry = lanes.get(key);
  if (!entry) {
    entry = buildOpenClawCoreLane({ workspaceDir, timeoutMs, logger });
    lanes.set(key, entry);
  } else if (logger) {
    entry.setLogger(logger);
  }
  return entry.lane;
}
