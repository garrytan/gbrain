/**
 * Subagent LLM-loop handler (v0.15).
 *
 * Runs one Anthropic Messages API conversation with tool use. The loop is
 * crash-resumable: subagent_messages + subagent_tool_executions together
 * are the single source of truth about where the conversation is. On
 * resume after a worker kill, we load all committed rows, trust any tool
 * execution marked 'complete' or 'failed', and re-run 'pending' ones only
 * for idempotent tools.
 *
 * Safety rails:
 *   - rate leases around every LLM call (acquire → call → release). Mid-
 *     call renewal with backoff. Persistent renewal failure aborts as a
 *     renewable error so the worker re-claims.
 *   - dual-signal abort wiring (ctx.signal + ctx.shutdownSignal) drains
 *     the in-flight call and commits whatever turns are already persisted.
 *   - Anthropic prompt cache markers on system + tools blocks.
 *   - token rollup via ctx.updateTokens per turn.
 *
 * NOT in v0.15: refusal detection, stop_reason=max_tokens partial
 * recovery, parallel tool-use dispatch (runs tools sequentially; the
 * Messages API allows parallel tool_use blocks and the replay tolerates
 * them, but v1 dispatches serially for simplicity). All three are tracked
 * as P2 items in the plan file.
 */

import { retainToolWriteRequestId, awaitCommittedToolWrite, isPendingToolWrite } from '../tool-write-identity.ts';
import Anthropic from '@anthropic-ai/sdk';
import { hasGatewayTurns } from '../../engine-sql/held-synthesis.ts';
import { subagentRefreshHold, type SubagentJobContext } from './subagent-refresh-hold.ts';
import type { MinionJobContext, MinionJob } from '../types.ts';
import { UnrecoverableError } from '../types.ts';
import type {
  ContentBlock,
  SubagentHandlerData,
  SubagentResult,
  SubagentStopReason,
  ToolDef,
} from '../types.ts';
import type { BrainEngine } from '../../engine.ts';
import type { GBrainConfig } from '../../config.ts';
import { loadConfig, isConfigTruthy } from '../../config.ts';
import { buildBrainPutPagesTool, buildBrainTools, privateMarkRule, selectAllowedTools } from '../tools/brain-allowlist.ts';
import {
  acquireLease,
  releaseLease,
  RateLeaseUnavailableError,
  renewLeaseWithBackoff,
} from '../rate-leases.ts';
import {
  logSubagentSubmission,
  logSubagentHeartbeat,
} from './subagent-audit.ts';
import { resolveModel, isAnthropicProvider, isOpenRouterSubagentFamily, TIER_DEFAULTS } from '../../model-config.ts';
import { splitProviderModelId, normalizeModelId } from '../../model-id.ts';
import { anthropicClientOptions } from '../../ai/anthropic-key.ts';
import { AIConfigError } from '../../ai/errors.ts';
import { savedKeyNote, savedKeyStopped } from '../../ai/saved-provider-keys.ts';
import { withEngineScope } from '../../engine-scope.ts';
import { redactProviderKeys } from '../../ai/key-redact.ts';
import { buildSystemPrompt, DEFAULT_SUBAGENT_SYSTEM } from '../system-prompt.ts';
import { toolLoop as gatewayToolLoop, isThinkingModel, THINKING_MODEL_MAX_OUTPUT_TOKENS } from '../../ai/gateway.ts';
import type { ChatToolDef, ChatMessage, ChatBlock, ChatResult, ToolHandler } from '../../ai/gateway.ts';
import { classifyCapabilities } from '../../ai/capabilities.ts';
import { runSubagentOneshot, ONESHOT_TOOL_USE_ID_PREFIX } from './subagent-oneshot.ts';
import { directStopReason, gatewayStopReason, replayTerminalStopReason } from '../subagent-stop-reason.ts';
import type { OneshotFallbackReason } from '../types.ts';
import {
  loadPriorMessages,
  loadPriorTools,
  loadPriorToolsV2,
  persistMessage,
  persistToolExecPending,
  persistToolExecComplete,
  persistToolExecFailed,
  finalizeWriteAccounting,
} from './subagent-persistence.ts';
import {
  buildPersistedExecIndex,
  DoomLoopTracker,
  doomLoopStopToDiagnostic,
  extractFrozenDoomLoopConfig,
  findTerminalDoomLoopStop,
  isDoomLoopStopBlock,
  loadDoomLoopDbConfig,
  makeDoomLoopConfigBlock,
  resolveDoomLoopConfig,
  sanitizeAnthropicContentBlocks,
  type DoomLoopDiagnostic,
} from '../doom-loop.ts';
import {
  adaptContentBlocksToChatBlocks,
  asStringIfNotObject,
  buildPersistedDoomLoopResult,
  dispatchDirectToolRound,
  makeGatewayDoomLoopController,
  makeGatewayTurnPermit,
  reconcileDirectReplay,
  reconcileGatewayReplay,
} from './subagent-replay.ts';
import { randomUUIDv7 } from 'bun';
import { snapshotFromJob } from '../delegated-policy.ts';
import { applyDelegatedData, guardDelegatedTools } from '../delegated-tools.ts';
import { withDelegatedSpend } from '../delegated-spend.ts';
import { invokeAI, sdkInvocationUsage, hasAIInvocationGuard } from '../../ai/invocation-guard.ts';
import { chatInvocation } from '../../ai/guarded-generation.ts';
import { resolveChatPerTurnTimeoutMs } from '../handler-timeouts.ts';

// ── Defaults ────────────────────────────────────────────────

const DEFAULT_MODEL = 'claude-sonnet-5-5';
const DEFAULT_MAX_TURNS = 20;
const DEFAULT_MAX_OUTPUT_TOKENS = 8192;
const DEFAULT_RATE_KEY = 'anthropic:messages';

/**
 * Resolve the per-turn output-token cap (#2778). Per-job data wins, then the
 * `agent.max_output_tokens` config row, then a model-aware default: 32000 for
 * thinking-by-default models (#4087 Claude 5 by name, #4172 recipe-declared
 * such as DeepSeek v4: they burn most of the budget on internal reasoning; the
 * flat 8192 default produced zero-tool-call truncated runs), 8192 for everything
 * else (was a hardcoded 4096 that made pages >~12KB unwritable via put_page).
 * Invalid values (NaN / zero / negative) fall through to the next tier.
 */
export function resolveMaxOutputTokens(
  perJob: number | undefined,
  configRaw: string | null | undefined,
  model?: string,
): number {
  if (typeof perJob === 'number' && Number.isFinite(perJob) && perJob > 0) {
    return Math.floor(perJob);
  }
  if (typeof configRaw === 'string' && configRaw.trim() !== '') {
    const n = Number(configRaw);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return isThinkingModel(model) ? THINKING_MODEL_MAX_OUTPUT_TOKENS : DEFAULT_MAX_OUTPUT_TOKENS;
}

/**
 * Resolve the rate-lease cap from the env var.
 *
 *   undefined       → 32 (default; was 8 pre-v0.41, starved 10-concurrency batches)
 *   "unlimited"     → POSITIVE_INFINITY (Azure / Bedrock / self-hosted with no upstream cap)
 *   "none"          → POSITIVE_INFINITY (alias)
 *   positive number → that number
 *   anything else   → throws (NaN / "0" / negative / typo — fail loud, NOT silent uncap)
 *
 * Codex pass-1 #7 caught the original `=0` and `NaN` silently uncapping;
 * "0 means disabled" is the universal convention, so we use an explicit
 * `unlimited` sentinel instead. Misconfig fails at startup with a hint.
 */
export function resolveLeaseCap(raw: string | undefined): number {
  if (raw === undefined) return 32;
  if (raw === 'unlimited' || raw === 'none') return Number.POSITIVE_INFINITY;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 0) return n;
  throw new Error(
    `GBRAIN_ANTHROPIC_MAX_INFLIGHT="${raw}" is invalid. ` +
    `Use a positive integer, "unlimited" (or "none"), or omit for default 32.`,
  );
}
const DEFAULT_MAX_CONCURRENT = resolveLeaseCap(process.env.GBRAIN_ANTHROPIC_MAX_INFLIGHT);
const DEFAULT_LEASE_TTL_MS = 120_000;
// v0.41 Approach C: DEFAULT_SUBAGENT_SYSTEM lives in ./system-prompt.ts
// so the renderer and the handler share one source of truth. Kept as
// a re-export alias here for back-compat with any external importer.
const DEFAULT_SYSTEM = DEFAULT_SUBAGENT_SYSTEM;

// ── Injectable surfaces (for tests) ─────────────────────────

/**
 * Anthropic Messages client. The real Anthropic SDK implements this
 * structurally; tests can substitute a mock without the SDK import.
 */
export interface MessagesClient {
  create(params: Anthropic.MessageCreateParamsNonStreaming, opts?: { signal?: AbortSignal; maxRetries?: number }): Promise<Anthropic.Message>;
}

export interface SubagentDeps {
  /** Engine for DB-backed ops (tools + message persistence + rate leases). */
  engine: BrainEngine;
  /** Anthropic client. Defaults to the SDK-constructed client. */
  client?: MessagesClient;
  /**
   * Anthropic SDK constructor. Defaults to `() => new Anthropic()`.
   * Overridable in tests so the factory default-client branch is
   * exercisable without an ANTHROPIC_API_KEY or a real API call.
   * When `deps.client` is provided, this is unused.
   */
  makeAnthropic?: () => Anthropic;
  /** Config (MCP, brain, etc.). Defaults to loadConfig(). */
  config?: GBrainConfig;
  /** Rate-lease key. Defaults to `anthropic:messages`. */
  rateLeaseKey?: string;
  /** Max concurrent inflight calls on that key. Defaults to GBRAIN_ANTHROPIC_MAX_INFLIGHT or 8. */
  maxConcurrent?: number;
  /** Lease TTL. Defaults to 120s. */
  leaseTtlMs?: number;
  /**
   * Override tool registry. When omitted, buildBrainTools is called with
   * the caller's subagentId at dispatch time.
   */
  toolRegistry?: ToolDef[];
  /**
   * #4216 test seam — chat transport for the oneshot runner (extract-atoms
   * `_chat` pattern). Defaults to the gateway chat.
   */
  _chat?: typeof import('../../ai/gateway.ts').chat;
}

// ── Public handler factory ──────────────────────────────────

/**
 * Build a subagent handler bound to a specific engine. `registerBuiltin
 * Handlers` wires this up as `worker.register('subagent', handler)` at
 * worker startup. Always registered — `ANTHROPIC_API_KEY` is the natural
 * cost gate and `PROTECTED_JOB_NAMES` gates submission.
 */

/**
 * F1 (adversarial review): a replayed terminal assistant turn that hit the
 * output cap must NOT launder into 'end_turn' (replayTerminalStopReason in
 * ../subagent-stop-reason.ts, which also maps an empty persisted turn to
 * 'error', #6448). The zero-attempt honesty gate (finalizeWriteAccounting)
 * keys on stop_reason, and a truncated zero-write run replaying as a clean
 * finish would consume the transcript's idempotency key with zero pages
 * written — the exact silent-loss class #4217 kills. The live stop reason is
 * not persisted; `tokens_out >= cap` recovers it (a length stop reports the
 * capped count). A clean turn producing EXACTLY cap tokens is a theoretical
 * false positive; its consequence is dead-letter + key release + nightly
 * retry — self-healing, never silent loss.
 */
/**
 * Convert a lease-lost abort into the lease-full requeue vocabulary. When
 * the per-turn permit heartbeat discovers its lease row vanished, it aborts
 * the in-flight provider call; the surfacing AbortError is a SCHEDULING
 * condition (slot re-admitted elsewhere), not a job failure — rethrow as
 * RateLeaseUnavailableError so the worker / inline drain requeue WITHOUT
 * burning an attempt.
 */
async function runLoopConvertingLeaseLoss<T>(
  run: () => Promise<T>,
  wasLeaseLost: () => boolean,
  leaseKey: string,
  maxConcurrent: number,
): Promise<T> {
  try {
    return await run();
  } catch (e) {
    if (wasLeaseLost()) {
      throw new RateLeaseUnavailableError(leaseKey, maxConcurrent, maxConcurrent);
    }
    // Same terminal classification the legacy raw-SDK path applies below
    // (see isPromptTooLongError's call site): a 400 "prompt is too long" is
    // unrecoverable — retrying with the same prompt will always fail the
    // same way. `e` here is already normalizeAIError()-wrapped (thrown by
    // gateway.chat()'s catch boundary), which copies only the OUTER message
    // onto the new error and stores the raw provider error on `.cause` —
    // isPromptTooLongError() walks that cause chain so the SDK's inner
    // `.error.message` shape (Anthropic's actual wire shape) still matches
    // post-wrap. Without this, a gateway-native subagent job (required for
    // any non-Anthropic model) retries a prompt-too-long condition like any
    // other transient failure up to max_stalled instead of fast-failing —
    // the exact dream-cycle queue-clog class the legacy-path fix was built
    // to prevent, just on the newer path.
    // Single walk: extractPromptTooLongDetail is non-null exactly when
    // isPromptTooLongError matches (both wrap the same matcher). The detail is
    // the matched provider text ("prompt is too long: N tokens > max"), not
    // `e.message` — post-normalizeAIError that is only the generic outer
    // wrapper; the useful token counts live on `.cause`, same as the match.
    const detail = extractPromptTooLongDetail(e);
    if (detail !== null) throw new UnrecoverableError(`prompt_too_long: ${detail}`);
    throw e;
  }
}

/** The legacy path's client: #2048 key (env, then config; an embedded engine's own key and endpoint, in its scope), made again when the key changes; #5137 scrubbed errors. */
export function legacyMessagesClient(engine: BrainEngine, make?: () => Anthropic): MessagesClient {
  let messages: MessagesClient | undefined, madeWith: string | undefined;
  return { async create(params, opts) {
    const options = make ? undefined : withEngineScope(engine, anthropicClientOptions), env = { ANTHROPIC_API_KEY: options?.apiKey };
    if (!options?.apiKey && !make && savedKeyStopped('ANTHROPIC_API_KEY')) throw new AIConfigError(`Anthropic chat requires ANTHROPIC_API_KEY.${savedKeyNote('ANTHROPIC_API_KEY')}`);
    if (!messages || JSON.stringify(options) !== madeWith) { madeWith = JSON.stringify(options); messages = (make ? make() : new Anthropic(options)).messages; }
    try { return await messages.create(params, opts); } catch (err) {
      if (err instanceof Error) for (const field of ['message', 'stack'] as const) err[field] = redactProviderKeys(err[field] ?? '', env);
      if (err && typeof err === 'object' && 'error' in err) (err as { error: unknown }).error = JSON.parse(redactProviderKeys(JSON.stringify((err as { error: unknown }).error) ?? 'null', env));
      throw err;
    }
  } };
}

export function makeSubagentHandler(deps: SubagentDeps) {
  const engine = deps.engine;
  // sdk.messages IS the MessagesClient-shaped object. The v0.16.0 bug was
  // casting new Anthropic() (top level) to MessagesClient, but .create()
  // lives at sdk.messages.create. Assigning sdk.messages directly gets the
  // right object; JS method-call semantics preserve `this` at the call
  // site (subagent.ts invokes client.create(...) with client === sdk.messages).
  const client: MessagesClient = deps.client ?? legacyMessagesClient(engine, deps.makeAnthropic);
  const config = deps.config ?? loadConfig() ?? ({ engine: 'postgres' } as GBrainConfig);
  const rateLeaseKey = deps.rateLeaseKey ?? DEFAULT_RATE_KEY;
  const maxConcurrent = deps.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
  const leaseTtlMs = deps.leaseTtlMs ?? DEFAULT_LEASE_TTL_MS;

  return async function subagentHandler(ctx: MinionJobContext): Promise<SubagentResult> {
    const dataForAccounting = (ctx.data ?? {}) as unknown as SubagentHandlerData;
    // #4217: every subagent job gets structural write accounting merged into
    // its result; jobs submitted with require_writes (dream synthesize /
    // patterns fan-out) FAIL when every attempted put_page write failed —
    // "the turn finished" must never masquerade as "the work succeeded".
    const modeState: {
      fallbackReason?: OneshotFallbackReason;
      oneshotTokens?: { in: number; out: number; cache_read: number; cache_create: number };
    } = {};
    const submitted = snapshotFromJob(ctx.data);
    const inner = await withDelegatedSpend(engine, submitted, ctx.id, () => subagentHandlerInner({ ...ctx, ...subagentRefreshHold(engine, ctx) }, modeState));
    // #4216: stamp which execution path produced the result. Jobs with no
    // `mode` field keep the legacy result shape (REGRESSION pin).
    // Honesty rule: 'agentic_fallback' is stamped ONLY when the oneshot
    // attempt actually ran and returned a fallback reason this invocation. A
    // replayed already-successful oneshot job (messages persisted, outcome
    // write lost) re-enters via the loop replay path with no marker — leaving
    // synth_mode_used unset there is honest 'unknown/replay', never a fake
    // fallback in phase telemetry.
    const stamped: SubagentResult = dataForAccounting.mode === 'oneshot' && inner.synth_mode_used !== 'oneshot' && modeState.fallbackReason
      ? {
          ...inner,
          synth_mode_used: 'agentic_fallback',
          fallback_reason: modeState.fallbackReason,
          // The PAID oneshot attempt is part of this job's real cost/turn
          // count — fold it into the rollup instead of silently dropping a
          // full model call from details.synthesis math.
          ...(modeState.oneshotTokens
            ? {
                turns_count: inner.turns_count + 1,
                tokens: {
                  in: inner.tokens.in + modeState.oneshotTokens.in,
                  out: inner.tokens.out + modeState.oneshotTokens.out,
                  cache_read: inner.tokens.cache_read + modeState.oneshotTokens.cache_read,
                  cache_create: inner.tokens.cache_create + modeState.oneshotTokens.cache_create,
                },
              }
            : {}),
        }
      : dataForAccounting.mode === 'agentic' && !inner.synth_mode_used
        ? { ...inner, synth_mode_used: 'agentic' }
        : inner;
    return finalizeWriteAccounting(engine, ctx.id, stamped, {
      requireWrites: dataForAccounting.require_writes === true, allowCleanZeroWrites: dataForAccounting.allow_clean_zero_writes === true,
      // OV-4: a successful oneshot job's verdict is scoped to its own
      // invocation family; a fallback wrote through the loop (no oneshot
      // rows exist — validation precedes all writes), so job-wide is exact.
      ...(stamped.synth_mode_used === 'oneshot' ? { scopeToolUseIdPrefix: ONESHOT_TOOL_USE_ID_PREFIX } : {}),
    });
  };

  async function subagentHandlerInner(
    ctx: SubagentJobContext,
    modeState: {
    fallbackReason?: OneshotFallbackReason;
    oneshotTokens?: { in: number; out: number; cache_read: number; cache_create: number };
  } = {},
  ): Promise<SubagentResult> {
    const data = { ...(ctx.data ?? {}) } as unknown as SubagentHandlerData;
    const submitted = snapshotFromJob(ctx.data);
    await applyDelegatedData(engine, submitted, ctx.id, data);
    if (!data.prompt || typeof data.prompt !== 'string') throw new Error('subagent job data.prompt is required (string)');
    if (!submitted) await (await import('../../cycle/synthesize-source-routing.ts')).refuseChangedSessionSource(engine, data); // #7850

    // v0.38 (S1.5 + S1.7) — capability-based gate replaces the v0.31.12
    // Anthropic-only check. The handler now routes between two paths:
    //   1. Gateway path (gateway.toolLoop, provider-agnostic) — opt in via
    //      `gbrain config set agent.use_gateway_loop true`
    //   2. Legacy Anthropic-direct path (existing code below)
    // Default is the legacy path so v0.38 patch releases ship the same
    // behavior as v0.37. Users dogfood the gateway path by flipping the flag.
    //
    const model = data.model
      ?? await resolveModel(engine, {
        tier: 'subagent',
        configKey: 'models.subagent',
        fallback: TIER_DEFAULTS.subagent,
      });

    // Refuse-at-handler-entry on the FINAL resolved model, not just an
    // explicit data.model: `models.subagent` config resolves through
    // resolveModel's explicit-key branch, which does NOT run
    // enforceSubagentCapable's silent fallback (only the inherited
    // models.default / tier / env branches do). An explicitly chosen
    // loop-incapable model must be refused loudly here rather than silently
    // run a loop that can't dispatch tools or can't reconcile on replay.
    // The queue.ts gate already catches explicit data.model at submit; this
    // check additionally covers config-resolved models, direct `gbrain agent
    // run` invocations, and any path that bypasses the queue's check.
    //
    // Exception (#1151 precedent): a replayed job whose last persisted
    // message is a terminal assistant turn (no tool_use blocks) needs NO
    // further provider call — the path-specific replay logic below returns
    // the already-committed result. Don't let a capability refusal (e.g.
    // config repointed to a loop-incapable model between submit and replay)
    // dead-letter completed work.
    {
      const lastRows = await engine.executeRaw<{ role: string; content_blocks: unknown }>(
        `SELECT role, content_blocks FROM subagent_messages
          WHERE job_id = $1 ORDER BY message_idx DESC LIMIT 1`,
        [ctx.id],
      );
      const lastRow = lastRows[0];
      const lastBlocks = lastRow
        ? (typeof lastRow.content_blocks === 'string'
            ? JSON.parse(lastRow.content_blocks)
            : lastRow.content_blocks) as Array<{ type?: string; text?: unknown }>
        : null;
      // Terminal = assistant turn with NO pending tool dispatch in EITHER
      // block vocabulary (legacy Anthropic `tool_use`, gateway `tool-call`)
      // AND actual text — stricter than the replay rule (#6448: an empty
      // tail replays as 'error' with no provider call), because an empty
      // tail holds no completed work for this exception to protect.
      const persistedDoomStop = lastRow?.role === 'user' && Array.isArray(lastBlocks) ? lastBlocks.find(isDoomLoopStopBlock) : undefined;
      if (persistedDoomStop) return buildPersistedDoomLoopResult(engine, ctx.id, persistedDoomStop);
      const alreadyTerminal = lastRow?.role === 'assistant'
        && Array.isArray(lastBlocks)
        && !lastBlocks.some(b => b?.type === 'tool_use' || b?.type === 'tool-call')
        && lastBlocks.some(b => b?.type === 'text' && typeof b.text === 'string' && b.text.trim() !== '');
      const modelSource = data.model ? 'data.model' : 'the resolved subagent model config';
      // A BARE Anthropic id (`claude-sonnet-4-6`, no `provider:` prefix) is a
      // supported value everywhere else: isAnthropicProvider() has an explicit
      // bare-`claude-` branch, the legacy path strips the prefix before calling
      // the Messages API, and this handler's own DEFAULT_MODEL is bare.
      // classifyCapabilities() resolves through the recipe registry, which
      // requires an explicit provider, so classifying the raw value would
      // report `unknown` and refuse a working config. Normalize first — the
      // dream cycle does the same before queueing children
      // (src/core/cycle/synthesize.ts). Narrow on purpose: only bare ids that
      // isAnthropicProvider() recognizes are normalized, so a bare
      // non-Anthropic id still classifies as `unknown` and is still refused.
      const modelForVerdict = splitProviderModelId(model).provider === null && isAnthropicProvider(model)
        ? normalizeModelId(model)
        : model;
      const verdict = alreadyTerminal ? 'ok' : classifyCapabilities(modelForVerdict);
      if (verdict === 'unusable:no_tools') {
        throw new Error(
          `subagent job rejected: ${modelSource} "${model}" lacks native tool calling. ` +
          `The subagent loop dispatches brain ops via tool calls — without tool support the loop has no way to run.`,
        );
      }
      if (verdict === 'unusable:no_subagent_loop') {
        throw new Error(
          `subagent job rejected: ${modelSource} "${model}" comes from a provider whose recipe declares ` +
          `supports_subagent_loop: false — its tool_call_ids are not stable enough across crashes/replays ` +
          `to drive the subagent loop.`,
        );
      }
      if (verdict === 'unknown') {
        throw new Error(
          `subagent job rejected: ${modelSource} "${model}" references an unknown provider. ` +
          `Use format provider:model where provider matches a recipe in src/core/ai/recipes/.`,
        );
      }
    }
    const maxTurns = data.max_turns ?? DEFAULT_MAX_TURNS;
    // #2778: per-turn output cap — data.max_tokens → config → model-aware
    // default (#4087/CDX-6: thinking-by-default Claude 5 models get 32k so the
    // 8192 handler default stops masking the gateway's own headroom; explicit
    // per-job/config values always win).
    const maxOutputTokens = resolveMaxOutputTokens(
      data.max_tokens,
      await engine.getConfig('agent.max_output_tokens').catch(() => null),
      model,
    );
    const turnTimeoutMs = resolveChatPerTurnTimeoutMs(await engine.getConfig('ai.chat.per_turn_timeout_ms').catch(() => null));
    // v0.41 Approach C: systemPrompt is now built AFTER toolDefs (a few
    // lines below) so the renderer can splice a tool-usage preamble
    // listing each available tool's usage_hint. The renderer is
    // deterministic so the Anthropic prompt-cache marker on the system
    // block stays a hit across turns.

    // v0.38 S1.10 — feature flag for the gateway-native tool loop. When ON,
    // route ALL subagent jobs through gateway.toolLoop() (works for every
    // provider in src/core/ai/recipes/). When OFF, route through the legacy
    // Anthropic-direct path AND refuse non-Anthropic models loudly.
    const useGatewayLoopRaw = await engine.getConfig('agent.use_gateway_loop').catch(() => null);
    // #2753: share the doctor's truthiness set. Before this, the doctor accepted
    // yes/on but the worker did not, so `config set ... yes` reported healthy
    // here and still refused the job below.
    // OpenRouter routes are not `isAnthropicProvider` (the Messages SDK
    // cannot speak OR). Auto-enable the gateway loop for the OR families
    // that have a live abort/retry pin (anthropic/, deepseek/) so the legacy
    // pin does not refuse them when the flag is off.
    const useGatewayLoop = isConfigTruthy(useGatewayLoopRaw) || isOpenRouterSubagentFamily(model) || await hasGatewayTurns(engine, ctx.id);
    if (!useGatewayLoop && !isAnthropicProvider(model)) {
      throw new Error(
        `subagent job: resolved model "${model}" is non-Anthropic but agent.use_gateway_loop is not enabled. ` +
        `Enable the gateway-native loop to run on this provider: ` +
        `\`gbrain config set agent.use_gateway_loop true\`. ` +
        `Or use an Anthropic model (e.g. anthropic:claude-sonnet-4-6).`,
      );
    }

    // Build the tool registry bound to THIS job as the owning subagent.
    // brain_id (per-call brain override; children inherit parent's unless
    // they set their own) and allowed_slug_prefixes (v0.23 trusted-workspace
    // allow-list — flows through buildBrainTools → the put_page schema
    // description AND the OperationContext, so the model's tool schema and
    // the server-side check stay in sync).
    const registry = deps.toolRegistry ?? buildBrainTools({
      subagentId: ctx.id,
      engine,
      config,
      brainId: data.brain_id,
      allowedSlugPrefixes: data.allowed_slug_prefixes,
      // #1586: cycle-resolved source scope for tool-call OperationContexts.
      sourceId: data.source_id, readBudgetBytes: data.read_budget_bytes, stageWrites: data.stage_writes === true && !submitted, ...privateMarkRule(data, submitted), refuseDuringRefresh: ctx.deferForRefresh !== undefined, // GBRA-60: trusted local jobs only
    });
    const selectedTools = selectAllowedTools(registry, data.allowed_tools);
    const guardTools = (tools: ToolDef[], deferEmbeds = false) => guardDelegatedTools(engine, config, submitted, ctx.id, tools, deps.toolRegistry !== undefined, deferEmbeds);
    const toolDefs = guardTools(selectedTools);

    // v0.41 Approach C: render the final system prompt now that toolDefs
    // is known. Splices a deterministic tool-usage preamble listing each
    // tool's usage_hint. Caller can opt out via data.system_no_tool_preamble.
    const systemPrompt = buildSystemPrompt(toolDefs, data.system, {
      no_tool_preamble: data.system_no_tool_preamble,
    });

    logSubagentSubmission({
      caller: 'worker',
      remote: true,
      job_id: ctx.id,
      model,
      tools_count: toolDefs.length,
      allowed_tools: toolDefs.map(t => t.name),
    });

    // OV-10: provider-derived lease key. Anthropic-family models keep the
    // legacy 'anthropic:messages' bucket (one shared ceiling per API, not
    // one per code path); everything else gets its own recipe bucket.
    const recipeId = recipeIdFromModel(model);
    const gatewayLeaseKey = deps.rateLeaseKey
      ?? (recipeId === 'anthropic' ? DEFAULT_RATE_KEY : `${recipeId}:chat`);

    // ── #4216 oneshot dispatch ──────────────────────────────
    // Runs ONLY on a fresh job (CDX-2: zero persisted messages — any prior
    // rows mean a crash-replay that the path-specific replay logic below must
    // own; the ledger-first recovery inside the runner covers post-write
    // crashes because a successful attempt persists its transcript LAST).
    if (data.mode === 'oneshot') {
      const freshRows = await engine.executeRaw<{ n: number }>(
        `SELECT count(*)::int AS n FROM subagent_messages WHERE job_id = $1`,
        [ctx.id],
      );
      let dispatchOneshot = (freshRows[0]?.n ?? 0) === 0;
      if (!dispatchOneshot) {
        // Transcript persistence is two INSERTs; a crash between them leaves
        // messages WITHOUT a terminal assistant row, and the loop replay
        // below would re-call a nondeterministic model with the oneshot
        // pages ALREADY WRITTEN (near-duplicate pages under the same hash
        // suffix). Oneshot ledger rows exist only after full validation on
        // the oneshot path, so their presence routes to the runner's
        // idempotent ledger-first recovery instead of the loop.
        const ledger = await engine.executeRaw<{ n: number }>(
          `SELECT count(*)::int AS n FROM (
             SELECT 1 FROM subagent_tool_executions
              WHERE job_id = $1 AND tool_use_id LIKE $2 LIMIT 1) t`,
          [ctx.id, `${ONESHOT_TOOL_USE_ID_PREFIX}%`],
        );
        dispatchOneshot = (ledger[0]?.n ?? 0) > 0;
      }
      if (dispatchOneshot) {
        // Rebuild put_page with deferEmbeds so the embed network call leaves
        // the model path (the standing embed machinery backfills).
        const oneshotToolOpts = {
          subagentId: ctx.id,
          engine,
          config,
          brainId: data.brain_id,
          allowedSlugPrefixes: data.allowed_slug_prefixes,
          sourceId: data.source_id,
          deferEmbeds: true, readBudgetBytes: data.read_budget_bytes, ...privateMarkRule(data, submitted), refuseDuringRefresh: ctx.deferForRefresh !== undefined,
        };
        const oneshotRegistry = deps.toolRegistry ?? buildBrainTools(oneshotToolOpts);
        // Honor allowed_tools EXACTLY like the loop registry — a submitter
        // that scoped its job read-only must not gain write capability by
        // setting mode: oneshot (put_page filtered out → no_put_page_tool
        // fallback → the equally-filtered loop).
        const oneshotSelectedTools = selectAllowedTools(oneshotRegistry, data.allowed_tools);
        const oneshotTools = guardTools(oneshotSelectedTools, true);
        const outcome = await runSubagentOneshot({
          engine,
          ctx,
          data,
          model,
          maxOutputTokens,
          turnTimeoutMs,
          putPageTool: oneshotTools.find(t => t.name === 'brain_put_page'),
          putPagesTool: data.dream_output && !submitted && !deps.toolRegistry && oneshotTools.some(t => t.name === 'brain_put_page') ? buildBrainPutPagesTool(oneshotToolOpts) : undefined,
          leaseKey: gatewayLeaseKey,
          maxConcurrent,
          leaseTtlMs,
          _chat: deps._chat ? opts => invokeAI(chatInvocation('subagent_oneshot', normalizeModelId(model), maxOutputTokens, opts),
            () => deps._chat!(opts), sdkInvocationUsage) : undefined,
        });
        if (outcome.kind === 'done') return outcome.result;
        if ((await loadPriorTools(engine, ctx.id)).some(r => r.tool_use_id.startsWith('oneshot-'))) throw new Error(`concurrent oneshot plan already banked for job ${ctx.id}; reload and retry`);
        modeState.fallbackReason = outcome.reason;
        if (outcome.tokens) modeState.oneshotTokens = outcome.tokens;
        logSubagentHeartbeat({ job_id: ctx.id, event: 'oneshot_fallback', turn_idx: 0, reason: outcome.reason, mode: 'oneshot' });
      }
    }

    const isRemoteJob = submitted !== null
      || typeof (ctx.data as Record<string, unknown> | undefined)?.__owner_client_id === 'string';

    // v0.38 S1.5 — gateway path. Route here when the feature flag is on.
    if (useGatewayLoop) {
      return await runSubagentViaGateway({
        engine,
        ctx,
        data,
        model,
        systemPrompt,
        toolDefs,
        maxTurns,
        maxOutputTokens,
        turnTimeoutMs,
        leaseKey: gatewayLeaseKey,
        maxConcurrent,
        leaseTtlMs,
        isRemoteJob,
      });
    }

    // ── Load prior state (replay) — tools BEFORE messages (reverse D11 write order) ──
    const priorTools = await loadPriorTools(engine, ctx.id);
    const priorMessages = await loadPriorMessages(engine, ctx.id);

    // Token rollup.
    const tokenTotals = { in: 0, out: 0, cache_read: 0, cache_create: 0 };
    for (const m of priorMessages) {
      if (m.tokens_in) tokenTotals.in += m.tokens_in;
      if (m.tokens_out) tokenTotals.out += m.tokens_out;
      if (m.tokens_cache_read) tokenTotals.cache_read += m.tokens_cache_read;
      if (m.tokens_cache_create) tokenTotals.cache_create += m.tokens_cache_create;
    }

    // Count assistant messages already persisted toward max_turns.
    let assistantTurns = priorMessages.filter(m => m.role === 'assistant').length;

    // Post-stop crash recovery (GST-5462): a persisted server-owned stop marker
    // on the final closing user turn terminates replay with 0 provider calls.
    const terminalDoomStop = findTerminalDoomLoopStop(priorMessages);
    if (terminalDoomStop) {
      return {
        result: '',
        turns_count: assistantTurns,
        stop_reason: 'doom_loop',
        tokens: tokenTotals,
        doom_loop: doomLoopStopToDiagnostic(terminalDoomStop),
      };
    }

    // Resolve and freeze the job's doom-loop policy (frozen snapshot on message_idx=0
    // guarantees mid-job DB config edits never alter crash-replay determinism).
    const doomLoopConfig = extractFrozenDoomLoopConfig(priorMessages)
      ?? resolveDoomLoopConfig(await loadDoomLoopDbConfig(engine), data.doom_loop, isRemoteJob);
    const doomTracker = new DoomLoopTracker(doomLoopConfig, new Set(toolDefs.map(t => t.name)));

    // Rebuild the Anthropic messages array from persisted rows, stripping server-only blocks.
    const anthroMessages: Anthropic.MessageParam[] = priorMessages.length > 0
      ? priorMessages.map(m => ({ role: m.role, content: sanitizeAnthropicContentBlocks(m.content_blocks) as any }))
      : [{ role: 'user', content: data.prompt }];

    // If we had no prior messages, persist the seed user message + frozen doom-loop snapshot.
    let nextMessageIdx = priorMessages.length;
    if (priorMessages.length === 0) {
      await persistMessage(engine, ctx.id, {
        message_idx: 0,
        role: 'user',
        content_blocks: [{ type: 'text', text: data.prompt }, makeDoomLoopConfigBlock(doomLoopConfig)] as ContentBlock[],
        tokens_in: null,
        tokens_out: null,
        tokens_cache_read: null,
        tokens_cache_create: null,
        model: null,
      });
      nextMessageIdx = 1;
    }

    // ── Replay reconciliation ───────────────────────────────
    // v0.37.7.0 #1151: if the last persisted message is an assistant with NO
    // tool_use blocks, the prior run already reached terminal end_turn.
    const last = priorMessages[priorMessages.length - 1];
    if (last && last.role === 'assistant') {
      const pendingToolUses = last.content_blocks.filter(
        (b): b is { type: 'tool_use'; id: string; name: string; input: unknown } & Record<string, unknown> =>
          b.type === 'tool_use',
      );
      if (pendingToolUses.length === 0) {
        const finalText = last.content_blocks
          .filter((b): b is { type: 'text'; text: string } & Record<string, unknown> =>
            b.type === 'text' && typeof (b as { text?: unknown }).text === 'string',
          )
          .map(b => b.text)
          .join('\n');
        return {
          result: finalText,
          turns_count: assistantTurns,
          stop_reason: replayTerminalStopReason(last.tokens_out, maxOutputTokens, finalText),
          tokens: tokenTotals,
        };
      }
    }

    const replay = await reconcileDirectReplay({
      engine,
      ctx,
      priorMessages,
      priorTools,
      toolDefs,
      tracker: doomTracker,
      nextMessageIdx,
    });
    nextMessageIdx = replay.nextMessageIdx;
    if (replay.synthesizedUserBlocks) {
      anthroMessages.push({ role: 'user', content: replay.synthesizedUserBlocks as any });
    }
    if (replay.doomLoopStop) {
      return {
        result: '',
        turns_count: assistantTurns,
        stop_reason: 'doom_loop',
        tokens: tokenTotals,
        doom_loop: doomLoopStopToDiagnostic(replay.doomLoopStop),
      };
    }

    // ── Main loop ───────────────────────────────────────────
    let stopReason: SubagentStopReason = 'error';
    let finalText = '';
    let doomLoopDiag: DoomLoopDiagnostic | undefined;

    while (true) {
      if (assistantTurns >= maxTurns) {
        stopReason = 'max_turns';
        break;
      }
      if (ctx.signal.aborted || ctx.shutdownSignal.aborted) {
        stopReason = 'error';
        throw new Error('subagent aborted before turn');
      }

      // 1. Acquire rate lease for the outbound call.
      //
      // A1 ORDERING (v0.37.x budget cathedral):
      //
      //   +----------------------------------+
      //   | gateway.chat() inside subagent   |
      //   +-----+----------------------------+
      //         |
      //   1. getCurrentBudgetTracker()?.reserve(...)
      //         |  (runs via the gateway's AsyncLocalStorage scope,
      //         |   set by the upstream caller of the subagent.
      //         |   On BudgetExhausted: throw BEFORE we touch the lease.)
      //         v
      //   2. acquireLease(...)  <-- the line below
      //         |  (only attempted if the budget gate passed)
      //         v
      //   3. provider HTTP call
      //         |
      //         v
      //   4. tracker.record(actual usage)
      //
      // The handler body intentionally does NOT thread `BudgetTracker`
      // explicitly. Gateway-layer composition (TX5) handles it. The
      // ordering is load-bearing: a budget throw must NOT consume a
      // lease slot, because the lease is the rate-limit pacer for the
      // entire fleet.
      await ctx.deferWhileRefreshing?.();
      const lease = await acquireLease(engine, rateLeaseKey, ctx.id, maxConcurrent, { ttlMs: leaseTtlMs });
      if (!lease.acquired) {
        // No slots — treat as a renewable error so the worker re-claims
        // the job later. Don't fail terminally.
        throw new RateLeaseUnavailableError(rateLeaseKey, lease.activeCount, lease.maxConcurrent);
      }

      let assistantMsg: Anthropic.Message;
      const turnIdx = assistantTurns;
      const t0 = Date.now();
      logSubagentHeartbeat({ job_id: ctx.id, event: 'llm_call_started', turn_idx: turnIdx });

      // Heartbeat the lease at ttl/3: pre-wave the initial TTL covered every
      // request, but CDX-6 raised thinking-model turns to 32k output tokens
      // and a single call can now outlive 120s — a pruned live lease gets
      // back-filled past maxConcurrent.
      const leaseLost = new AbortController();
      let leaseLostMidCall = false;
      let renewInFlight = false;
      const leaseRenewTimer = setInterval(() => {
        // Single-flight (R3-2): a stalled renewal during a pooler outage must
        // not stack — N children x overlapping renewals would exhaust the
        // pool that lock renewal and job recording also need.
        if (renewInFlight) return;
        renewInFlight = true;
        void renewLeaseWithBackoff(engine, lease.leaseId!, leaseTtlMs)
          .then((ok) => {
            if (!ok) {
              // Row pruned/stolen — the slot is already re-admitted. Abort
              // the in-flight call (renewLeaseWithBackoff contract) instead
              // of running above maxConcurrent; converted below to a
              // lease-full requeue (no attempt burn).
              leaseLostMidCall = true;
              leaseLost.abort();
            }
          })
          .catch(() => { /* next tick retries */ })
          .finally(() => { renewInFlight = false; });
      }, Math.max(5_000, Math.floor(leaseTtlMs / 3)));
      (leaseRenewTimer as unknown as { unref?: () => void }).unref?.();
      try {
        // --- Patch B (borrow-ahead, hand-authored): rolling conversation prompt-cache ---
        // Direct path marks cache_control only on static system(485)+last-tool(498) ~5.2K;
        // the growing anthroMessages conversation is re-billed every turn (6/18 v0.42.51
        // regression). Anthropic caches up to the last cache_control block, so mark the last
        // content block of the last message and keep the 4-breakpoint API limit
        // (system + last-tool + 2 rolling = 4).
        //
        // Two rolling markers, not one: Anthropic's automatic cache lookup only walks
        // back up to 20 content blocks from a breakpoint to find a prior cached prefix
        // (see prompt-caching docs, "20-block lookback window"). A turn that adds more
        // than 20 blocks since the last marker (e.g. a large parallel tool_use/tool_result
        // round) would make a freshly-placed single marker miss the previous cache
        // entirely. Keeping the immediately-preceding rolling marker in place — and only
        // evicting anything older than that — guarantees at least that marker's prefix is
        // still a valid, already-written cache read even when this turn's new marker's
        // lookback comes up empty.
        if (anthroMessages.length > 0) {
          const markerIndices: number[] = [];
          for (let i = 0; i < anthroMessages.length; i++) {
            const m = anthroMessages[i] as any;
            if (Array.isArray(m.content)) {
              for (const b of m.content) {
                if (b && typeof b === 'object' && 'cache_control' in b) {
                  markerIndices.push(i);
                  break;
                }
              }
            }
          }
          const keepIdx = markerIndices.length > 0 ? markerIndices[markerIndices.length - 1] : -1;
          for (const i of markerIndices) {
            if (i === keepIdx) continue;
            const m = anthroMessages[i] as any;
            for (const b of m.content) {
              if (b && typeof b === 'object' && 'cache_control' in b) delete b.cache_control;
            }
          }
          const lastMsg = anthroMessages[anthroMessages.length - 1] as any;
          // A fresh job's seed message has string content (see the
          // `[{ role: 'user', content: data.prompt }]` init above), which
          // the array-only check below would silently skip — leaving the
          // very first call, and thus the common single-tool round-trip,
          // with no rolling breakpoint at all. Normalize to a one-block
          // array first so it gets the marker like every later turn.
          if (typeof lastMsg.content === 'string') {
            lastMsg.content = [{ type: 'text', text: lastMsg.content }];
          }
          if (Array.isArray(lastMsg.content) && lastMsg.content.length > 0) {
            const lastBlock = lastMsg.content[lastMsg.content.length - 1];
            if (lastBlock && typeof lastBlock === 'object') {
              lastBlock.cache_control = { type: 'ephemeral' };
            }
          }
        }
        // --- end Patch B ---
        const params: Anthropic.MessageCreateParamsNonStreaming = {
          // v0.41 Bug 3: strip `provider:` prefix at the SDK call site only.
          // `model` stays qualified everywhere else (persistence, recipe
          // lookup at recipeIdFromModel(), capability gate).
          model: stripProviderPrefix(model),
          max_tokens: maxOutputTokens,
          system: [
            { type: 'text', text: systemPrompt, cache_control: { type: 'ephemeral' } },
          ] as any,
          messages: anthroMessages,
          ...(toolDefs.length > 0
            ? {
                tools: toolDefs.map((t, i) => {
                  const def: any = {
                    name: t.name,
                    description: t.description,
                    input_schema: t.input_schema,
                  };
                  // Cache only the last tool def — Anthropic treats cache_control
                  // as "cache everything up to and including this block".
                  if (i === toolDefs.length - 1) def.cache_control = { type: 'ephemeral' };
                  return def;
                }),
              }
            : {}),
        };

        const combinedSignal = mergeSignals(mergeSignals(ctx.signal, ctx.shutdownSignal), leaseLost.signal);
        assistantMsg = await invokeAI({ ...chatInvocation('subagent_legacy', normalizeModelId(model), maxOutputTokens, params), cacheWriteTtl: '5m' },
          () => client.create(params, { signal: combinedSignal, ...(hasAIInvocationGuard() ? { maxRetries: 0 } : {}) }), sdkInvocationUsage);
      } catch (err) {
        // Release lease eagerly on error so we don't starve capacity.
        clearInterval(leaseRenewTimer);
        await releaseLease(engine, lease.leaseId!).catch(() => {});
        if (leaseLostMidCall) {
          throw new RateLeaseUnavailableError(rateLeaseKey, maxConcurrent, maxConcurrent);
        }
        // Terminal classification: a 400 "prompt is too long" from Anthropic
        // is unrecoverable — retrying with the same prompt will always fail.
        // Convert to UnrecoverableError so the worker routes the job
        // straight to `dead`, bypassing max_stalled retries (the v0.30.x
        // dream-cycle queue-clog the chunking work was built to prevent).
        if (isPromptTooLongError(err)) {
          const origMsg = err instanceof Error ? err.message : String(err);
          throw new UnrecoverableError(`prompt_too_long: ${origMsg}`);
        }
        throw err;
      }

      // 2. Release lease as soon as the call returns. Tool execution runs
      //    outside the lease — tool calls use their own capacity.
      clearInterval(leaseRenewTimer);
      await releaseLease(engine, lease.leaseId!).catch(() => {});

      const ms = Date.now() - t0;
      const inTokens = assistantMsg.usage?.input_tokens ?? 0;
      const outTokens = assistantMsg.usage?.output_tokens ?? 0;
      const cacheRead = (assistantMsg.usage as any)?.cache_read_input_tokens ?? 0;
      const cacheCreate = (assistantMsg.usage as any)?.cache_creation_input_tokens ?? 0;

      tokenTotals.in += inTokens;
      tokenTotals.out += outTokens;
      tokenTotals.cache_read += cacheRead;
      tokenTotals.cache_create += cacheCreate;

      logSubagentHeartbeat({
        job_id: ctx.id,
        event: 'llm_call_completed',
        turn_idx: turnIdx,
        ms_elapsed: ms,
        tokens: { in: inTokens, out: outTokens, cache_read: cacheRead, cache_create: cacheCreate },
      });

      // Update job-level token rollup (best-effort; may throw if lock lost).
      await ctx.updateTokens({
        input: inTokens,
        output: outTokens,
        cache_read: cacheRead,
      });

      const blocks = assistantMsg.content as ContentBlock[];

      // 3. Persist the assistant message BEFORE tool dispatch so replay
      //    sees a consistent state.
      const assistantIdx = nextMessageIdx++;
      await persistMessage(engine, ctx.id, {
        message_idx: assistantIdx,
        role: 'assistant',
        content_blocks: blocks,
        tokens_in: inTokens,
        tokens_out: outTokens,
        tokens_cache_read: cacheRead,
        tokens_cache_create: cacheCreate,
        model,
      });
      anthroMessages.push({ role: 'assistant', content: blocks as any });
      assistantTurns++;

      // 4. Collect tool_use blocks. If none, we're done.
      const toolUses = blocks.filter(
        (b): b is { type: 'tool_use'; id: string; name: string; input: unknown } & Record<string, unknown> =>
          b.type === 'tool_use',
      );
      if (toolUses.length === 0) {
        // Concatenate text blocks as the final answer.
        finalText = blocks
          .filter(b => b.type === 'text' && typeof b.text === 'string')
          .map(b => b.text as string)
          .join('\n');
        // #2778: an output-cap hit is NOT end_turn — the text (and possibly a
        // dropped trailing tool_use block) is truncated. #6448: a refusal is
        // 'refusal' and an empty body on a clean stop is 'error', never a
        // silently reported clean end_turn.
        stopReason = directStopReason(assistantMsg.stop_reason, finalText);
        break;
      }

      // 5. Dispatch each tool_use with two-phase persist + doom-loop tracking.
      const { toolResults, stopBlock } = await dispatchDirectToolRound({
        engine,
        ctx,
        assistantIdx,
        turnIdx,
        toolUses,
        toolDefs,
        execIndex: buildPersistedExecIndex([]),
        tracker: doomTracker,
        emitToolHeartbeats: true,
      });

      // #2778: a max_tokens stop with tool_use blocks means the API dropped an
      // incomplete trailing block. Tell the model unless we are already stopping.
      if (!stopBlock && assistantMsg.stop_reason === 'max_tokens') {
        toolResults.push({
          type: 'text',
          text: `[system] Your previous response hit the ${maxOutputTokens}-token output cap and was truncated; ` +
            `any tool call cut off by the cap was DROPPED and did not execute. Re-issue it, splitting large content if needed.`,
        } as ContentBlock);
        logSubagentHeartbeat({
          job_id: ctx.id,
          event: 'llm_call_completed',
          turn_idx: turnIdx,
          error: `stop_reason=max_tokens at cap ${maxOutputTokens}; truncation note injected`,
        });
      }

      // 6. Persist closing user turn (with server-owned stop marker when triggered).
      const userIdx = nextMessageIdx++;
      const persistedUserBlocks: ContentBlock[] = [
        ...toolResults,
        ...(stopBlock ? [stopBlock as unknown as ContentBlock] : []),
      ];
      await persistMessage(engine, ctx.id, {
        message_idx: userIdx,
        role: 'user',
        content_blocks: persistedUserBlocks,
        tokens_in: null,
        tokens_out: null,
        tokens_cache_read: null,
        tokens_cache_create: null,
        model: null,
      });
      anthroMessages.push({ role: 'user', content: toolResults as any });

      if (stopBlock) {
        stopReason = 'doom_loop';
        doomLoopDiag = doomLoopStopToDiagnostic(stopBlock);
        break;
      }
    }

    return {
      result: finalText,
      turns_count: assistantTurns,
      stop_reason: stopReason,
      tokens: tokenTotals,
      ...(doomLoopDiag ? { doom_loop: doomLoopDiag } : {}),
    };
  };
}

// ── v0.38 Gateway-native subagent path ──────────────────────

interface GatewayRunArgs {
  engine: BrainEngine;
  ctx: SubagentJobContext;
  data: SubagentHandlerData;
  model: string;
  systemPrompt: string;
  toolDefs: ToolDef[];
  maxTurns: number;
  /** #2778: per-turn output-token cap (resolved by resolveMaxOutputTokens). */
  maxOutputTokens: number;
  /** `ai.chat.per_turn_timeout_ms`: each turn's chat backstop (#4921). */
  turnTimeoutMs: number;
  /**
   * #4194/CDX-7 — per-turn rate-lease parameters. Pre-fix the gateway path
   * made provider calls with no lease at all (the legacy loop's acquisition
   * lives inside its own turn loop), so inline_concurrency > 1 could exceed
   * the provider ceiling. Key is provider-derived (OV-10): Anthropic models
   * share the legacy 'anthropic:messages' bucket; other providers get their
   * own '<recipeId>:chat' bucket instead of contending for Anthropic slots.
   */
  leaseKey: string;
  maxConcurrent: number;
  leaseTtlMs: number;
  isRemoteJob: boolean;
}

/**
 * v0.38 S1.5 — provider-agnostic subagent loop via `gateway.toolLoop()`.
 *
 * Adapts the existing brain-tool registry (anthropic-shaped ToolDef) to the
 * gateway's provider-neutral `ChatToolDef` + `ToolHandler` shapes, wires
 * persistence callbacks that use the v0.38 stable-ID columns (ordinal +
 * gbrain_tool_use_id from migration v81), and invokes the gateway loop.
 *
 * Replay semantics: loads prior `subagent_messages` + `subagent_tool_executions`,
 * builds a `ToolLoopReplayState` keyed by `gbrain_tool_use_id`. For pre-v81
 * legacy rows (ordinal NULL), the D5 read-time shim synthesizes a stable key
 * from `(job_id, message_idx, content_blocks index, tool_name)` so the
 * reconciler sees both shapes uniformly.
 */
async function runSubagentViaGateway(args: GatewayRunArgs): Promise<SubagentResult> {
  const { engine, ctx, data, model, systemPrompt, toolDefs, maxTurns, maxOutputTokens, turnTimeoutMs, leaseKey, maxConcurrent, leaseTtlMs, isRemoteJob } = args;

  // Map ToolDef → ChatToolDef (gateway shape). The gateway's chat() bridges
  // this to provider-specific tool definitions via the Vercel AI SDK.
  const chatTools: ChatToolDef[] = toolDefs.map(t => ({
    name: t.name,
    description: t.description,
    inputSchema: t.input_schema as Record<string, unknown>,
  }));

  // Map ToolDef → ToolHandler (gateway shape). Each handler is a thin wrapper
  // that invokes the existing brain-tool dispatch.
  const toolHandlers = new Map<string, ToolHandler>();
  // toolLoop invokes execute/failure hooks sequentially; preserve the typed
  // receipt across its string-only failure hook without settling the ledger.
  let pendingToolWrite: unknown;
  for (const t of toolDefs) {
    toolHandlers.set(t.name, {
      idempotent: t.idempotent === true,
      async execute(input: unknown, signal: AbortSignal): Promise<unknown> {
        try {
          return await awaitCommittedToolWrite({ deadlineAtMs: ctx.deadlineAtMs, signal, deferWhileRefreshing: ctx.deferWhileRefreshing, deferForRefresh: ctx.deferForRefresh }, t.name,
            () => t.execute(input, { engine, jobId: ctx.id, remote: true, signal }));
        } catch (error) {
          if (isPendingToolWrite(error)) pendingToolWrite = error;
          throw error;
        }
      },
    });
  }

  // Load prior state (tools BEFORE messages, reversing D11 write order so a
  // concurrent worker's new tool row cannot land in priorTools without its turn).
  const priorTools = await loadPriorToolsV2(engine, ctx.id);
  const priorToolsV1 = await loadPriorTools(engine, ctx.id);
  const priorMessages = await loadPriorMessages(engine, ctx.id);
  const priorToolsByStableKey = new Map<string, { status: 'pending' | 'complete' | 'failed'; output?: unknown; error?: string }>();
  for (const row of priorTools) {
    priorToolsByStableKey.set(row.stableKey, {
      status: row.status,
      output: row.output,
      error: row.error ?? undefined,
    });
  }

  // Token rollup across the prior transcript (returned as-is on the terminal
  // early-return path; the loop adds only NEW-turn usage otherwise).
  const priorTokens = { in: 0, out: 0, cache_read: 0, cache_create: 0 };
  for (const m of priorMessages) {
    if (m.tokens_in) priorTokens.in += m.tokens_in;
    if (m.tokens_out) priorTokens.out += m.tokens_out;
    if (m.tokens_cache_read) priorTokens.cache_read += m.tokens_cache_read;
    if (m.tokens_cache_create) priorTokens.cache_create += m.tokens_cache_create;
  }

  // Reconcile an unbalanced transcript from a prior crashed/resumed run. The
  // gateway loop persists each assistant turn but (pre-fix) never persisted the
  // following tool-result user turn, so a resumed job reloads assistant
  // tool-calls with no matching results — which non-Anthropic (openai-compat)
  // providers reject with AI_MissingToolResultsError, dead-lettering the job.
  // reconcileGatewayReplay heals every such dangling turn from settled tool
  // executions (mirroring the legacy Anthropic path) and reports the terminal
  // case where the prior run already reached end_turn.
  // Post-stop crash recovery (GST-5462): a persisted server-owned stop marker
  // on the final closing user turn returns immediately with 0 provider calls.
  const terminalDoomStop = findTerminalDoomLoopStop(priorMessages);
  if (terminalDoomStop) {
    return {
      result: '',
      turns_count: priorMessages.filter(m => m.role === 'assistant').length,
      stop_reason: 'doom_loop',
      tokens: priorTokens,
      doom_loop: doomLoopStopToDiagnostic(terminalDoomStop),
    };
  }

  const doomLoopConfig = extractFrozenDoomLoopConfig(priorMessages)
    ?? resolveDoomLoopConfig(await loadDoomLoopDbConfig(engine), data.doom_loop, isRemoteJob);
  const doomTracker = new DoomLoopTracker(doomLoopConfig, new Set(toolDefs.map(t => t.name)));

  const { chatMessages: priorChatMessages, nextMessageIdx: reconciledNextIdx, terminalText, doomLoopStop: reconciledStop, assistantTurns: reconciledAssistantTurns } =
    await reconcileGatewayReplay({
      engine,
      jobId: ctx.id,
      priorMessages,
      priorTools: priorToolsV1,
      toolDefs,
      signal: ctx.signal,
      jobDeadlineAtMs: ctx.deadlineAtMs,
      refreshHold: { deferWhileRefreshing: ctx.deferWhileRefreshing, deferForRefresh: ctx.deferForRefresh },
      tracker: doomTracker,
    });

  if (reconciledStop) {
    return {
      result: '',
      turns_count: reconciledAssistantTurns,
      stop_reason: 'doom_loop',
      tokens: priorTokens,
      doom_loop: doomLoopStopToDiagnostic(reconciledStop),
    };
  }

  // Terminal early-return (#1151 parity): the prior run already reached
  // end_turn. Non-Anthropic providers reject a trailing assistant "prefill",
  // so surface the persisted text and skip the loop entirely.
  if (terminalText !== null) {
    const lastAssistant = [...priorMessages].reverse().find(m => m.role === 'assistant');
    return {
      result: terminalText,
      turns_count: reconciledAssistantTurns,
      stop_reason: replayTerminalStopReason(lastAssistant?.tokens_out, maxOutputTokens, terminalText),
      tokens: priorTokens,
    };
  }

  // Initial seed message if no prior state.
  const initialMessages: ChatMessage[] = priorChatMessages.length === 0
    ? [{ role: 'user', content: data.prompt }]
    : [];

  // Persist seed user message + frozen doom-loop snapshot at idx 0 if fresh start.
  let nextMessageIdx = reconciledNextIdx;
  if (priorChatMessages.length === 0) {
    await persistMessage(engine, ctx.id, {
      message_idx: 0,
      role: 'user',
      content_blocks: [{ type: 'text', text: data.prompt }, makeDoomLoopConfigBlock(doomLoopConfig)] as ContentBlock[],
      tokens_in: null,
      tokens_out: null,
      tokens_cache_read: null,
      tokens_cache_create: null,
      model: null,
    });
    nextMessageIdx = 1;
  }

  // Capability detection drives cache_control injection.
  const verdict = classifyCapabilities(model);
  const cacheSystem = verdict === 'ok' || verdict === 'degraded:no_parallel';

  // Heartbeat bridge.
  const heartbeat = (event: string, payload: Record<string, unknown>) => {
    logSubagentHeartbeat({
      job_id: ctx.id,
      event: event as any,
      ...payload,
    } as any);
  };

  // Set by the per-turn permit heartbeat when its lease row vanished
  // mid-call (renewal returned false → in-flight request aborted). The
  // wrapper below converts the resulting abort into a lease-full requeue so
  // the job retries WITHOUT burning an attempt instead of dying on a
  // generic AbortError.
  let leaseLostDuringTurn = false;

  // Run the loop.
  const result = await runLoopConvertingLeaseLoss(
    () => gatewayToolLoop({
    model,
    system: systemPrompt,
    initialMessages,
    tools: chatTools,
    toolHandlers,
    maxTurns,
    maxTokens: maxOutputTokens,
    abortSignal: ctx.signal,
    turnTimeoutMs,
    cacheSystem,
    acquireTurnPermit: makeGatewayTurnPermit({
      engine,
      jobId: ctx.id,
      leaseKey,
      maxConcurrent,
      leaseTtlMs,
      onLeaseLost: () => { leaseLostDuringTurn = true; },
      deferWhileRefreshing: ctx.deferWhileRefreshing,
    }),
    // ALWAYS pass replayState (even on fresh runs) so the gateway loop's
    // messageIdx counter starts at `nextMessageIdx` (1 on fresh, after the
    // seed user write above). Without this, the loop defaults to messageIdx=0
    // on fresh runs and the first onAssistantTurn callback tries to write
    // role='assistant' at idx 0, colliding with the seed user message at idx 0
    // (unique constraint on (job_id, message_idx)). Pinned by
    // test/e2e/subagent-gateway-path.test.ts ("happy path 1-turn" + "write-
    // ordering invariant").
    replayState: {
      priorMessages: priorChatMessages,
      priorTools: priorToolsByStableKey,
      nextTurnIdx: priorChatMessages.filter(m => m.role === 'assistant').length,
      nextMessageIdx,
    },
    onAssistantTurn: async (turnIdx, messageIdx, blocks, usage, modelStr) => {
      // Convert ChatBlock[] back to ContentBlock-shaped JSONB for persistence.
      // Storing the gateway's provider-neutral shape is the v2 content_blocks
      // contract; the D5 shim handles legacy reads from v1 rows.
      await persistMessage(engine, ctx.id, {
        message_idx: messageIdx,
        role: 'assistant',
        content_blocks: blocks as unknown as ContentBlock[],
        tokens_in: usage.input_tokens,
        tokens_out: usage.output_tokens,
        tokens_cache_read: usage.cache_read_tokens,
        tokens_cache_create: usage.cache_creation_tokens,
        model: modelStr,
      });
      await ctx.updateTokens({
        input: usage.input_tokens,
        output: usage.output_tokens,
        cache_read: usage.cache_read_tokens,
      });
      heartbeat('llm_call_completed', { turn_idx: turnIdx, tokens: usage });
    },
    onToolCallStart: async (turnIdx, messageIdx, ordinal, toolName, input, providerToolCallId) => {
      retainToolWriteRequestId(input, ctx.id, messageIdx, ordinal, providerToolCallId, toolName);
      // #4155 + #12092: row identity is (job_id, message_idx, ordinal) — raw
      // provider ids may repeat across turns. ON CONFLICT DO NOTHING exposes
      // atomic ownership: a pre-crash row known in startup priorToolsByStableKey
      // returns its canonical gbrain_tool_use_id for replay short-circuit, while
      // any concurrent claim (e.g. a reclaiming replay worker) stops before dispatch.
      const candidateId = randomUUIDv7();
      const rows = await engine.executeRaw<{ gbrain_tool_use_id: string }>(
        `INSERT INTO subagent_tool_executions
           (job_id, message_idx, tool_use_id, tool_name, input, status, schema_version, ordinal, gbrain_tool_use_id, provider_id)
         VALUES ($1, $2, $3, $4, $5::text::jsonb, 'pending', 2, $6, $7, $8)
         ON CONFLICT (job_id, message_idx, ordinal) DO NOTHING
         RETURNING gbrain_tool_use_id::text AS gbrain_tool_use_id`,
        [ctx.id, messageIdx, providerToolCallId, toolName, JSON.stringify(input ?? null), ordinal, candidateId, recipeIdFromModel(model)],
      );
      if (rows.length === 0) {
        const prior = (await loadPriorToolsV2(engine, ctx.id)).find(r => r.message_idx === messageIdx && r.ordinal === ordinal);
        if (prior && !prior.stableKey.startsWith('legacy:') && prior.tool_name === toolName && priorToolsByStableKey.has(prior.stableKey)) {
          priorToolsByStableKey.set(prior.stableKey, { status: prior.status, output: prior.output, error: prior.error ?? undefined });
          return { gbrainToolUseId: prior.stableKey };
        }
        throw new Error(`concurrent tool execution conflict for "${toolName}" at message ${messageIdx} ordinal ${ordinal} (status=${prior?.status ?? 'unknown'}); reload and retry`);
      }
      heartbeat('tool_called', { turn_idx: turnIdx, tool_name: toolName });
      return { gbrainToolUseId: rows[0]!.gbrain_tool_use_id };
    },
    onToolCallComplete: async (gbrainToolUseId, output) => {
      await engine.executeRaw(
        `UPDATE subagent_tool_executions
           SET status = 'complete', output = $1::text::jsonb, ended_at = now()
         WHERE job_id = $3 AND gbrain_tool_use_id::text = $2 AND status <> 'complete'`,
        [JSON.stringify(output ?? null), gbrainToolUseId, ctx.id],
      );
    },
    onToolCallFailed: async (gbrainToolUseId, errorMsg) => {
      if (pendingToolWrite) throw pendingToolWrite;
      const updated = await engine.executeRaw<{ id: number }>(
        `UPDATE subagent_tool_executions
           SET status = 'failed', error = $1, ended_at = now()
         WHERE job_id = $3 AND gbrain_tool_use_id::text = $2 AND status <> 'complete'
         RETURNING id`,
        [errorMsg, gbrainToolUseId, ctx.id],
      );
      if (updated.length > 0) return { applied: true };
      const settled = (await loadPriorToolsV2(engine, ctx.id)).find(r => r.stableKey === gbrainToolUseId);
      if (settled?.status === 'complete') return { applied: false, status: 'complete', output: settled.output ?? null };
      return { applied: false, status: settled?.status ?? 'failed', error: settled?.error ?? errorMsg };
    },
    // Persist the tool-result user turn so a resume reloads a balanced
    // transcript. JSON.stringify inside persistMessage ISO-izes any Date in
    // tool output, and the value binds through $N::text::jsonb (never
    // JSON.stringify into a bare ::jsonb).
    onToolResultTurn: async (_turnIdx, messageIdx, blocks, meta) => {
      const persistedBlocks: ContentBlock[] = [
        ...(blocks as unknown as ContentBlock[]),
        ...(meta?.doomStop ? [meta.doomStop as unknown as ContentBlock] : []),
      ];
      await persistMessage(engine, ctx.id, {
        message_idx: messageIdx,
        role: 'user',
        content_blocks: persistedBlocks,
        tokens_in: null,
        tokens_out: null,
        tokens_cache_read: null,
        tokens_cache_create: null,
        model: null,
      });
    },
    doomLoop: makeGatewayDoomLoopController(ctx.id, doomTracker),
    onHeartbeat: heartbeat,
    }),
    () => leaseLostDuringTurn,
    leaseKey,
    maxConcurrent,
  );

  // Map gateway stop reason to SubagentStopReason (../subagent-stop-reason.ts).
  const stopReason: SubagentStopReason = gatewayStopReason(result.stopReason);
  const doomLoopDiag = isDoomLoopStopBlock(result.doomStop)
    ? doomLoopStopToDiagnostic(result.doomStop)
    : undefined;

  return {
    result: result.finalText,
    turns_count: result.totalTurns,
    stop_reason: stopReason,
    tokens: {
      in: priorTokens.in + result.totalUsage.input_tokens,
      out: priorTokens.out + result.totalUsage.output_tokens,
      cache_read: priorTokens.cache_read + result.totalUsage.cache_read_tokens,
      cache_create: priorTokens.cache_create + result.totalUsage.cache_creation_tokens,
    },
    ...(doomLoopDiag ? { doom_loop: doomLoopDiag } : {}),
  };
}

// reconcileGatewayReplay lives in ./subagent-replay.ts.

function recipeIdFromModel(modelString: string): string {
  const idx = modelString.indexOf(':');
  return idx > 0 ? modelString.slice(0, idx) : 'anthropic';
}

/**
 * Strip the `provider:` prefix from a model string. Returns the bare
 * model id the Anthropic Messages API expects. Idempotent on already-bare
 * strings.
 *
 *   stripProviderPrefix('anthropic:claude-sonnet-4-6') === 'claude-sonnet-4-6'
 *   stripProviderPrefix('claude-sonnet-4-6') === 'claude-sonnet-4-6'
 *
 * v0.41 Bug 3 — pre-fix, `gbrain agent run --model anthropic:claude-sonnet-4-6`
 * sent the prefixed string straight into `client.messages.create()`, which
 * Anthropic rejects with "model not found." Omitting `--model` worked because
 * `resolveModel()` returns the bare id; explicit-model users hit the bug.
 *
 * Used ONLY at the SDK call site. The wider `model` variable stays
 * qualified everywhere else (persistence, recipe lookup, capability gate)
 * because those readers want the provider info.
 */
export function stripProviderPrefix(modelString: string): string {
  const idx = modelString.indexOf(':');
  return idx > 0 ? modelString.slice(idx + 1) : modelString;
}

// adaptContentBlocksToChatBlocks and asStringIfNotObject live in ./subagent-replay.ts.

/**
 * Merge two AbortSignals into one. Fires when either source aborts. No-op
 * polyfill when AbortSignal.any isn't available yet (Node ≥ 20 has it).
 */
function mergeSignals(a: AbortSignal, b: AbortSignal): AbortSignal {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const anyFn = (AbortSignal as any).any;
  if (typeof anyFn === 'function') return anyFn([a, b]) as AbortSignal;
  // Manual merge.
  const ac = new AbortController();
  if (a.aborted || b.aborted) ac.abort();
  else {
    a.addEventListener('abort', () => ac.abort(), { once: true });
    b.addEventListener('abort', () => ac.abort(), { once: true });
  }
  return ac.signal;
}

/**
 * Error thrown when acquireLease returns acquired=false. The worker
 * treats this as a renewable error — job goes back to waiting with
 * backoff, no terminal fail.
 */
// Moved to rate-leases.ts (its natural layer); re-exported here because
// worker.ts, inline-drain.ts, job-isolation and tests import it from this
// module historically.
export { RateLeaseUnavailableError } from '../rate-leases.ts';

/**
 * Detect Anthropic SDK errors that indicate the input prompt exceeded the
 * model's context window. Two recognized shapes:
 *   - `Anthropic.APIError` with `.status === 400` and message containing
 *     "prompt is too long" (current SDK wording, observed in production
 *     as `prompt is too long: 1707509 tokens > 1000000 maximum`).
 *   - Any error whose message includes "prompt is too long" (defensive
 *     against SDK-wrap shape changes).
 *
 * Case-insensitive on the phrase. Also matches `request_too_large` and
 * `invalid_request_error` types when accompanied by the same message.
 *
 * Walks up to 3 levels of `.cause` (bounded, same depth as
 * classifyGlobalLlmError in errors.ts): gateway.chat()'s catch boundary
 * wraps every error via normalizeAIError(), which copies only the OUTER
 * `.message` onto the new AIConfigError/AITransientError and stores the
 * original raw error on `.cause` — the SDK's `.error.message` inner shape
 * (the one Anthropic actually uses, per the existing "matches when message
 * is on the inner .error.message field" unit test below) is otherwise lost
 * post-normalization, silently defeating detection on the gateway-native
 * path where callers only ever see the already-normalized error.
 *
 * Exported for unit testing.
 */
export function isPromptTooLongError(err: unknown): boolean {
  return findPromptTooLongMatch(err) !== null;
}

/**
 * Same bounded `.cause` walk as isPromptTooLongError, but returns the
 * matched phrase-bearing text (e.g. "prompt is too long: 1707509 tokens >
 * 1000000 maximum") instead of a boolean — used at the terminal-classification
 * call site so a normalizeAIError()-wrapped error's dead-letter message
 * carries the actually useful provider detail instead of the generic outer
 * wrapper text (e.g. "BadRequestError"). Returns null when no match (mirrors
 * isPromptTooLongError returning false for the same input).
 */
export function extractPromptTooLongDetail(err: unknown): string | null {
  return findPromptTooLongMatch(err);
}

function findPromptTooLongMatch(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur != null; depth++) {
    const matched = matchesPromptTooLong(cur);
    if (matched !== null) return matched;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

function matchesPromptTooLong(err: unknown): string | null {
  if (!err) return null;
  // Walk both `.message` and `.error?.message` shapes.
  const msg = (err as { message?: unknown })?.message;
  const inner = (err as { error?: { message?: unknown } })?.error?.message;
  const candidates = [msg, inner].filter((s): s is string => typeof s === 'string');
  for (const c of candidates) {
    if (/prompt is too long/i.test(c)) return c;
  }
  // Anthropic SDK wraps with .status; 400 + 'invalid_request_error' /
  // 'request_too_large' types both indicate the same class. Only treat
  // as terminal when the message actually says prompt-too-long; broader
  // 400s could be transient (e.g., malformed JSON from a test stub).
  const status = (err as { status?: unknown })?.status;
  const errType = (err as { error?: { type?: unknown } })?.error?.type;
  if (status === 400 && (errType === 'invalid_request_error' || errType === 'request_too_large')) {
    for (const c of candidates) {
      if (/too long|exceed|maximum/i.test(c)) return c;
    }
  }
  return null;
}

// ── Testing surface ─────────────────────────────────────────

export const __testing = {
  loadPriorMessages,
  loadPriorTools,
  persistMessage,
  persistToolExecPending,
  persistToolExecComplete,
  persistToolExecFailed,
  asStringIfNotObject,
  DEFAULT_MODEL,
  // v0.38 Slice 1 D5 — read-time shim for crash-replay across the v1→v2
  // content_blocks shape boundary. Exposed for test/subagent-v1-v2-shim.test.ts
  // which pins legacy-row adaptation correctness.
  adaptContentBlocksToChatBlocks,
  loadPriorToolsV2,
};
