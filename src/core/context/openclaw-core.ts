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
import { pressureNotice, readPressureGate, shouldWarn, type PressureGate } from './pressure.ts';
import { loadContextModule } from './load-warning.ts';

export const CORE_MEMO_TTL_MS = 60_000;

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

/**
 * The core_delivery cache identity (v2: brain + session core sources + trust
 * policy generation/eligibility + world withdrawal digest); null when any piece
 * cannot be read. Read before the core content.
 */
export async function coreTrustIdentity(engine: BrainEngine, sourceId = 'default'): Promise<string | null> {
  try {
    const [genMod, brainMod, coreMod, digestMod] = await Promise.all([
      loadContextModule('src/core/eligibility/generation.ts', () => import('../eligibility/generation.ts')),
      loadContextModule('src/core/brain-ref.ts', () => import('../brain-ref.ts')),
      loadContextModule('src/core/core-memory.ts', () => import('../core-memory.ts')),
      loadContextModule('src/core/context/compiled-withdrawal-digest.ts', () => import('./compiled-withdrawal-digest.ts')),
    ]);
    const sources = coreMod.sessionCoreSources(sourceId);
    const [proactive, brainRef, wdDigest] = await Promise.all([
      genMod.proactiveCacheIdentity({ engine }, 'core_delivery'),
      brainMod.readBrainRef(engine),
      digestMod.readCoreWithdrawalDigest(engine, sources),
    ]);
    if (!proactive.identity) return null;
    return `${CORE_IDENTITY_V2_PREFIX}brain=${brainRef ?? 'none'}/sources=${sources.join(',')}/${proactive.identity}/wd=${wdDigest}`;
  } catch {
    return null;
  }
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

/** The direct-engine refresh: identity first, then assembly only when it changed. The serve's coreOnly arm follows the same order. */
export async function refreshCoreFromEngine(engine: BrainEngine, sourceId: string, memoIdentity: string | null): Promise<CoreRefresh> {
  const identity = await coreTrustIdentity(engine, sourceId);
  if (identity === null) return null;
  const pressure = await readPressureGate(engine, true).catch(() => null);
  const learned = await learnedLineFromEngine(engine, sourceId);
  if (isV2CoreIdentity(identity) && identity === memoIdentity) return { kind: 'unchanged', identity, pressure, learned };
  const { loadCoreBlock } = await loadContextModule('src/core/core-memory.ts', () => import('../core-memory.ts'));
  return { kind: 'fresh', value: { text: (await loadCoreBlock(engine, { sessionSourceId: sourceId, excludePrivate: true })).text, pressure, learned }, identity };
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
  /** True when the underlying fetch failed or timed out (callers must never cache a failed build). */
  failed: boolean;
}

export interface OpenClawCoreLane {
  /** Parts to append after the live context block: the core block and, when due, the pressure notice. */
  additions(input: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string> }): Promise<string[]>;
  /** Split static core block vs volatile one-shot notices for frozen-prefix tail-ephemeral mode. */
  parts(input: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string> }): Promise<OpenClawCoreParts>;
  /** A compaction starts a new segment: the session may be warned again. */
  compacted(sessionId: string | null): void;
}

export interface OpenClawCoreLaneOptions {
  workspaceDir?: string;
  timeoutMs: number;
  fetcher?: CoreFetcher;
  /** Scheduler seam: run `fn` once after `ms`. Default: a real timer that does not hold the process open. Tests fire the deadline by hand instead of racing a wall clock. */
  later?(ms: number, fn: () => void): void;
}

function realLater(ms: number, fn: () => void): void {
  const t = setTimeout(fn, ms);
  (t as { unref?: () => void }).unref?.();
}

export function createOpenClawCoreLane(opts: OpenClawCoreLaneOptions): OpenClawCoreLane {
  let memo: { at: number; identity: string; value: CoreFetch } | null = null;
  const warned = new Set<string>();
  /** The run whose learned line each session already got: one line per run per session, compactions included. */
  const learnedRun = new Map<string, string>();
  const atRiskShown = new Set<string>();
  const lastTokens = new Map<string, number>();

  async function fetchCore(sessionId: string | null, memoIdentity: string | null): Promise<CoreRefresh> {
    const wantAtRisk = !atRiskShown.has(sessionId ?? 'default');
    const work = opts.fetcher ? opts.fetcher(sessionId, memoIdentity).catch(() => null) : (async (): Promise<CoreRefresh> => {
      try {
        const { loadConfig } = await loadContextModule('src/core/config.ts', () => import('../config.ts'));
        const cfg = loadConfig();
        if (cfg?.engine === 'pglite' && cfg.database_path) {
          const ipc = await loadContextModule('src/core/context/resolve-ipc.ts', () => import('./resolve-ipc.ts'));
          const secret = ipc.readIpcSecret(cfg.database_path);
          if (!secret) return null;
          // bankOnly rides along for version skew: an older serve without the
          // coreOnly arm takes the no-op banking arm instead of assembling.
          const res = await ipc.requestContextPack(ipc.resolveSocketPath(cfg.database_path), {
            secret, coreOnly: true, bankOnly: true, ...(wantAtRisk ? { atRisk: true } : {}),
            ...(memoIdentity ? { coreIdentity: memoIdentity } : {}),
            ...(sessionId ? { sessionId } : {}),
            ...(process.env.GBRAIN_SOURCE ? { sourceId: process.env.GBRAIN_SOURCE } : {}),
          });
          if (res === ipc.IPC_UNAVAILABLE || !('ok' in res) || !res.ok || !res.block) return null;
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
        if (!pg) return null;
        const { resolveSourceId } = await loadContextModule('src/core/source-resolver.ts', () => import('../source-resolver.ts'));
        return await refreshCoreFromEngine(pg, await resolveSourceId(pg, null, opts.workspaceDir), memoIdentity);
      } catch {
        return null;
      }
    })();
    return Promise.race([work, new Promise<null>((resolve) => (opts.later ?? realLater)(opts.timeoutMs, () => resolve(null)))]);
  }

  async function getCore(sessionId: string | null): Promise<{ value: CoreFetch; identity: string | null; failed: boolean }> {
    const live = memo && Date.now() - memo.at < CORE_MEMO_TTL_MS ? memo : null;
    const refresh = await fetchCore(sessionId, live?.identity ?? null);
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
    memo = v2Identity ? { at: Date.now(), identity: v2Identity, value: refresh.value } : null;
    return { value: refresh.value, identity: v2Identity, failed: false };
  }

  async function buildParts({ sessionId, messages, tokenBudget, availableTools }: { sessionId: string | null; messages: ReadonlyArray<{ content?: unknown }>; tokenBudget?: number; availableTools?: Set<string> }): Promise<OpenClawCoreParts> {
    const estimatedTokens = estimateMessageTokens(messages);
    let core: CoreFetch = { text: '', pressure: null };
    let identity: string | null = null;
    let failed = false;
    try {
      const res = await getCore(sessionId);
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
    return { coreText, identity, dynamicNotices, failed };
  }

  return {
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
}

const lanes = new Map<string, OpenClawCoreLane>();

/** One lane per engine workspace, so the memo and warned set outlive a single assemble() call. */
export function openClawCoreLane(workspaceDir: string | undefined, timeoutMs: number): OpenClawCoreLane {
  const key = workspaceDir ?? '';
  let lane = lanes.get(key);
  if (!lane) { lane = createOpenClawCoreLane({ workspaceDir, timeoutMs }); lanes.set(key, lane); }
  return lane;
}
