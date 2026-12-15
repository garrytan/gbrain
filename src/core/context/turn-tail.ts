/**
 * Prompt-cache mode resolution, same-turn TurnMemory memoization, and
 * TurnTailCoordinator bridging ContextEngine.assemble() -> before_prompt_build
 * -> before_model_request with automatic Layout B / legacy fallback.
 */

import { createHash } from 'node:crypto';
import { loadConfigFileOnly, type GBrainConfig } from '../config.ts';
import { currentWithdrawalVersion } from './withdrawal-version.ts';
import { formatEphemeralTurnTail } from './model-request-tail.ts';

export type PromptCacheMode = 'legacy' | 'tail_ephemeral';
export type EphemeralDeliveryMode = 'model_request' | 'prompt_build' | 'legacy';

export const PROMPT_CACHE_MODE_CONFIG_KEY = 'context.prompt_cache_mode';
export const PROMPT_CACHE_MODE_ENV = 'GBRAIN_PROMPT_CACHE_MODE';

export function parsePromptCacheMode(raw: unknown): PromptCacheMode | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'legacy' || normalized === 'tail_ephemeral') return normalized;
  return null;
}

/**
 * Resolve prompt cache mode together with whether the mode was explicitly configured
 * (env, pluginConfig, or file-plane config) vs inherited from the default.
 */
export function resolvePromptCacheModeWithSource(opts?: {
  pluginMode?: unknown;
  config?: GBrainConfig | null;
  env?: NodeJS.ProcessEnv;
}): { mode: PromptCacheMode; explicit: boolean } {
  const env = opts?.env ?? process.env;
  const envMode = parsePromptCacheMode(env[PROMPT_CACHE_MODE_ENV]);
  if (envMode) return { mode: envMode, explicit: true };
  const pluginMode = parsePromptCacheMode(opts?.pluginMode);
  if (pluginMode) return { mode: pluginMode, explicit: true };
  const cfg = opts?.config !== undefined ? opts.config : loadConfigFileOnly();
  const cfgMode = parsePromptCacheMode(cfg?.context?.prompt_cache_mode);
  if (cfgMode) return { mode: cfgMode, explicit: true };
  return { mode: 'tail_ephemeral', explicit: false };
}

/**
 * Resolve prompt cache mode. Precedence: GBRAIN_PROMPT_CACHE_MODE env >
 * pluginConfig.promptCacheMode > file-plane context.prompt_cache_mode > tail_ephemeral.
 */
export function resolvePromptCacheMode(opts?: {
  pluginMode?: unknown;
  config?: GBrainConfig | null;
  env?: NodeJS.ProcessEnv;
}): PromptCacheMode {
  return resolvePromptCacheModeWithSource(opts).mode;
}

/** Validate and persist context.prompt_cache_mode on the file plane. */
export function setFilePromptCacheMode(
  cfg: GBrainConfig,
  value: string,
  saveConfig: (c: GBrainConfig) => void,
): { ok: true; message: string } | { ok: false; error: string } {
  if (value !== 'legacy' && value !== 'tail_ephemeral') {
    return {
      ok: false,
      error: `[config] ${PROMPT_CACHE_MODE_CONFIG_KEY} must be tail_ephemeral (default: byte-frozen systemPromptAddition + ephemeral per-turn dynamic tail with automatic legacy fallback) or legacy (opt-out: all context in systemPromptAddition)`,
    };
  }
  cfg.context = { ...(cfg.context ?? {}), prompt_cache_mode: value };
  saveConfig(cfg);
  return { ok: true, message: `Set ${PROMPT_CACHE_MODE_CONFIG_KEY} = ${value} (file plane: ~/.gbrain/config.json)` };
}

export interface TurnMemoryPartition {
  brainId: string;
  sourceIncarnation: string;
  readerScope: string;
  surface: string;
  sessionId: string;
  withdrawalVersion: number;
}

export interface TurnMemoryBuildResult<T> {
  value: T;
  cacheable: boolean;
  resolvedPartition?: TurnMemoryPartition;
}

const DEFAULT_TURN_MEMORY_CAP = 64;

/**
 * Same-turn single-flight memoizer partitioned by
 * (brainId, sourceIncarnation, readerScope, surface, sessionId, withdrawalVersion, turnId).
 *
 * Invariants:
 * - Requires an explicit non-empty host turnId (never guesses across anonymous turns).
 * - Never memoizes when bypassCache is true (e.g. host-injected resolveEntities).
 * - Never caches partial, failed, degraded, or deadline-exceeded builds.
 * - Never commits a result if the in-process withdrawalVersion advanced mid-flight.
 */
export class TurnMemory<T> {
  private readonly cache = new Map<string, T>();
  private readonly inflight = new Map<string, Promise<T>>();
  private readonly maxEntries: number;

  constructor(maxEntries: number = DEFAULT_TURN_MEMORY_CAP) {
    this.maxEntries = Math.max(1, maxEntries);
  }

  static keyOf(partition: TurnMemoryPartition, turnId: string): string {
    return JSON.stringify([
      partition.brainId,
      partition.sourceIncarnation,
      partition.readerScope,
      partition.surface,
      partition.sessionId,
      partition.withdrawalVersion,
      turnId,
    ]);
  }

  get size(): number {
    return this.cache.size;
  }

  clear(): void {
    this.cache.clear();
    this.inflight.clear();
  }

  async getOrBuild(params: {
    turnId?: string | null;
    partition: TurnMemoryPartition;
    bypassCache?: boolean;
    build: () => Promise<TurnMemoryBuildResult<T>>;
  }): Promise<T> {
    const trimmedTurnId = typeof params.turnId === 'string' ? params.turnId.trim() : '';
    if (params.bypassCache || !trimmedTurnId) {
      const built = await params.build();
      return built.value;
    }
    const key = TurnMemory.keyOf(params.partition, trimmedTurnId);
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, cached);
      return cached;
    }
    const pending = this.inflight.get(key);
    if (pending) return pending;
    const work = (async (): Promise<T> => {
      try {
        const built = await params.build();
        if (built.cacheable && currentWithdrawalVersion() === params.partition.withdrawalVersion) {
          const commitKey = built.resolvedPartition
            ? TurnMemory.keyOf(built.resolvedPartition, trimmedTurnId)
            : key;
          this.remember(commitKey, built.value);
        }
        return built.value;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, work);
    return work;
  }

  private remember(key: string, value: T): void {
    if (!this.cache.has(key) && this.cache.size >= this.maxEntries) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
    this.cache.delete(key);
    this.cache.set(key, value);
  }
}

/** Compute a stable non-secret local brain/source partition identity for TurnMemory. */
export function deriveTurnMemoryBrainPartition(params: {
  workspaceDir: string;
  coreIdentity?: string | null;
  config?: GBrainConfig | null;
}): { brainId: string; sourceIncarnation: string } {
  const cfg = params.config;
  const engineTag = typeof cfg?.engine === 'string' && cfg.engine ? cfg.engine : 'auto';
  const target = cfg?.database_path
    ? `${engineTag}:path:${cfg.database_path}`
    : cfg?.database_url
      ? `${engineTag}:url:${createHash('sha256').update(cfg.database_url).digest('hex').slice(0, 16)}`
      : 'unconfigured';
  const brainHash = createHash('sha256').update(target).digest('hex').slice(0, 16);
  const wsHash = createHash('sha256').update(params.workspaceDir).digest('hex').slice(0, 16);
  const id = params.coreIdentity;
  if (typeof id === 'string' && id.startsWith('v2/')) {
    const brainMatch = id.match(/(?:^|\/)brain=([^/]+)/);
    const brainId = `${brainMatch?.[1] ?? 'unknown'}:${brainHash}`;
    return { brainId, sourceIncarnation: id };
  }
  return { brainId: brainHash, sourceIncarnation: `ws:${wsHash}` };
}

export interface SessionRef {
  sessionId?: string | null;
  sessionKey?: string | null;
}

interface PromptSignature {
  hash: string;
  length: number;
  head: string;
  tail: string;
}

const MAX_PROMPT_WRAP_CANDIDATES = 4;

export interface TurnAssembleBoundary {
  turnId?: string | null;
  hasPrompt?: boolean;
  messageCount?: number;
  historyDigest?: string | null;
  rawMessageCount?: number;
  rawHistoryDigest?: string | null;
  prompt?: string | null;
}

export interface StagedTurnTail {
  primaryKey: string;
  aliasKey: string | null;
  sessionId: string | null;
  sessionKey: string | null;
  assembleTurnId: string | null;
  boundTurnId: string | null;
  boundRunId: string | null;
  preTurnMessageCount: number;
  preTurnHistoryDigest: string | null;
  rawMessageCount: number;
  rawHistoryDigest: string | null;
  promptSig: PromptSignature | null;
  partitionKey: string | null;
  frozenPrefix: string;
  dynamicTail: string;
  estimatedTailTokens: number;
  pendingOneShotNotices: string[];
  withdrawalVersion: number;
  deliveredByPromptBuild: boolean;
  deliveredByModelRequest: boolean;
  handledByFallback: boolean;
  provisionalRunRebind: boolean;
  assembleCount: number;
  expectedMode: EphemeralDeliveryMode;
  createdAtMs: number;
}

function normalizePromptForSignature(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const normalized = raw.replace(/\r\n/g, '\n').trim();
  return normalized.length > 0 ? normalized : null;
}

function buildPromptSignature(raw: string | null | undefined): PromptSignature | null {
  const normalized = normalizePromptForSignature(raw);
  if (!normalized) return null;
  return {
    hash: createHash('sha256').update(normalized).digest('hex'),
    length: normalized.length,
    head: normalized.slice(0, 512),
    tail: normalized.slice(-64),
  };
}

function promptsMatchSameTurn(prev: PromptSignature | null, nextRaw: string | null | undefined): boolean {
  if (!prev) return false;
  const next = normalizePromptForSignature(nextRaw);
  if (!next) return false;
  if (next.length === prev.length) {
    return createHash('sha256').update(next).digest('hex') === prev.hash;
  }
  if (next.length < prev.length) return false;
  let from: number = 0;
  let hashChecks = 0;
  const maxStart = next.length - prev.length;
  while (from <= maxStart) {
    const idx: number = next.indexOf(prev.head, from);
    if (idx < 0 || idx > maxStart) return false;
    const beforeOk = idx === 0 || next[idx - 1] === '\n';
    const afterIdx = idx + prev.length;
    const afterOk = afterIdx === next.length || next[afterIdx] === '\n';
    if (beforeOk && afterOk && next.startsWith(prev.tail, afterIdx - prev.tail.length)) {
      if (hashChecks >= MAX_PROMPT_WRAP_CANDIDATES) return false;
      hashChecks += 1;
      const candidate = next.slice(idx, afterIdx);
      if (createHash('sha256').update(candidate).digest('hex') === prev.hash) {
        return true;
      }
    }
    from = idx + 1;
  }
  return false;
}

/**
 * Compact pre-turn history tail boundary digest. Hashes only the message count
 * and trailing message so earlier folded tool outputs do not invalidate
 * same-turn identity while appends, truncations, and sliding-window shifts do.
 */
export function computePreTurnHistoryDigest(messages: readonly unknown[]): string {
  const len = messages.length;
  if (len === 0) return '0';
  const last = messages[len - 1];
  let role = '';
  let body = '';
  if (last && typeof last === 'object' && !Array.isArray(last)) {
    const rec = last as Record<string, unknown>;
    role = typeof rec.role === 'string' ? rec.role : '';
    if (typeof rec.content === 'string') {
      body = rec.content;
    } else if (rec.content !== undefined) {
      try {
        body = JSON.stringify(rec.content) ?? '';
      } catch { // silent-read-ok: circular or non-serializable content falls back to safe string coercion
        try {
          body = String(rec.content);
        } catch { // silent-read-ok: null-prototype or non-coercible content falls back to empty digest body
          body = '';
        }
      }
    }
  }
  const digest = createHash('sha256').update(`${role}\0${body}`).digest('hex').slice(0, 16);
  return `${len}:${digest}`;
}

function sessionLookupKeys(ref: SessionRef): { primary: string; alias: string | null } | null {
  const sk = typeof ref.sessionKey === 'string' ? ref.sessionKey.trim() : '';
  const sid = typeof ref.sessionId === 'string' ? ref.sessionId.trim() : '';
  if (sk && sid && sk !== sid) return { primary: `skey:${sk}`, alias: `sid:${sid}` };
  if (sk) return { primary: `skey:${sk}`, alias: null };
  if (sid) return { primary: `sid:${sid}`, alias: null };
  return null;
}

/** Extract an explicit host turn identifier from assemble/hook params when present. */
function tagTurnNamespace(ns: 'turn' | 'run' | 'msg' | 'adv', raw: string): string {
  const trimmed = raw.trim();
  if (/^(turn|run|msg|adv):/.test(trimmed)) return trimmed;
  return `${ns}:${trimmed}`;
}

function turnNamespaceOf(id: string): string | null {
  const idx = id.indexOf(':');
  if (idx <= 0) return null;
  const prefix = id.slice(0, idx);
  return prefix === 'turn' || prefix === 'run' || prefix === 'msg' || prefix === 'adv' ? prefix : null;
}

function sameTurnId(entry: StagedTurnTail, candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  if (entry.boundTurnId && entry.boundTurnId === candidate) return true;
  if (entry.boundRunId && entry.boundRunId === candidate) return true;
  return false;
}

function bindOrVerifyTurnId(entry: StagedTurnTail, candidate: string | null): boolean {
  if (!candidate) return true;
  if (!entry.boundTurnId) {
    entry.boundTurnId = candidate;
    if (turnNamespaceOf(candidate) === 'run') entry.boundRunId = candidate;
    return true;
  }
  if (entry.boundTurnId === candidate) return true;
  if (entry.boundRunId && entry.boundRunId === candidate) return true;
  const candNs = turnNamespaceOf(candidate);
  const boundNs = turnNamespaceOf(entry.boundTurnId);
  if (candNs === 'run' && boundNs !== 'run') {
    if (!entry.boundRunId) {
      entry.boundRunId = candidate;
      return true;
    }
    return entry.boundRunId === candidate;
  }
  if (boundNs === 'run' && candNs !== 'run' && candNs !== null) {
    return true;
  }
  const strip = (s: string) => {
    const ns = turnNamespaceOf(s);
    return ns ? s.slice(ns.length + 1) : s;
  };
  return strip(entry.boundTurnId) === strip(candidate);
}

export function extractExplicitTurnId(sources: {
  turnId?: unknown;
  runId?: unknown;
  currentUserMessageId?: unknown;
  advancementKey?: unknown;
  runtimeContext?: Record<string, unknown> | null;
  messages?: readonly unknown[];
}): string | null {
  const rc = sources.runtimeContext;
  const tagged: Array<['turn' | 'run' | 'msg' | 'adv', unknown]> = [
    ['run', sources.runId],
    ['turn', sources.turnId],
    ['msg', sources.currentUserMessageId],
    ['adv', sources.advancementKey],
    ['run', rc?.runId],
    ['turn', rc?.turnId],
    ['msg', rc?.currentUserMessageId],
    ['adv', rc?.advancementKey],
  ];
  for (const [ns, c] of tagged) {
    if (typeof c === 'string' && c.trim()) return tagTurnNamespace(ns, c);
  }
  if (Array.isArray(sources.messages) && sources.messages.length > 0) {
    const last = sources.messages[sources.messages.length - 1];
    if (last && typeof last === 'object' && !Array.isArray(last)) {
      const rec = last as Record<string, unknown>;
      if (rec.role === 'user' && typeof rec.idempotencyKey === 'string' && rec.idempotencyKey.trim()) {
        return tagTurnNamespace('msg', rec.idempotencyKey);
      }
    }
  }
  return null;
}

const COORDINATOR_SESSION_CAP = 64;

/**
 * Coordinates ephemeral dynamic-tail delivery across ContextEngine.assemble(),
 * before_prompt_build (Layout B fallback), and before_model_request (Layout A).
 */
function modeRank(mode: EphemeralDeliveryMode): number {
  return mode === 'model_request' ? 2 : mode === 'prompt_build' ? 1 : 0;
}

function strictestMode(a: EphemeralDeliveryMode, b: EphemeralDeliveryMode): EphemeralDeliveryMode {
  return modeRank(a) <= modeRank(b) ? a : b;
}

export class TurnTailCoordinator {
  private readonly initialMode: EphemeralDeliveryMode;
  private readonly hasPromptBuildHook: boolean;
  private readonly staged = new Map<string, StagedTurnTail>();
  private readonly order: StagedTurnTail[] = [];
  private readonly degraded = new Map<string, EphemeralDeliveryMode>();
  private globalFallbackMode: EphemeralDeliveryMode | null = null;
  private everDeliveredHook = false;
  private silentTurnsWithoutDelivery = 0;

  constructor(opts: {
    initialMode: EphemeralDeliveryMode;
    hasPromptBuildHook?: boolean;
  }) {
    this.initialMode = opts.initialMode;
    this.hasPromptBuildHook = opts.hasPromptBuildHook ?? (opts.initialMode === 'prompt_build');
  }

  get degradedEntryCount(): number {
    return this.degraded.size;
  }

  private sessionDegradedMode(ref: SessionRef): EphemeralDeliveryMode | null {
    const keys = sessionLookupKeys(ref);
    if (!keys) return null;
    return this.degraded.get(keys.primary) ?? (keys.alias ? this.degraded.get(keys.alias) : undefined) ?? null;
  }

  effectiveMode(ref: SessionRef): EphemeralDeliveryMode {
    const baseline = this.globalFallbackMode ? strictestMode(this.initialMode, this.globalFallbackMode) : this.initialMode;
    const d = this.sessionDegradedMode(ref);
    return d ? strictestMode(baseline, d) : baseline;
  }

  private findEntry(ref: SessionRef): StagedTurnTail | null {
    const keys = sessionLookupKeys(ref);
    if (!keys) return null;
    const refSid = typeof ref.sessionId === 'string' && ref.sessionId.trim() ? ref.sessionId.trim() : null;
    const refKey = typeof ref.sessionKey === 'string' && ref.sessionKey.trim() ? ref.sessionKey.trim() : null;
    const candidate = this.staged.get(keys.primary) ?? (keys.alias ? this.staged.get(keys.alias) : undefined) ?? null;
    if (!candidate) return null;
    if (refSid && candidate.sessionId && refSid !== candidate.sessionId) return null;
    if (refKey && candidate.sessionKey && refKey !== candidate.sessionKey) return null;
    return candidate;
  }

  /** Detect prompt-less mid-turn loop re-assembles so they do not clobber the active bound turn tail. */
  getPreservedMidTurnTail(params: SessionRef & {
    turnId: string | null;
    hasPrompt: boolean;
    hasInBandUserMessage?: boolean;
    messageCount: number;
    historyDigest?: string | null;
    rawMessageCount?: number;
    rawHistoryDigest?: string | null;
    partitionKey?: string | null;
  }): StagedTurnTail | null {
    if (params.hasPrompt || params.turnId) return null;
    const existing = this.findEntry(params);
    if (!existing || (!existing.boundTurnId && !existing.deliveredByModelRequest && !existing.deliveredByPromptBuild)) {
      return null;
    }
    if (existing.withdrawalVersion !== currentWithdrawalVersion()) return null;
    if (params.partitionKey !== undefined && existing.partitionKey !== params.partitionKey) {
      return null;
    }
    const matchesPreTurn =
      !params.hasInBandUserMessage &&
      params.messageCount <= existing.preTurnMessageCount &&
      (existing.preTurnHistoryDigest === null ||
        params.historyDigest === undefined ||
        params.historyDigest === null ||
        params.historyDigest === existing.preTurnHistoryDigest);
    const matchesRaw =
      params.rawMessageCount !== undefined &&
      params.rawMessageCount === existing.rawMessageCount &&
      existing.rawHistoryDigest !== null &&
      params.rawHistoryDigest !== undefined &&
      params.rawHistoryDigest !== null &&
      params.rawHistoryDigest === existing.rawHistoryDigest;
    if (!matchesPreTurn && !matchesRaw) return null;
    return existing;
  }

  /** Arm run-ID retry rebinding when a prompt-less reassemble reuses an already-delivered tail. */
  armPreservedRetryRebind(ref: SessionRef): void {
    const existing = this.findEntry(ref);
    if (existing && (existing.deliveredByModelRequest || existing.deliveredByPromptBuild)) {
      existing.provisionalRunRebind = true;
    }
  }

  /**
   * Return undelivered one-shot notices staged by an earlier assemble() on the
   * same turn, partition, and withdrawal version so a second pre-delivery
   * assemble() (OpenClaw 2026.12.4) never drops learned/at-risk/pressure/backup
   * notices before either hook delivers them.
   */
  getPendingOneShotNotices(params: SessionRef & TurnAssembleBoundary & { partitionKey: string }): string[] {
    const existing = this.findEntry(params);
    if (!existing || existing.pendingOneShotNotices.length === 0) return [];
    if (existing.deliveredByModelRequest || existing.deliveredByPromptBuild || existing.handledByFallback) return [];
    if (existing.withdrawalVersion !== currentWithdrawalVersion()) return [];
    if (existing.partitionKey !== params.partitionKey) return [];
    if (!this.isSameTurnReassemble(existing, params)) return [];
    return existing.pendingOneShotNotices.slice();
  }

  private isSameTurnReassemble(existing: StagedTurnTail, incoming: TurnAssembleBoundary): boolean {
    const incomingTurnId = incoming.turnId ?? null;
    if (incomingTurnId) {
      if (sameTurnId(existing, incomingTurnId)) return true;
      const incomingNs = turnNamespaceOf(incomingTurnId);
      const conflictsWithExisting =
        (existing.assembleTurnId !== null && turnNamespaceOf(existing.assembleTurnId) === incomingNs) ||
        (incomingNs === 'run'
          ? existing.boundRunId !== null
          : existing.boundTurnId !== null && turnNamespaceOf(existing.boundTurnId) === incomingNs);
      if (conflictsWithExisting) return false;
      // First-time ID learned on assemble #2: fall through to history + prompt boundary check.
    }
    if (typeof incoming.messageCount !== 'number') {
      return false;
    }
    if (existing.handledByFallback) {
      return false;
    }
    const matchesPreTurn =
      incoming.messageCount === existing.preTurnMessageCount &&
      (existing.preTurnHistoryDigest === null ||
        incoming.historyDigest === undefined ||
        incoming.historyDigest === null ||
        incoming.historyDigest === existing.preTurnHistoryDigest);
    const matchesRaw =
      incoming.rawMessageCount !== undefined &&
      incoming.rawMessageCount === existing.rawMessageCount &&
      existing.rawHistoryDigest !== null &&
      incoming.rawHistoryDigest !== undefined &&
      incoming.rawHistoryDigest !== null &&
      incoming.rawHistoryDigest === existing.rawHistoryDigest;
    if (!matchesPreTurn && !matchesRaw) {
      return false;
    }
    const incomingPrompt = normalizePromptForSignature(incoming.prompt);
    if (existing.promptSig || incomingPrompt) {
      if (!promptsMatchSameTurn(existing.promptSig, incomingPrompt)) {
        return false;
      }
    } else if (!incoming.hasPrompt) {
      return false;
    }
    const delivered = existing.deliveredByModelRequest || existing.deliveredByPromptBuild;
    if (!delivered && existing.assembleCount >= 2) {
      return false;
    }
    return true;
  }

  /**
   * Self-healing hook-liveness check at the start of a new turn.
   * If the previous turn staged a non-empty tail expecting hook delivery and
   * neither hook ever fired, degrade one tier starting on the next turn.
   */
  checkPreviousTurnLiveness(
    ref: SessionRef,
    nextTurnId?: string | null,
    boundary?: Omit<TurnAssembleBoundary, 'turnId'>,
  ): EphemeralDeliveryMode {
    const existing = this.findEntry(ref);
    const isSameTurn = Boolean(
      existing && this.isSameTurnReassemble(existing, { ...boundary, turnId: nextTurnId ?? null }),
    );
    if (
      existing &&
      !isSameTurn &&
      !existing.handledByFallback &&
      existing.dynamicTail.trim().length > 0 &&
      existing.expectedMode !== 'legacy' &&
      !existing.deliveredByModelRequest &&
      !existing.deliveredByPromptBuild
    ) {
      if (!this.everDeliveredHook) {
        this.silentTurnsWithoutDelivery += 1;
      }
      const escalateProcessWide = !this.everDeliveredHook && this.silentTurnsWithoutDelivery >= 2;
      this.degradeSession(ref, existing.expectedMode, escalateProcessWide);
    }
    if (isSameTurn && existing && !existing.handledByFallback) {
      const sessionDeg = this.sessionDegradedMode(ref);
      return sessionDeg ? strictestMode(existing.expectedMode, sessionDeg) : existing.expectedMode;
    }
    return this.effectiveMode(ref);
  }

  stageTurnTail(params: SessionRef & {
    turnId: string | null;
    preTurnMessageCount: number;
    preTurnHistoryDigest?: string | null;
    rawMessageCount?: number;
    rawHistoryDigest?: string | null;
    prompt?: string | null;
    hasPrompt?: boolean;
    partitionKey?: string | null;
    frozenPrefix?: string;
    dynamicTail: string;
    estimatedTailTokens: number;
    pendingOneShotNotices?: string[];
    withdrawalVersion: number;
    expectedMode: EphemeralDeliveryMode;
  }): void {
    const keys = sessionLookupKeys(params);
    if (!keys) return;
    const existing = this.findEntry(params);
    const isSameTurn = Boolean(
      existing &&
      this.isSameTurnReassemble(existing, {
        turnId: params.turnId,
        hasPrompt: params.hasPrompt ?? Boolean(normalizePromptForSignature(params.prompt)),
        messageCount: params.preTurnMessageCount,
        historyDigest: params.preTurnHistoryDigest ?? null,
        rawMessageCount: params.rawMessageCount ?? params.preTurnMessageCount,
        rawHistoryDigest: params.rawHistoryDigest ?? params.preTurnHistoryDigest ?? null,
        prompt: params.prompt ?? null,
      }),
    );
    for (const k of [keys.primary, keys.alias]) {
      if (!k) continue;
      const prev = this.staged.get(k);
      if (prev) {
        this.deleteEntry(prev);
        const idx = this.order.indexOf(prev);
        if (idx >= 0) this.order.splice(idx, 1);
      }
    }
    const normSid = typeof params.sessionId === 'string' && params.sessionId.trim() ? params.sessionId.trim() : null;
    const normKey = typeof params.sessionKey === 'string' && params.sessionKey.trim() ? params.sessionKey.trim() : null;
    const incomingRunId = params.turnId && turnNamespaceOf(params.turnId) === 'run' ? params.turnId : null;
    const entry: StagedTurnTail = {
      primaryKey: keys.primary,
      aliasKey: keys.alias,
      sessionId: normSid,
      sessionKey: normKey,
      assembleTurnId: isSameTurn && existing ? (existing.assembleTurnId ?? params.turnId) : params.turnId,
      boundTurnId: isSameTurn && existing
        ? (existing.boundTurnId && turnNamespaceOf(existing.boundTurnId) !== 'run'
            ? existing.boundTurnId
            : (params.turnId ?? existing.boundTurnId))
        : params.turnId,
      boundRunId: isSameTurn && existing ? (incomingRunId ?? existing.boundRunId) : incomingRunId,
      preTurnMessageCount: params.preTurnMessageCount,
      preTurnHistoryDigest: params.preTurnHistoryDigest ?? (isSameTurn && existing ? existing.preTurnHistoryDigest : null),
      rawMessageCount: params.rawMessageCount ?? params.preTurnMessageCount,
      rawHistoryDigest: params.rawHistoryDigest ?? params.preTurnHistoryDigest ?? (isSameTurn && existing ? existing.rawHistoryDigest : null),
      promptSig: isSameTurn && existing ? (existing.promptSig ?? buildPromptSignature(params.prompt)) : buildPromptSignature(params.prompt),
      partitionKey: params.partitionKey ?? null,
      frozenPrefix: params.frozenPrefix ?? '',
      dynamicTail: params.dynamicTail,
      estimatedTailTokens: params.estimatedTailTokens,
      pendingOneShotNotices: params.pendingOneShotNotices ? params.pendingOneShotNotices.slice() : [],
      withdrawalVersion: params.withdrawalVersion,
      deliveredByPromptBuild: isSameTurn && existing ? existing.deliveredByPromptBuild : false,
      deliveredByModelRequest: isSameTurn && existing ? existing.deliveredByModelRequest : false,
      handledByFallback: isSameTurn && existing ? existing.handledByFallback : false,
      provisionalRunRebind: Boolean(
        isSameTurn &&
        existing &&
        !incomingRunId &&
        (existing.deliveredByPromptBuild || existing.deliveredByModelRequest || existing.provisionalRunRebind),
      ),
      assembleCount: isSameTurn && existing ? existing.assembleCount + 1 : 1,
      expectedMode: isSameTurn && existing && !existing.handledByFallback
        ? (() => {
          const sessionDeg = this.sessionDegradedMode(params);
          return sessionDeg ? strictestMode(existing.expectedMode, sessionDeg) : existing.expectedMode;
        })()
        : params.expectedMode,
      createdAtMs: isSameTurn && existing ? existing.createdAtMs : Date.now(),
    };
    if (this.order.length >= COORDINATOR_SESSION_CAP) {
      const evicted = this.order.shift();
      if (evicted) this.deleteEntry(evicted);
    }
    this.staged.set(entry.primaryKey, entry);
    if (entry.aliasKey) this.staged.set(entry.aliasKey, entry);
    this.order.push(entry);
  }

  private bindVerifyOrRebindRetry(entry: StagedTurnTail, candidate: string | null): boolean {
    const candIsRun = Boolean(candidate && turnNamespaceOf(candidate) === 'run');
    // Try normal bind/verify first so learning a cross-namespace run ID (e.g.
    // after binding a msg: ID) never resets delivery state for the same attempt.
    if (bindOrVerifyTurnId(entry, candidate)) {
      if (candIsRun) entry.provisionalRunRebind = false;
      return true;
    }
    if (entry.provisionalRunRebind && candIsRun && candidate && (entry.boundTurnId || entry.boundRunId)) {
      if (entry.boundTurnId && turnNamespaceOf(entry.boundTurnId) !== 'run') {
        entry.boundRunId = candidate;
      } else {
        entry.boundTurnId = candidate;
        entry.boundRunId = candidate;
      }
      entry.deliveredByPromptBuild = false;
      entry.deliveredByModelRequest = false;
      entry.assembleCount = 1;
      entry.provisionalRunRebind = false;
      return true;
    }
    return false;
  }

  handleBeforePromptBuild(params: SessionRef & { turnId: string | null }): { appendContext: string } | undefined {
    const entry = this.findEntry(params);
    if (!entry) return undefined;
    if (entry.withdrawalVersion !== currentWithdrawalVersion()) {
      this.clearSession(params);
      return undefined;
    }
    const sessionDeg = this.sessionDegradedMode(params);
    if (sessionDeg === 'legacy') {
      this.clearSession(params);
      return undefined;
    }
    if (entry.expectedMode !== 'prompt_build') return undefined;
    if (!this.bindVerifyOrRebindRetry(entry, params.turnId)) return undefined;
    if (entry.deliveredByPromptBuild || entry.deliveredByModelRequest) return undefined;
    const formatted = formatEphemeralTurnTail(entry.dynamicTail);
    if (!formatted) return undefined;
    entry.deliveredByPromptBuild = true;
    entry.pendingOneShotNotices = [];
    this.everDeliveredHook = true;
    return { appendContext: formatted };
  }

  resolveForModelRequest(params: SessionRef & { turnId: string | null }): string | null {
    const entry = this.findEntry(params);
    if (!entry || !entry.dynamicTail.trim()) return null;
    if (entry.withdrawalVersion !== currentWithdrawalVersion()) {
      this.clearSession(params);
      return null;
    }
    if (entry.expectedMode !== 'model_request' || entry.deliveredByPromptBuild || entry.handledByFallback) {
      return null;
    }
    const sessionDeg = this.sessionDegradedMode(params);
    if (sessionDeg && sessionDeg !== 'model_request') return null;
    if (!this.bindVerifyOrRebindRetry(entry, params.turnId)) return null;
    return entry.dynamicTail;
  }

  markModelRequestDelivered(ref: SessionRef): void {
    const entry = this.findEntry(ref);
    if (entry) {
      entry.deliveredByModelRequest = true;
      entry.pendingOneShotNotices = [];
    }
    this.everDeliveredHook = true;
  }

  markModelRequestFallback(
    ref: SessionRef & { processWide?: boolean; forceLegacy?: boolean },
  ): EphemeralDeliveryMode {
    const entry = this.findEntry(ref);
    if (entry) entry.handledByFallback = true;
    if (ref.forceLegacy) {
      this.clearSession(ref);
      return this.degradeSession(ref, 'prompt_build', false);
    }
    return this.degradeSession(ref, 'model_request', ref.processWide === true);
  }

  clearSession(ref: SessionRef): void {
    const existing = this.findEntry(ref);
    if (!existing) return;
    this.deleteEntry(existing);
    const idx = this.order.indexOf(existing);
    if (idx >= 0) this.order.splice(idx, 1);
  }

  private deleteEntry(entry: StagedTurnTail): void {
    if (this.staged.get(entry.primaryKey) === entry) this.staged.delete(entry.primaryKey);
    if (entry.aliasKey && this.staged.get(entry.aliasKey) === entry) this.staged.delete(entry.aliasKey);
  }

  private setDegradedBounded(key: string, mode: EphemeralDeliveryMode): void {
    const prev = this.degraded.get(key);
    const merged = prev ? strictestMode(prev, mode) : mode;
    if (this.degraded.has(key)) {
      this.degraded.delete(key);
    } else if (this.degraded.size >= COORDINATOR_SESSION_CAP) {
      const oldest = this.degraded.keys().next().value;
      if (oldest !== undefined) this.degraded.delete(oldest);
    }
    this.degraded.set(key, merged);
  }

  private degradeSession(
    ref: SessionRef,
    failedMode: EphemeralDeliveryMode,
    processWide: boolean = false,
  ): EphemeralDeliveryMode {
    const nextMode: EphemeralDeliveryMode =
      failedMode === 'model_request' && this.hasPromptBuildHook ? 'prompt_build' : 'legacy';
    if (processWide) {
      this.globalFallbackMode = this.globalFallbackMode ? strictestMode(this.globalFallbackMode, nextMode) : nextMode;
    }
    const keys = sessionLookupKeys(ref);
    if (keys) {
      this.setDegradedBounded(keys.primary, nextMode);
      if (keys.alias) this.setDegradedBounded(keys.alias, nextMode);
    }
    return nextMode;
  }
}
