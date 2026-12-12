import type Anthropic from '@anthropic-ai/sdk';
import type { BrainEngine } from '../../engine.ts';
import { abortableSleep } from '../../retry.ts';
import type { MinionJobContext, SubagentHandlerData, SubagentResult, ToolDef } from '../types.ts';
import { cancelJobsLocked } from '../queue.ts';
import { JobDeferredError } from '../errors.ts';
import { rethrowCapabilityRefusal } from '../../engine-capability-refusal.ts';
import {
  BackgroundChatRefusedError,
  checkBackgroundChatSources,
  evaluateBackgroundChatConfig,
  isExplicitBackgroundChatOptOut,
  withBackgroundChatPreflight,
  type BackgroundChatSourceRef,
} from '../../background-chat-policy.ts';
import { invokeAI, sdkInvocationUsage, withAIInvocationMeter } from '../../ai/invocation-guard.ts';
import { chatInvocation } from '../../ai/guarded-generation.ts';
import { createInvocationSlot, hasAIInvocationGuardForKind, hasMeteredAIInvocationGuard } from '../../ai/invocation-guard-scope.ts';
import { normalizeModelId } from '../../model-id.ts';
import type { ChatOpts, ChatResult } from '../../ai/gateway.ts';
import { loadPriorMessages, loadPriorTools, loadPriorToolsV2, type PersistedMessage } from './subagent-persistence.ts';

export interface ActiveSubagentBackgroundChat {
  readonly engine: BrainEngine;
  readonly enforced: boolean;
  readonly touchedRefs: Map<string, BackgroundChatSourceRef>;
  recordAndVerifySources(refs: readonly BackgroundChatSourceRef[]): Promise<void>;
  verifyToolInput(toolName: string, input: unknown, defaultSourceId?: string): Promise<void>;
  verifyToolOutput(toolName: string, output: unknown): Promise<void>;
}

const subagentBgScope = createInvocationSlot<ActiveSubagentBackgroundChat>();

export function currentSubagentBackgroundChat(): ActiveSubagentBackgroundChat | undefined {
  return subagentBgScope.getStore();
}

export function isBackgroundChatEnforcedSubagent(data: SubagentHandlerData | Record<string, unknown> | undefined): boolean {
  return (data as SubagentHandlerData | undefined)?.explicit_interactive !== true;
}

function refKey(ref: BackgroundChatSourceRef): string {
  return typeof ref === 'string' ? ref : `${ref.sourceId}\0${ref.expectedIncarnation ?? ''}`;
}

function addRef(map: Map<string, BackgroundChatSourceRef>, ref: BackgroundChatSourceRef): void {
  const sourceId = typeof ref === 'string' ? ref : ref.sourceId;
  if (!sourceId) return;
  if (typeof ref === 'string') {
    if (![...map.values()].some(v => (typeof v === 'string' ? v : v.sourceId) === sourceId)) {
      map.set(refKey(ref), ref);
    }
    return;
  }
  map.set(refKey(ref), ref);
}

/** Extract any source refs referenced in a tool input or serialized tool output. */
export function extractSourceRefsFromValue(value: unknown, out: BackgroundChatSourceRef[] = [], depth = 0): BackgroundChatSourceRef[] {
  if (!value || depth > 5) return out;
  if (typeof value === 'string') return out;
  if (Array.isArray(value)) {
    for (const item of value) extractSourceRefsFromValue(item, out, depth + 1);
    return out;
  }
  if (typeof value !== 'object') return out;
  const obj = value as Record<string, unknown>;
  if (typeof obj.source_id === 'string' && obj.source_id.trim()) {
    const inc = typeof obj.source_incarnation === 'string' ? obj.source_incarnation : undefined;
    out.push(inc ? { sourceId: obj.source_id.trim(), expectedIncarnation: inc } : obj.source_id.trim());
  }
  if (typeof obj.sourceId === 'string' && obj.sourceId.trim()) {
    const inc = typeof obj.expectedIncarnation === 'string'
      ? obj.expectedIncarnation
      : (typeof obj.incarnation === 'string' ? obj.incarnation : undefined);
    out.push(inc ? { sourceId: obj.sourceId.trim(), expectedIncarnation: inc } : obj.sourceId.trim());
  }
  for (const listKey of ['source_ids', 'sources', 'allowed_sources'] as const) {
    const list = obj[listKey];
    if (Array.isArray(list)) {
      for (const item of list) {
        if (typeof item === 'string' && item.trim()) out.push(item.trim());
      }
    }
  }
  if (Array.isArray(obj.__background_chat_sources)) {
    extractSourceRefsFromValue(obj.__background_chat_sources, out, depth + 1);
  }
  for (const key of ['page', 'pages', 'results', 'hits', 'items', 'entities', 'data', 'matches'] as const) {
    if (obj[key] !== undefined) extractSourceRefsFromValue(obj[key], out, depth + 1);
  }
  return out;
}

function rollupPriorTokens(priorMessages: readonly PersistedMessage[]): SubagentResult['tokens'] {
  const tokens = { in: 0, out: 0, cache_read: 0, cache_create: 0 };
  for (const m of priorMessages) {
    if (m.tokens_in) tokens.in += m.tokens_in;
    if (m.tokens_out) tokens.out += m.tokens_out;
    if (m.tokens_cache_read) tokens.cache_read += m.tokens_cache_read;
    if (m.tokens_cache_create) tokens.cache_create += m.tokens_cache_create;
  }
  return tokens;
}

/** True when a subagent ended solely via background_chat opt-out without writing any pages. */
export function isBackgroundChatSkippedSubagentResult(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  const r = result as { stop_reason?: unknown; pages_written?: unknown };
  return r.stop_reason === 'source_background_chat_off' && Number(r.pages_written ?? 0) === 0;
}

export async function cancelBackgroundChatSkip(engine: BrainEngine, jobId: number, lockToken: string): Promise<void> {
  const cancelled = await cancelJobsLocked(engine, [jobId], { reason: 'source_background_chat_off', rootStatuses: ['active'], lockToken });
  if (!cancelled.length) console.warn(`Job ${jobId} policy-skip cancel dropped (claim no longer active)`);
}

function makeSkippedResult(
  reason: string,
  priorMessages: readonly PersistedMessage[],
): SubagentResult {
  return {
    result: '',
    turns_count: priorMessages.filter(m => m.role === 'assistant').length,
    stop_reason: 'source_background_chat_off',
    skipped: reason,
    tokens: rollupPriorTokens(priorMessages),
  };
}

function isRetryableTransientSdkError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const status = (err as { status?: number; statusCode?: number }).status
    ?? (err as { statusCode?: number }).statusCode;
  if (status === 429 || (typeof status === 'number' && status >= 500 && status < 600)) return true;
  const code = (err as { code?: string }).code;
  return code === 'ECONNRESET' || code === 'ETIMEDOUT' || code === 'EAI_AGAIN';
}

export interface LegacySubagentClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming, opts?: { signal?: AbortSignal; maxRetries?: number }): Promise<Anthropic.Message>;
}

/**
 * Legacy Anthropic SDK turn wrapper:
 * - Passes `maxRetries: 0` whenever a chat invocation guard/preflight is active so
 *   hidden SDK retries can never bypass send-time policy checks.
 * - When a preflight-only (non-metered) chat guard is active, preserves 429/5xx
 *   resilience via a bounded 2-retry loop OUTSIDE `invokeAI`, so every retry
 *   attempt re-runs the send-time preflight.
 */
export async function invokeSubagentLegacyTurn(
  client: LegacySubagentClient,
  params: Anthropic.MessageCreateParamsNonStreaming,
  model: string,
  maxOutputTokens: number,
  signal: AbortSignal,
): Promise<Anthropic.Message> {
  const chatGuarded = hasAIInvocationGuardForKind('chat');
  const outerRetries = chatGuarded && !hasMeteredAIInvocationGuard() ? 2 : 0;
  const invocation = { ...chatInvocation('subagent_legacy', normalizeModelId(model), maxOutputTokens), cacheWriteTtl: '5m' as const };
  let attempt = 0;
  while (true) {
    try {
      return await invokeAI(
        invocation,
        () => client.create(params, { signal, ...(chatGuarded ? { maxRetries: 0 } : {}) }),
        sdkInvocationUsage,
      );
    } catch (err) {
      if (attempt >= outerRetries || signal.aborted || !isRetryableTransientSdkError(err)) throw err;
      attempt += 1;
      const delayMs = 250 * (2 ** (attempt - 1));
      await abortableSleep(delayMs, signal);
    }
  }
}

/**
 * Enforce unified `background_chat` policy around an autonomous subagent job:
 * 1. Seeds Turn-0 provenance from `data.source_id` + `data.source_incarnation` + `data.prompt_source_refs`.
 * 2. On crash-replay, inspects persisted prior tool inputs/outputs (both v1 & v2 rows) and
 *    applies the safe legacy upgrade rule when prior rows lack recorded provenance.
 * 3. Runs the inner handler inside `withBackgroundChatPreflight` + AsyncLocalStorage so
 *    every tool input/output and every LLM turn (oneshot, gateway, legacy) is checked live.
 * 4. Converts explicit opt-out refusals to a clean `stop_reason: 'source_background_chat_off'`
 *    result and `invalid_source_config` / lookup failures to `JobDeferredError`.
 */
export async function runSubagentWithBackgroundChat(
  engine: BrainEngine,
  ctx: MinionJobContext,
  data: SubagentHandlerData,
  run: () => Promise<SubagentResult>,
): Promise<SubagentResult> {
  if (!isBackgroundChatEnforcedSubagent(data)) return run();

  const touchedRefs = new Map<string, BackgroundChatSourceRef>();
  const seedSourceId = typeof data.source_id === 'string' && data.source_id.trim() ? data.source_id.trim() : 'default';
  addRef(touchedRefs, data.source_incarnation
    ? { sourceId: seedSourceId, expectedIncarnation: data.source_incarnation }
    : seedSourceId);
  if (Array.isArray(data.prompt_sources)) {
    for (const ref of data.prompt_sources) {
      if (ref && typeof ref.sourceId === 'string' && ref.sourceId.trim()) {
        addRef(touchedRefs, ref.expectedIncarnation
          ? { sourceId: ref.sourceId.trim(), expectedIncarnation: ref.expectedIncarnation }
          : ref.sourceId.trim());
      }
    }
  }

  let priorMessages: PersistedMessage[] = [];
  let hasPriorReplayState = false;
  let hasLegacyUnprovenancedReplay = false;
  try {
    priorMessages = await loadPriorMessages(engine, ctx.id);
    const [priorToolsV1, priorToolsV2] = await Promise.all([
      loadPriorTools(engine, ctx.id),
      loadPriorToolsV2(engine, ctx.id),
    ]);
    hasPriorReplayState = priorMessages.length > 0 || priorToolsV1.length > 0 || priorToolsV2.length > 0;
    let sawCompletedRead = false;
    let sawOutputProvenance = false;
    for (const row of priorToolsV1) {
      const refs = [
        ...extractSourceRefsFromValue(row.input),
        ...extractSourceRefsFromValue(row.output),
      ];
      if (row.status === 'complete' && row.tool_name !== 'brain_put_page' && row.tool_name !== 'brain_put_pages') {
        sawCompletedRead = true;
        if (refs.length > 0) sawOutputProvenance = true;
      }
      for (const r of refs) addRef(touchedRefs, r);
    }
    for (const row of priorToolsV2) {
      const refs = [
        ...extractSourceRefsFromValue(row.input),
        ...extractSourceRefsFromValue(row.output),
      ];
      if (row.status === 'complete' && row.toolName !== 'brain_put_page' && row.toolName !== 'brain_put_pages') {
        sawCompletedRead = true;
        if (refs.length > 0) sawOutputProvenance = true;
      }
      for (const r of refs) addRef(touchedRefs, r);
    }
    if (hasPriorReplayState && sawCompletedRead && !sawOutputProvenance) {
      hasLegacyUnprovenancedReplay = true;
    }
  } catch (err) { // silent-read-ok: only minimal mock engines without subagent tables fall back to seed check; real DB errors defer fail-closed
    rethrowCapabilityRefusal(err);
    const msg = err instanceof Error ? err.message : String(err);
    if (!/no such table|does not exist|not a function/i.test(msg)) {
      throw new JobDeferredError('source_policy_lookup_failed', `subagent replay provenance lookup failed: ${msg}`, 60_000);
    }
  }

  // Verify Turn-0 seed + replay provenance before any model/lease/tool work.
  const initialCheck = await checkBackgroundChatSources(engine, [...touchedRefs.values()]);
  if (initialCheck.withheld.length > 0) {
    const first = initialCheck.withheld[0]!;
    if (!isExplicitBackgroundChatOptOut(first.reason)) {
      throw new JobDeferredError(first.reason, first.error ?? `source ${first.sourceId} background_chat deferred (${first.reason})`, 60_000);
    }
    return makeSkippedResult(first.reason, priorMessages);
  }

  // Safe legacy upgrade rule: a pre-upgrade resume with completed tool outputs that carry
  // no source provenance fails closed whenever ANY source in the brain is withheld/invalid.
  if (hasLegacyUnprovenancedReplay) {
    try {
      const allSources = await engine.listActiveSourceConfigs();
      for (const src of allSources) {
        const ev = evaluateBackgroundChatConfig(src.config);
        if (!ev.ok) {
          if (!isExplicitBackgroundChatOptOut(ev.reason)) {
            throw new JobDeferredError(ev.reason, `legacy subagent replay deferred (${src.id}: ${ev.reason})`, 60_000);
          }
          return makeSkippedResult(ev.reason, priorMessages);
        }
      }
    } catch (err) {
      if (err instanceof JobDeferredError) throw err;
      throw new JobDeferredError('source_lookup_failed', 'legacy subagent replay source lookup failed', 60_000);
    }
  }

  const state: ActiveSubagentBackgroundChat = {
    engine,
    enforced: true,
    touchedRefs,
    async recordAndVerifySources(refs: readonly BackgroundChatSourceRef[]) {
      if (!refs.length) return;
      const check = await checkBackgroundChatSources(engine, refs);
      const first = check.withheld[0];
      if (first) throw new BackgroundChatRefusedError(first.reason, check.withheld.map(w => w.sourceId), first.error);
      for (const ref of refs) addRef(touchedRefs, ref);
    },
    async verifyToolInput(_toolName: string, input: unknown, defaultSourceId?: string) {
      const refs = extractSourceRefsFromValue(input);
      if (defaultSourceId) refs.push(defaultSourceId);
      if (!refs.length) return;
      await this.recordAndVerifySources(refs);
    },
    async verifyToolOutput(_toolName: string, output: unknown) {
      const refs = extractSourceRefsFromValue(output);
      if (!refs.length) return;
      await this.recordAndVerifySources(refs);
    },
  };

  let dispatchedCalls = 0;
  try {
    return await subagentBgScope.run(state, () => withAIInvocationMeter(
      event => { if (event.outcome !== 'refused') dispatchedCalls++; },
      () => withBackgroundChatPreflight(engine, () => [...touchedRefs.values()], run),
    ));
  } catch (err) {
    if (err instanceof BackgroundChatRefusedError) {
      if (!isExplicitBackgroundChatOptOut(err.reason)) {
        if (dispatchedCalls) throw err;
        throw new JobDeferredError(err.reason, err.lookupError ?? err.message, 60_000);
      }
      let latestMessages = priorMessages;
      try {
        latestMessages = await loadPriorMessages(engine, ctx.id);
      } catch (readErr) { // silent-read-ok: fall back to turn-start priorMessages snapshot when composing skip result
        rethrowCapabilityRefusal(readErr);
      }
      return makeSkippedResult(err.reason, latestMessages);
    }
    throw err;
  }
}

/** Wrap an injected oneshot chat seam with `invokeAI` so test seams respect active invocation guards/preflights. */
export function wrapSubagentOneshotChat(
  chatFn: ((opts: ChatOpts) => Promise<ChatResult>) | undefined,
  model: string,
  maxOutputTokens: number,
): ((opts: ChatOpts) => Promise<ChatResult>) | undefined {
  if (!chatFn) return undefined;
  return opts => invokeAI(chatInvocation('subagent_oneshot', normalizeModelId(model), maxOutputTokens), () => chatFn(opts), sdkInvocationUsage);
}

/** Wrap a custom or built tool list so every tool call enforces active subagent background-chat provenance. */
export function wrapSubagentToolsForBackgroundChat(tools: ToolDef[], defaultSourceId?: string): ToolDef[] {
  const active = currentSubagentBackgroundChat();
  if (!active?.enforced) return tools;
  return tools.map(tool => ({
    ...tool,
    async execute(input, toolCtx) {
      await active.verifyToolInput(tool.name, input, defaultSourceId);
      const output = await tool.execute(input, toolCtx);
      await active.verifyToolOutput(tool.name, output);
      return output;
    },
  }));
}
