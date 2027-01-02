/**
 * AI Gateway — unified seam for every AI call gbrain makes.
 *
 * v0.14 exports:
 *   - configureGateway(config) — called once by cli.ts connectEngine()
 *   - embed(texts)              — embedding for put_page + import
 *   - embedOne(text)            — convenience wrapper
 *   - expand(query)             — query expansion for hybrid search
 *   - isAvailable(touchpoint)   — replaces scattered OPENAI_API_KEY checks
 *   - getEmbeddingDimensions()  — for schema setup
 *   - getEmbeddingModel()       — for schema metadata
 *
 * Future stubs: chunk, transcribe, enrich, improve (throw NotMigratedYet until migrated).
 *
 * DESIGN RULES:
 *   - Gateway reads config from a single configureGateway() call.
 *   - NEVER reads process.env at call time (Codex C3).
 *   - AI SDK error instances are normalized to AIConfigError / AITransientError.
 *   - Explicit dimensions passthrough preserves existing 1536 brains (Codex C1).
 *   - Per-provider model cache keyed by (provider, modelId, baseUrl) so env
 *     rotation (via configureGateway()) invalidates stale entries.
 */

import { normalizeChatSdkUsage } from '../budget/reservation-cost.ts';
import { splitProviderModelId } from '../model-id.ts';
import type { embedMany, generateObject, generateText, JSONSchema7, Output } from 'ai';
import { jsonSchema } from '@ai-sdk/provider-utils';
import { installAiSdkWarningWriter } from './sdk-warnings.ts';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomUUID } from 'node:crypto';
import { getRecipe, listRecipes } from './recipes/index.ts';
import { createOpenAI } from '@ai-sdk/openai';
import { createGoogleGenerativeAI } from '@ai-sdk/google';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { z } from 'zod';

import { embedRunBreaker } from '../embed-run-breaker.ts';
import { admitSingleEmbedReservation, DEFAULT_CHARS_PER_TOKEN, DEFAULT_SAFETY_FACTOR, capBatchItems, embedRequestMaxInputTokens, planEmbedRequests, rerankRequestMaxInputTokens, runAdmittedEmbedBatches, splitEmbedHalf, truncateEmbedInputs, withAdmittedEmbedBatch } from './embed-batch-plan.ts';
export { splitByTokenBudget, capBatchItems, NO_BATCH_CAP_SUB_BATCH_ITEMS } from './embed-batch-plan.ts';
import { BudgetTracker, type BudgetReservation } from '../budget/budget-tracker.ts';
import { failedCallUsage, failedChatBudgetRecord, partialChatCostUsd, recordOnTracker } from './budget-record.ts';
import { estimateChatInputTokens } from './chat-input-estimate.ts';
import { MULTIMODAL_IMAGE_TOKEN_CEILING, OCR_MAX_OUTPUT_TOKENS, OCR_SYSTEM_PROMPT, ocrInputTokenCeiling } from './image-token-ceilings.ts';
import { chatWithFallback, normalizeChatFallbackChain } from './chat-fallback.ts';
import { applyThinkingOff, normalizeAnthropicThinking, setThinkingOffBaseUrls, thinkingOffMaxOutputTokens } from './thinking-off.ts';
import type {
  AIGatewayConfig,
  EmbedMultimodalOpts,
  MultimodalBatchResult,
  MultimodalInput,
  ParsedModelId,
  Recipe,
  TouchpointKind,
} from './types.ts';
import { resolveRecipe, assertTouchpoint, parseModelId, embeddingDimsForModel } from './model-resolver.ts';
import { recordChatUsage } from './chat-usage.ts';
import { buildExpansionPrompt } from './expansion-prompt.ts';
import {
  OPENROUTER_CACHE_HEADER,
  openrouterRequiresExplicitPromptCache,
} from './recipes/openrouter.ts';
import { resolveModelDetailed, resolveEffectiveChatModel, resolveEffectiveExpansionModel } from '../model-config.ts';
import { readLegacyModelPin } from './legacy-model-pin.ts';
import { repairToolPairing, recordToolLoopResult, type ToolLoopDoomDecision, type ToolLoopDoomController } from './gateway-tool-pairing.ts';
export { repairToolPairing, type ToolLoopDoomDecision, type ToolLoopDoomController };
import { clearGatewayModelSources, gatewayModelSource, gatewaySettings, getGatewayModelSource, setGatewayModelSource, type GatewaySettings } from './gateway-model-sources.ts';
import { parseLlmJson } from '../llm-json.ts';
import type { BrainEngine } from '../engine.ts';
import { dimsProviderOptions } from './dims.ts';
import { hasAnthropicKey, stashGatewayAnthropicKeyFromEnv } from './anthropic-key.ts';
import { unscopedInEmbeddedProcess, withEngineScope } from '../engine-scope.ts';
import { engineScopeMissing, freshGatewayState, pinGatewayState, pinnedGatewayState, refuseUnscoped, releasedKeyEnv, scopedGatewayState, type GatewayState } from './engine-gateway.ts';
import { AIConfigError, AITransientError, isStructuredOutputRejection, isUnbilledEmbeddingRejection, normalizeAIError } from './errors.ts';
import { embeddingModelNotFoundHint, gatewayModelNotFoundHint } from './model-not-found-hint.ts';
import { fitMatryoshkaPrefix, isEmbeddingZeroNormError, screenAlignedEmbeddings, screenEmbeddings, sendableEmbeddingInputs } from './embedding-guard.ts';
import { getProviderCapabilities, setThinkingOverrides } from './capabilities.ts';
import { runGuardrails, hasGuardrails, type GuardrailHook } from '../guardrails.ts';
import { loadConfig } from '../config.ts';
import type { GBrainConfig } from '../config.ts';
import { mergedProviderEnv, serverProviderKeys } from './provider-env.ts';
import { forgetGatewayKeys, savedKeySnapshot, seenGatewayKeys, syncSavedProviderKeys, withAllowedSavedKeys } from './saved-key-sync.ts';
import { savedKeyNote, savedKeyStopped, seenSavedKeys, setRedirectedKeys } from './saved-provider-keys.ts';
import { redactProviderKeys } from './key-redact.ts';
import { applyVoyageOutputDimension, embeddingDimMismatchError } from './voyage-gateway.ts';
import { askWidthFirst, forgetWrongWidths, recoverEmbeddingAnswer, widthFailure } from './embedding-answer-faults.ts';
import { orderEmbeddingRowsByIndex, wrapEmbeddingResponseOrderFetch } from './embedding-response-order.ts';
import { reportEmbeddingAuthFailure } from './key-warnings.ts';
import { buildGatewayConfig, foldNativeBaseUrlsFromFilePlane } from './build-gateway-config.ts';
import { invokeAI, sdkInvocationUsage, responseInvocationUsage, hasAIInvocationGuard, isAIInvocationPolicyError, preflightRetries } from './invocation-guard.ts';
import { installAICallLogFromEnv } from './call-log.ts';
import { cachedQueryEmbedding, clearQueryEmbedCache, queryEmbedCacheKey, queryEmbedGeneration, storeQueryEmbedding } from './query-embed-cache.ts';
import { createGuardedGeneration, chatInvocation } from './guarded-generation.ts';
import { callDeadline, EXPANSION_TIMEOUT_MS } from './call-deadline.ts';
import { CHAT_RETRIES, sendUntilAccepted } from './chat-retry.ts';
installAiSdkWarningWriter();
const guardedGeneration = createGuardedGeneration(() => DEFAULT_MAX_OUTPUT_TOKENS);
const guardedExpansion = createGuardedGeneration(() => DEFAULT_MAX_OUTPUT_TOKENS, 'gateway.expand');

// ---- Gateway-wide AI-HTTP timeout (v0.42.20.0, #1762/#1775) ----
//
// Plain `fetch` (Bun/Node) has NO default request timeout, so a stalled provider
// socket makes an `await` never settle — which hangs `gbrain capture`/`search`
// and, on PGLite, pins the single-writer lock. The AI SDK's `maxRetries` only
// fires on a SETTLED error; a half-open socket never settles. So we bound at the
// SDK CALL layer: default an `abortSignal` into every generateText / generateObject
// / embed call. This (1) covers EVERY provider — including `native-anthropic`
// (the default chat model + the facts:absorb Haiku), which the AI SDK forwards
// the signal to as `fetch(url, {signal})`; and (2) bounds the WHOLE call incl.
// internal retries, not one attempt. Direct-`fetch` paths (multimodal) get the
// signal explicitly. Rerank is already bounded by its recipe `default_timeout_ms`.
function resolveAiTimeoutMs(envVar: string, fallback: number): number {
  const raw = process.env[envVar];
  if (raw === undefined) return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
/** chat / OCR — generous; only catches true hangs (non-streaming generateText). Also sizes the auto-drain job deadline. */
export const AI_CHAT_TIMEOUT_MS = resolveAiTimeoutMs('GBRAIN_AI_CHAT_TIMEOUT_MS', 300_000);
/** embed sub-batch (per SDK call, NOT per whole import). */
const AI_EMBED_TIMEOUT_MS = resolveAiTimeoutMs('GBRAIN_AI_EMBED_TIMEOUT_MS', 60_000);
/** multimodal per request. */
const AI_MULTIMODAL_TIMEOUT_MS = resolveAiTimeoutMs('GBRAIN_AI_MULTIMODAL_TIMEOUT_MS', 60_000);

/**
 * Compose a caller signal with a default wall-clock timeout. When the caller
 * supplies its own (Fix 3's 6s query deadline, the facts queue's shutdown abort,
 * a budget signal), `AbortSignal.any` makes whichever fires FIRST win — so a
 * shorter caller deadline always takes precedence over the default backstop.
 */
function withDefaultTimeout(caller: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return caller ? AbortSignal.any([caller, timeout]) : timeout;
}

export { DEFAULT_EMBEDDING_MODEL, DEFAULT_EMBEDDING_DIMENSIONS } from './defaults.ts';
import {
  DEFAULT_EMBEDDING_MODEL,
  DEFAULT_EMBEDDING_DIMENSIONS,
  DEFAULT_RERANKER_MODEL,
  renderCanonicalMigrationCommands,
} from './defaults.ts';
import { logRerankFailure, type RerankFailureReason } from '../rerank-audit.ts';
import { rerankViaDecide } from './decide/rerank-adapter.ts';
import { paidCallsAreOff, paidModelBlocked } from '../paid-calls-off.ts';
import { runDecide, type DecideContext, type DecideRequest, type DecideResult } from './decide/index.ts';
const DEFAULT_EXPANSION_MODEL = 'anthropic:claude-haiku-5-5';
const DEFAULT_CHAT_MODEL = 'anthropic:claude-sonnet-5-5';
// v0.35.0.0+: reranker runtime fallback. Used only when search.reranker.enabled
// is set AND no explicit reranker_model is configured. #3657 seam: the value is
// `DEFAULT_RERANKER_MODEL` imported from ./defaults.ts (ONE constant, shared with
// the mode bundles) — `voyage:rerank-3-lite` (was `voyage:rerank-2.5` from v0.48.2).

/** What `configureGateway` writes and every call reads, except a call in an embedded engine's scope (engine-gateway.ts). */
const processState: GatewayState = freshGatewayState(null, '');
/** A call with no scope in a process holding open embedded engines: no config and no provider, so every read of it refuses or reads as unavailable. */
const unscopedState: GatewayState = freshGatewayState(null, '', new Set());
const gw = (): GatewayState => scopedGatewayState(gatewayConfigOf) ?? (unscopedInEmbeddedProcess() ? unscopedState : syncSavedProviderKeys(pinnedGatewayState() ?? processState));
/** Runs one warm CLI request on the process gateway as it is now, whatever an MCP call or a background job installs meanwhile (engine-gateway.ts). */
export const withPinnedGateway = <T>(fn: (release: () => void) => Promise<T>): Promise<T> => pinGatewayState(processState, fn);
/** The config a call to `recipe` uses; an embedded engine not given that provider refuses `engine_scope_missing`. */
function configFor(recipe: Recipe, touchpoint: string): AIGatewayConfig {
  refuseUnscoped();
  const { providers } = gw();
  if (providers && !providers.has(recipe.id)) throw engineScopeMissing(recipe.id, touchpoint);
  return requireConfig();
}
/** #5137: provider auth errors echo keys; scrub every key in effect before the text leaves the gateway. */
const redactKeys = (text: string): string => redactProviderKeys(text, { ...gw().config?.env, ...releasedKeyEnv(), ...seenGatewayKeys(), ...seenSavedKeys() });

/**
 * Materialize `applyResolveAuth`'s SDK-shaped result ({apiKey}|{headers}) into
 * raw HTTP headers: a Bearer-style apiKey becomes an Authorization header;
 * custom/default headers ride alongside (they win on conflict, matching the
 * SDK's header-after-apiKey ordering). Single source for the reranker wire path
 * and the doctor's base-URL probe.
 */
export function authToHeaders(auth: { apiKey?: string; headers?: Record<string, string> }): Record<string, string> {
  return {
    ...(auth.apiKey ? { Authorization: `Bearer ${auth.apiKey}` } : {}),
    ...(auth.headers ?? {}),
  };
}

/**
 * Recover the process-global gateway for foreground command entrypoints that
 * were reached without cli.ts's normal engine-connect initialization (#2590).
 * Existing configured gateways, including their DB-resolved model overrides,
 * are deliberately left unchanged.
 */
export function configureGatewayIfUninitialized(): void {
  if (processState.config || gw() !== processState) return;
  let config: ReturnType<typeof loadConfig> = null;
  try {
    config = loadConfig();
  } catch { // silent-read-ok: mounted-brain commands run when host config.json is unreadable
    return;
  }
  if (config) configureGateway(buildGatewayConfig(config));
}

/**
 * The function the gateway calls to actually run a batch through the AI SDK.
 * Defaults to the AI SDK's `embedMany`, loaded on the first call. Tests inject a stub via
 * `__setEmbedTransportForTests` to drive recursion + fast-path scenarios
 * without hitting a real provider. Production never reads the override.
 */
type EmbedManyFn = typeof embedMany;
type GenerateTextFn = typeof generateText;
type GenerateObjectFn = typeof generateObject;
// The AI SDK (and the OpenTelemetry API it pulls in) loads at the first
// provider call, not when the gateway is configured, so a command that never
// calls a model never pays for its module graph.
let aiSdk: Promise<typeof import('ai')> | undefined;
const loadAiSdk = () => (aiSdk ??= import('ai'));
const sdkEmbedMany = (async (opts: Parameters<EmbedManyFn>[0]) => (await loadAiSdk()).embedMany(opts)) as EmbedManyFn;
const sdkGenerateText = (async (opts: Parameters<GenerateTextFn>[0]) => (await loadAiSdk()).generateText(opts)) as GenerateTextFn;
const sdkGenerateObject = (async (opts: Parameters<GenerateObjectFn>[0]) => (await loadAiSdk()).generateObject(opts as never)) as GenerateObjectFn;
let _embedTransport: EmbedManyFn = sdkEmbedMany;
let _generateTextTransport: GenerateTextFn = sdkGenerateText;
// Test-only seam for expand()'s structured-output SDK call. Mirrors
// _generateTextTransport (see __setGenerateObjectTransportForTests). Never
// swapped in production — expand() always calls the real generateObject.
let _generateObjectTransport: GenerateObjectFn = sdkGenerateObject;
// Adversarial F5 (#4121): recipes that DECLARE structured-output support but
// reject json_schema at call time would otherwise pay the rejected attempt —
// and a pessimistic '.failed' budget record — on EVERY expand() call
// (persistent ~2x phantom overcount that can trip caps). Remember the
// rejection per recipe for the gateway state's lifetime (the process, or one embedded
// engine: GatewayState.structuredOutputRejected) and go straight to viaText.
// v0.41.6.0 D1: tests that install a transport stub also pass the
// embedding-creds preflight, matching the chat-transport fast-path
// pattern. Set when __setEmbedTransportForTests is called with a
// non-null fn; cleared when called with null or on resetGateway().
let _embedTransportInstalled = false;
// Test-only seam for chat(). When set, chat() skips provider resolution and
// returns this function's result directly. See __setChatTransportForTests.
let _chatTransport: ((opts: ChatOpts) => Promise<ChatResult>) | null = null;

/**
 * Per-recipe shrink-on-miss state. When a recipe's pre-split misses the
 * provider's batch cap and recursive halving fires, we tighten its
 * effective `safety_factor` so subsequent `embed()` calls pre-split smaller
 * out of the gate. After 10 consecutive batch successes, the factor heals
 * back toward the recipe default (×1.5 per heal, capped at the declared
 * `safety_factor`). Held on the gateway state (the process, or one embedded engine);
 * `resetGateway()` and `configureGateway()` clear it.
 */
interface ShrinkEntry {
  factor: number;
  consecutiveSuccesses: number;
}

/** Floor for shrink-on-miss to prevent infinite shrinking. */
const SHRINK_FLOOR = 0.05;
/** Successful batches needed before the factor heals back toward recipe default. */
const SHRINK_HEAL_AFTER = 10;

/**
 * v0.31.8 (D2 + D10): hard ceiling on Voyage response size, sized as
 * "unambiguously not a real Voyage response" rather than tight against
 * typical batches. voyage-3-large × 16K embeddings ≈ 200 MB raw (3072
 * dims × 4 bytes × 16K), which fits within this cap. Anything larger is
 * unambiguously not legitimate. Layer 1 (Content-Length pre-check) and
 * Layer 2 (per-embedding base64 cap) both compare against this constant.
 */
const MAX_VOYAGE_RESPONSE_BYTES = 256 * 1024 * 1024;

/**
 * Tagged error class for the OOM-defense caps in voyageCompatFetch. The
 * inbound response-rewriter at the bottom of voyageCompatFetch is wrapped
 * in a try/catch that silently falls back to the original response on parse
 * failure — that's correct for "Voyage returned something I can't reshape,
 * let the SDK handle it" but WRONG for OOM caps where letting the response
 * through could blow up the worker. The catch checks `instanceof
 * VoyageResponseTooLargeError` and rethrows in that case.
 *
 * Exported for tests; not part of the public surface.
 */
export class VoyageResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VoyageResponseTooLargeError';
  }
}

const MAX_PERPLEXITY_RESPONSE_BYTES = 256 * 1024 * 1024;

export class PerplexityResponseTooLargeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PerplexityResponseTooLargeError';
  }
}

// ---- Unified auth resolution (D12=A) ----
//
// Pre-v0.32, openai-compatible auth was duplicated across instantiateEmbedding,
// instantiateExpansion, and instantiateChat with subtle drift (embedding had a
// `${recipe.id.toUpperCase()}_API_KEY` fallback the other two lacked). D12=A
// unifies all three through `Recipe.resolveAuth?(env)` with a sensible default
// so existing recipes need zero code changes; only deviating recipes (Azure
// with `api-key:` instead of `Authorization: Bearer`) override.

const missingKeyError = (what: string, envName: string, recipe: Recipe): AIConfigError =>
  Object.assign(new AIConfigError(`${what} requires ${envName}.${savedKeyNote(envName)}`, recipe.setup_hint), { savedKeyStopped: savedKeyStopped(envName) });

/**
 * Default auth resolver: returns `{headerName: 'Authorization', token: 'Bearer
 * <key>'}` where `<key>` is the first present env var from `auth_env.required`,
 * falling back to the first `auth_env.optional` entry, or 'unauthenticated'
 * for fully no-auth recipes (Ollama). Throws AIConfigError when required env
 * is missing.
 *
 * `touchpoint` is included in the error message so users know which call path
 * triggered the missing-env error.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function defaultResolveAuth(
  recipe: Recipe,
  env: Record<string, string | undefined>,
  touchpoint: 'embedding' | 'expansion' | 'chat' | 'reranker',
): { headerName: string; token: string } {
  const required = recipe.auth_env?.required ?? [];
  const optional = recipe.auth_env?.optional ?? [];

  if (required.length === 0) {
    // No-auth or optional-auth recipe (e.g. Ollama, llama-server). Read first
    // present optional API-key env (ignoring URL-shaped names like
    // OLLAMA_BASE_URL, which belong in cfg.base_urls, not auth). If none
    // present, use 'unauthenticated' so createOpenAICompatible has something
    // to put in Authorization (servers like Ollama / llama-server ignore it).
    const optKey = optional.find(
      k => !!env[k] && !/_(BASE_)?URL$/.test(k),
    );
    const token = optKey ? env[optKey]! : 'unauthenticated';
    return { headerName: 'Authorization', token: `Bearer ${token}` };
  }

  const key = env[required[0]];
  if (!key) {
    throw missingKeyError(`${recipe.name} ${touchpoint}`, required[0], recipe);
  }
  return { headerName: 'Authorization', token: `Bearer ${key}` };
}

/**
 * Apply the recipe's auth resolver (or default) and translate the result into
 * `createOpenAICompatible` options. Authorization-Bearer style returns
 * `{apiKey}` (the SDK's native path); custom-header style returns `{headers}`
 * with NO apiKey to avoid double-auth.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function applyResolveAuth(
  recipe: Recipe,
  cfg: AIGatewayConfig,
  touchpoint: 'embedding' | 'expansion' | 'chat' | 'reranker',
): { apiKey?: string; headers?: Record<string, string> } {
  const resolved = recipe.resolveAuth
    ? recipe.resolveAuth(cfg.env)
    : defaultResolveAuth(recipe, cfg.env, touchpoint);

  // v0.37.6.0 — resolve default_headers (static or env-templated). Mutually
  // exclusive; declaring both is a config error.
  if (recipe.default_headers && recipe.resolveDefaultHeaders) {
    throw new AIConfigError(
      `Recipe "${recipe.id}" declares both default_headers and resolveDefaultHeaders. Pick one.`,
      recipe.setup_hint,
    );
  }
  const defaults = recipe.resolveDefaultHeaders
    ? recipe.resolveDefaultHeaders(cfg.env)
    : recipe.default_headers;

  // v0.37.6.0 — defaults MUST NOT shadow the resolved auth header. SDK applies
  // headers after apiKey, so an `Authorization` entry in defaults would replace
  // the Bearer the SDK adds. Custom-header recipes (Azure: api-key) are
  // protected the same way.
  if (defaults) {
    const lcResolved = resolved.headerName.toLowerCase();
    for (const k of Object.keys(defaults)) {
      const lc = k.toLowerCase();
      if (lc === 'authorization' || lc === lcResolved) {
        throw new AIConfigError(
          `Recipe "${recipe.id}" default_headers contains "${k}" which would shadow the auth header. Remove it.`,
          recipe.setup_hint,
        );
      }
    }
  }

  // Bearer-via-Authorization: use the SDK's native apiKey path (which sets
  // Authorization: Bearer <key> internally). Strip the 'Bearer ' prefix the
  // resolver returned. Default headers ride alongside if declared.
  if (
    resolved.headerName === 'Authorization' &&
    resolved.token.startsWith('Bearer ')
  ) {
    return defaults
      ? { apiKey: resolved.token.slice('Bearer '.length), headers: { ...defaults } }
      : { apiKey: resolved.token.slice('Bearer '.length) };
  }

  // Custom header (Azure: api-key). Use headers; do NOT pass apiKey, or the
  // SDK will also set Authorization and the server may reject double-auth.
  // Defaults merge in first, resolver wins on key conflict (the shadow guard
  // above already rejects conflicts, so this is defense-in-depth).
  return { headers: { ...(defaults ?? {}), [resolved.headerName]: resolved.token } };
}

/**
 * Resolve the openai-compatible URL + optional fetch wrapper. Defaults to
 * `cfg.base_urls?.[recipe.id] ?? recipe.base_url_default` (the pre-v0.32
 * behavior). Recipes whose URL is env-templated (Azure: needs endpoint +
 * deployment + api-version) override `recipe.resolveOpenAICompatConfig` to
 * build the URL and inject custom fetch behavior.
 *
 * @internal exported for tests.
 */
export function applyOpenAICompatConfig(
  recipe: Recipe,
  cfg: AIGatewayConfig,
): { baseURL: string; fetch?: typeof fetch } {
  if (recipe.resolveOpenAICompatConfig) {
    const resolved = recipe.resolveOpenAICompatConfig(cfg.env);
    return { ...resolved, fetch: resolved.fetch ?? recipe.compat?.fetch };
  }
  const baseURL = cfg.base_urls?.[recipe.id] ?? recipe.base_url_default;
  if (!baseURL) {
    throw new AIConfigError(
      `${recipe.name} requires a base URL.`,
      recipe.setup_hint,
    );
  }
  return { baseURL, fetch: recipe.compat?.fetch };
}

/**
 * #1250: native providers (anthropic/openai) are instantiated as
 * `create<Provider>({ apiKey })` with NO explicit baseURL, so the AI SDK reads
 * `<PROVIDER>_BASE_URL` verbatim. When a host injects a BARE base URL (Claude
 * Code sets `ANTHROPIC_BASE_URL=https://api.anthropic.com` with no `/v1`), the
 * SDK POSTs `<base>/messages` → 404 and every chat/expansion/embedding call
 * breaks. This normalizes a configured native base URL to carry the `/v1`
 * suffix and returns it so callers can pass it explicitly.
 *
 * Returns undefined when the env provides no base URL, so the SDK's own default
 * (which already includes `/v1`) is preserved untouched — the happy path is not
 * altered.
 *
 * Google (`GOOGLE_GENERATIVE_AI_BASE_URL`, used by native-google chat,
 * expansion and embedding): the SDK's default root is
 * `https://generativelanguage.googleapis.com/v1beta` and it appends
 * `/models/<id>:<method>`, so a URL with no version segment gets `/v1beta`
 * (a pass-through proxy then forwards the real path); a URL that already
 * names a version (`/v1`, `/v1beta`, `/v1alpha`) is kept as written.
 *
 * @internal exported for tests.
 */
export function resolveNativeBaseUrl(
  provider: 'anthropic' | 'openai' | 'google',
  cfg: AIGatewayConfig,
): string | undefined {
  const envKey = provider === 'anthropic' ? 'ANTHROPIC_BASE_URL' : provider === 'openai' ? 'OPENAI_BASE_URL' : 'GOOGLE_GENERATIVE_AI_BASE_URL';
  const raw = cfg.env[envKey];
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (provider === 'google') return /\/v\d+[a-z]*$/i.test(trimmed) ? trimmed : `${trimmed}/v1beta`;
  return /\/v1$/.test(trimmed) ? trimmed : `${trimmed}/v1`;
}

/**
 * Whether an openai-compatible recipe's backend honors OpenAI structured
 * outputs. Threaded into `createOpenAICompatible`'s `supportsStructuredOutputs`
 * at the chat + expansion build sites, and consulted by `expand()` to pick the
 * strict `generateObject` path over the schemaless text path. Single source of
 * truth read from the chat touchpoint: the backend serves both chat and
 * expansion, so the capability is declared once.
 *
 * @internal exported for tests.
 */
export function recipeSupportsStructuredOutputs(recipe: Recipe): boolean {
  return recipe.touchpoints.chat?.supports_structured_outputs === true;
}

/** Configure the gateway. Called by cli.ts#connectEngine. Clears cached models. */
export function configureGateway(config: AIGatewayConfig): void {
  processState.config = withAllowedSavedKeys(gatewayConfigOf(config));
  processState.savedKeys = savedKeySnapshot(processState.config.env);
  _discoverySettings = _discovery = null;
  clearGatewayModelSources();
  stashGatewayAnthropicKeyFromEnv({ ...config.env, ...config.server_keys }, !config.server_keys); // #2119: filter + rationale in anthropic-key.ts
  setThinkingOffBaseUrls(config.base_urls);
  setThinkingOverrides(config.provider_thinking);
  processState.modelCache.clear();
  clearQueryEmbedCache();
  processState.shrink.clear(); forgetWrongWidths(processState.widthChecks);
  // A (re)configure is a new env snapshot: a key that appeared or vanished
  // since the last no_key audit row deserves a fresh once-per-process row.
  processState.noKeyNoticed.clear();
  warnRecipesMissingBatchTokens();
  installAICallLogFromEnv();
}

/** The config the gateway keeps for `config`, with the chat and expansion defaults applied. */
function gatewayConfigOf(config: AIGatewayConfig): AIGatewayConfig {
  return {
    embedding_model: config.embedding_model,
    embedding_identity_unverified: config.embedding_identity_unverified,
    // #1292/D6: do NOT fabricate a default here. Every gateway-internal reader
    // already applies `?? DEFAULT_EMBEDDING_DIMENSIONS` (getEmbeddingDimensions,
    // embedQuery, the dim self-check) or `?? 0` (the multimodal path, which is
    // designed to SKIP validation when the dim is unknown rather than fabricate
    // one).
    embedding_dimensions: config.embedding_dimensions,
    embedding_multimodal_model: config.embedding_multimodal_model,
    embedding_image_ocr_model: config.embedding_image_ocr_model,
    expansion_model: config.expansion_model ?? DEFAULT_EXPANSION_MODEL,
    chat_model: config.chat_model ?? DEFAULT_CHAT_MODEL,
    chat_fallback_chain: normalizeChatFallbackChain(config.chat_fallback_chain),
    chat_fallback_on_refusal: config.chat_fallback_on_refusal,
    // v0.35.0.0+: reranker_model stays undefined when unset — reranker is
    // opt-in and pulling DEFAULT_RERANKER_MODEL into every gateway start
    // would silently register a third-party model id on brains that never
    // wanted it. isAvailable('reranker') returns false when unset.
    reranker_model: config.reranker_model,
    base_urls: config.base_urls,
    provider_chat_options: config.provider_chat_options,
    provider_thinking: config.provider_thinking,
    env: config.env,
    ...(config.server_keys ? { server_keys: config.server_keys } : {}),
  };
}

/**
 * Re-fold ONLY the provider-key env from the file plane + process env into the
 * LIVE gateway config, leaving models/base_urls/chat-options untouched. For
 * long-lived workers: a key added to ~/.gbrain/config.json reaches the gateway
 * at the next job without clobbering the DB-plane-merged fields the worker's
 * boot fold installed (a full configureGateway(buildGatewayConfig(loadConfig()))
 * here would reset those to file-plane-only values). No-op before configure.
 */
export function refreshGatewayEnvFromFilePlane(): void {
  if (!processState.config) return;
  syncSavedProviderKeys(processState);
  let cfg: GBrainConfig | null = null;
  try {
    cfg = loadConfig();
  } catch {
    cfg = null;
  }
  // #3350: re-apply the file-plane native base-URL fold — without it a worker
  // refresh would silently drop ANTHROPIC_BASE_URL/OPENAI_BASE_URL that the
  // boot fold installed from provider_base_urls.{anthropic,openai}. File-plane
  // only (cfg is loadConfig() here), preserving the mount-safety rule that
  // DB-plane base_urls never steer native keys.
  processState.config = { ...processState.config, env: foldNativeBaseUrlsFromFilePlane(cfg, mergedProviderEnv(cfg, process.env)), server_keys: serverProviderKeys(cfg, process.env) };
  processState.savedKeys = savedKeySnapshot(processState.config.env, processState.savedKeys?.modelsStale);
  processState.modelCache.clear();
  clearQueryEmbedCache();
}

/**
 * v0.31.12 — async re-stamp seam.
 *
 * After `engine.connect()` succeeds, callers (today: `src/cli.ts`)
 * invoke this to re-resolve the gateway's expansion / chat / embedding
 * defaults through `resolveModel()` (which can read `models.tier.*` /
 * `models.default` / per-task config keys from the engine). The pre-connect
 * `configureGateway` path used hardcoded TIER_DEFAULTS as fallbacks;
 * this re-stamp picks up any user overrides that live in the DB-backed
 * config plane.
 *
 * Sync `configureGateway` stays for pre-connect callers (rare bootstrap
 * paths like `gbrain --version` that never touch a brain). Per Codex F3
 * in the v0.31.12 plan review: spelling out the sync→async boundary instead
 * of hand-waving "config-build time."
 *
 * Idempotent. Safe to call multiple times. Returns the resolved gateway
 * config for callers who want to inspect what landed.
 */
export async function reconfigureGatewayWithEngine(engine: BrainEngine): Promise<AIGatewayConfig> {
  return withEngineScope(engine, async () => {
    // An embedded engine's models are values in its settings: nothing to re-resolve, and its config stays its own.
    if (gw() !== processState) return requireConfig();
    _discoverySettings = gatewaySettings(engine);
    _discovery = null;
    return resolveGatewayModels(_discoverySettings);
  });
}

/** Re-resolve the default models when a saved key changed since they were resolved: which ones serve depends on the keys present. */
export async function settleSavedKeyModels(engine: BrainEngine): Promise<void> {
  if (processState.config && gw() === processState && processState.savedKeys?.modelsStale) await reconfigureGatewayWithEngine(engine);
}

/** The config a process connecting to `engine` now would give its gateway, from `config` (buildGatewayConfig of its merged config). Installs nothing. */
export function freshGatewayConfig(engine: BrainEngine, config: AIGatewayConfig): Promise<AIGatewayConfig> {
  return withEngineScope(engine, () => resolveModelsFrom(gatewaySettings(engine), gatewayConfigOf(config), false));
}

let _discoverySettings: GatewaySettings | null = null, _discovery: Promise<void> | null = null;

/**
 * #6607: OpenAI model discovery runs once per reconfigure, just before an
 * OpenAI-routed call, never on connect (a brain that never calls OpenAI sends
 * nothing). TTL, backoff, decline and kill switch live in openai-latest.ts.
 * Changed tiers re-resolve the models first. Endpoint: OPENAI_BASE_URL (env
 * plane), never DB-mergeable base_urls, so a shared brain cannot redirect the
 * key. Fail-open.
 */
export async function discoverBeforeOpenAICall(modelStr: string | undefined): Promise<void> {
  if (!modelStr || gw().providers) return;
  try { if (resolveRecipe(modelStr).recipe.id !== 'openai') return; } catch { return; }
  _discovery ??= (async () => {
    try {
      const cfg = requireConfig();
      const { refreshLatestOpenAIModels, latestOpenAITiers } = await import('./openai-latest.ts');
      const before = JSON.stringify(latestOpenAITiers());
      await refreshLatestOpenAIModels({ env: cfg.env ?? process.env, baseUrl: resolveNativeBaseUrl('openai', cfg) });
      if (_discoverySettings && processState.config && JSON.stringify(latestOpenAITiers()) !== before) await resolveModelsFrom(_discoverySettings, processState.config, 'openai');
    } catch {
      // Fail-open: the call proceeds on the models already resolved.
    }
  })();
  await _discovery;
}

async function resolveGatewayModels(reader: GatewaySettings): Promise<AIGatewayConfig> {
  const stale = processState.savedKeys?.modelsStale;
  if (processState.savedKeys) processState.savedKeys.modelsStale = false; // a key that changes during the reads below sets it again
  try { return await resolveModelsFrom(reader); } catch (err) {
    if (stale && processState.savedKeys && !(err instanceof AIConfigError)) processState.savedKeys.modelsStale = true; // the settings could not be read: the next call tries again
    throw err;
  }
}

async function resolveModelsFrom(reader: GatewaySettings, cfg = requireConfig(), install: boolean | 'openai' = true): Promise<AIGatewayConfig> {
  // Resolve every model (each walks a 5-tier chain plus alias expansion, and
  // the legacy DB pins below) against ONE config snapshot: per-key reads add
  // seconds of sequential round trips on a hosted brain (gatewaySettings).

  // Resolve expansion (utility tier) and chat (reasoning tier). Embedding is
  // intentionally NOT re-resolved here — switching embedding models invalidates
  // the vector index. Out of scope per v0.31.12 plan ("Embedding tier knob").
  const expansionDetailed = await resolveModelDetailed(reader, {
    configKey: 'models.expansion',
    tier: 'utility',
    fallback: cfg.expansion_model ?? DEFAULT_EXPANSION_MODEL,
  });
  const chatDetailed = await resolveModelDetailed(reader, {
    configKey: 'models.chat',
    tier: 'reasoning',
    fallback: cfg.chat_model ?? DEFAULT_CHAT_MODEL,
  });

  // When no DB-plane override won (source = tier_default/fallback), consult
  // the RAW file-plane config through the shared effective-model resolver.
  // The gateway's own cfg can't be used for this: the boot fold stamps
  // DEFAULT_CHAT_MODEL into it when config.json has no pin, so by now an
  // explicit pin and a fabricated default are indistinguishable in `cfg`.
  // resolveEffective*Model keeps a SERVABLE pin (its provider's key is
  // present), warns once and falls to the key-aware tier default otherwise —
  // an init-era `chat_model: openai:*` pin survives reconnect when the
  // OpenAI key is live, and stops freezing provider choice when it isn't.
  // Only with no pin does a DB-plane chat_model/expansion_model (#6795) apply.
  const needsFileCfg = (s: string) => s === 'tier_default' || s === 'fallback';
  const fileCfg = needsFileCfg(chatDetailed.source) || needsFileCfg(expansionDetailed.source) ? reader.file() : null;
  const env = cfg.env ?? process.env;
  const chatEffective = needsFileCfg(chatDetailed.source) ? resolveEffectiveChatModel(fileCfg, env) : null;
  const expansionEffective = needsFileCfg(expansionDetailed.source) ? resolveEffectiveExpansionModel(fileCfg, env) : null;
  const dbChat = await readLegacyModelPin(reader, 'chat_model', chatEffective, fileCfg, env);
  const dbExpansion = await readLegacyModelPin(reader, 'expansion_model', expansionEffective, fileCfg, env);
  const newChat = dbChat ?? chatEffective?.model ?? chatDetailed.model;
  const newExpansion = dbExpansion ?? expansionEffective?.model ?? expansionDetailed.model;

  // Resolved values are bare model ids (e.g. `claude-sonnet-4-6`) — prepend
  // the existing provider prefix from cfg so the gateway keeps routing to
  // the right recipe. If the resolved string already contains a `:`, it
  // came from a `provider:model` override and we use it as-is.
  const expansion = resolveConfiguredModelId(newExpansion, cfg.expansion_model ?? DEFAULT_EXPANSION_MODEL, Boolean(dbExpansion || expansionDetailed.source === 'env' || expansionEffective?.source === 'file_pin' || expansionEffective?.source === 'env_model'));
  const chat = resolveConfiguredModelId(newChat, cfg.chat_model ?? DEFAULT_CHAT_MODEL, Boolean(dbChat || chatDetailed.source === 'env' || chatEffective?.source === 'file_pin' || chatEffective?.source === 'env_model'));

  const expansionSource = dbExpansion ? { source: 'config_key' as const, origin: 'expansion_model' } : gatewayModelSource('expansion', expansionDetailed, expansionEffective);
  const chatSource = dbChat ? { source: 'config_key' as const, origin: 'chat_model' } : gatewayModelSource('chat', chatDetailed, chatEffective);
  // Discovery only moves a setting's own OpenAI model to a newer one: never to another provider, never to what another setting names.
  const newer = (kind: 'expansion' | 'chat', now = '', next: string, origin: string) => now === next || (now.startsWith('openai:') && next.startsWith('openai:') && getGatewayModelSource(kind, now)?.origin === origin);
  if (install === 'openai' && !(newer('expansion', cfg.expansion_model, expansion.full, expansionSource.origin) && newer('chat', cfg.chat_model, chat.full, chatSource.origin))) return cfg;
  const resolved = { ...cfg, expansion_model: expansion.full, chat_model: chat.full };
  if (!install) { if (expansion.error ?? chat.error) throw (expansion.error ?? chat.error); return resolved; }
  // A saved key can be replaced or removed while the reads above run, so keep the env the gateway has now.
  processState.config = { ...resolved, env: processState.config?.env ?? cfg.env };
  setGatewayModelSource('expansion', expansion.full, expansionSource); setGatewayModelSource('chat', chat.full, chatSource);
  processState.modelCache.clear(); clearQueryEmbedCache(); processState.shrink.clear(); forgetWrongWidths(processState.widthChecks);
  if (expansion.error ?? chat.error) throw (expansion.error ?? chat.error);
  return processState.config;
}

const SLASH_MODEL_BASES = new Set(['openrouter', 'together', 'nvidia', 'litellm', 'groq', 'lmstudio', 'llama-server', 'ollama', 'azure-openai']);
function resolveConfiguredModelId(value: string, fallback: string, standalone = false): { full: string; error?: AIConfigError } {
  const base = splitProviderModelId(fallback).provider?.toLowerCase();
  const sep = value.match(/[:/]/)?.[0];
  if (!sep) return { full: base ? `${base}:${value}` : value };
  const { providerId, modelId } = parseModelId(value);
  if (sep === '/' && !standalone && base && SLASH_MODEL_BASES.has(base) && providerId !== base) return { full: `${base}:${value}` };
  const full = `${providerId}:${modelId}`;
  if (sep === '/' && !getRecipe(providerId)) {
    try { resolveRecipe(value); } catch (err) { if (err instanceof AIConfigError) return { full, error: err }; throw err; }
  }
  return { full };
}

/**
 * Recipes that have already triggered the missing-max_batch_tokens warning
 * in this process. Bounded by the number of registered recipes (~10 today).
 * Cleared on `resetGateway()` so tests can re-exercise the warning path.
 */
const _warnedRecipes = new Set<string>();

/**
 * Walk the configured embedding recipes. Each one missing `max_batch_tokens`
 * gets exactly one stderr line per process for its first appearance. Recipes
 * WITH the field stay quiet. The
 * recursive-halving safety net only fires when `max_batch_tokens` is set,
 * so a recipe that forgets it has no protection if the provider has a
 * batch cap. Loud-fail over silent-skip per CLAUDE.md; a future
 * Cohere/Mistral/Jina recipe that inherits the embedding-touchpoint
 * pattern but forgets the cap re-creates the v0.27 Voyage backfill loop.
 * The warning calls that out before production traffic hits it, while avoiding
 * unrelated startup noise from recipes the current brain is not using.
 */
function warnRecipesMissingBatchTokens(): void {
  const configuredProviderIds = new Set<string>();
  for (const model of [processState.config?.embedding_model, processState.config?.embedding_multimodal_model]) {
    if (!model) continue;
    const providerId = splitProviderModelId(model).provider?.toLowerCase();
    if (providerId) configuredProviderIds.add(providerId);
  }

  for (const recipe of listRecipes()) {
    if (!configuredProviderIds.has(recipe.id)) continue;
    const embedding = recipe.touchpoints?.embedding;
    if (!embedding || embedding.max_batch_tokens !== undefined) continue;
    // OpenAI is the canonical "no cap declared, fast path is intentional"
    // recipe; suppress the warning for it. Every other recipe missing the
    // field is suspicious.
    if (recipe.id === 'openai') continue;
    // v0.32 (#779): explicit opt-out for dynamic-cap recipes (Ollama,
    // LiteLLM proxy, llama-server) — they ship without a static cap because
    // the cap depends on a user-launched server. Warning is noise for them.
    if (embedding.no_batch_cap === true) continue;
    // A declared item-count cap is a real batch cap — no warning needed.
    if (embedding.max_batch_items !== undefined) continue;
    if (_warnedRecipes.has(recipe.id)) continue;
    _warnedRecipes.add(recipe.id);
    // eslint-disable-next-line no-console
    console.warn(
      `[ai.gateway] recipe "${recipe.id}" declares an embedding touchpoint ` +
      `without max_batch_tokens; recursion is the only safety net for batch caps.`
    );
  }
}

let _resetBaseline: (() => AIGatewayConfig) | null = null;

/**
 * Register (or clear, with `null`) the config factory that `resetGateway()`
 * re-applies. Called once by the bunfig test preload.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __setGatewayResetBaselineForTests(
  factory: (() => AIGatewayConfig) | null,
): void {
  _resetBaseline = factory;
}

/** Clear every piece of module state. Shared by both reset flavors. */
function clearGatewayState(): void {
  processState.config = null;
  processState.savedKeys = null; setRedirectedKeys([]); forgetGatewayKeys();
  setThinkingOffBaseUrls(undefined);
  _discoverySettings = null;
  _discovery = null;
  clearGatewayModelSources();
  stashGatewayAnthropicKeyFromEnv(undefined); // gateway-owned snapshot dies with the config
  processState.modelCache.clear();
  clearQueryEmbedCache();
  processState.shrink.clear(); processState.widthChecks.clear();
  _embedTransport = sdkEmbedMany;
  _generateTextTransport = sdkGenerateText;
  _generateObjectTransport = sdkGenerateObject;
  processState.structuredOutputRejected.clear();
  _embedTransportInstalled = false;
  _chatTransport = null;
  _warnedRecipes.clear();
}

/**
 * Reset (for tests). Clears all module state (config, model cache, shrink
 * state, transports, warned recipes), then — if a test baseline is
 * registered — re-applies it so the gateway returns to the process-wide
 * test default instead of an unconfigured limbo (#3554).
 */
/**
 * Test seam: leave the gateway truly UNCONFIGURED (requireConfig() throws) so
 * callers with a "gateway-first, config-plane fallback" split can exercise the
 * fallback. resetGateway() re-installs the test baseline instead.
 */
export function _clearGatewayForTests(): void {
  clearGatewayState();
}

export function resetGateway(): void {
  clearGatewayState();
  // configureGateway re-clears the model cache and shrink state; transports are NOT
  // touched by it, so a stale test transport can never leak back in through
  // this path.
  if (_resetBaseline) configureGateway(_resetBaseline());
}

/**
 * Reset AND stay unconfigured, ignoring any registered baseline. For the
 * handful of tests that assert genuine no-gateway behavior
 * (`no_gateway_config` diagnosis, `isAvailable() === false`, graceful
 * degradation paths). The preload's per-test beforeEach restores the
 * baseline before the next test, so this cannot leak across tests.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __unconfigureGatewayForTests(): void {
  clearGatewayState();
}

/**
 * Test-only seam. Replaces the function the gateway calls to embed a
 * sub-batch. Pass `null` to restore the real `embedMany` from the AI SDK.
 * Exported intentionally for the adaptive-embed-batch test suite to drive
 * recursion + fast-path scenarios deterministically. Production code MUST
 * NOT call this — there is no use case outside tests.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __setEmbedTransportForTests(fn: EmbedManyFn | null): void {
  _embedTransport = fn ?? sdkEmbedMany;
  _embedTransportInstalled = fn !== null;
  clearQueryEmbedCache();
}

/** @internal exported for tests: drop every cached query embedding. */
export const __clearQueryEmbedCacheForTests = clearQueryEmbedCache;

/**
 * Test-only seam for the chat() SDK call. Unlike __setChatTransportForTests,
 * this keeps provider resolution and providerOptions assembly live, then
 * replaces only the final generateText call.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __setGenerateTextTransportForTests(fn: GenerateTextFn | null): void {
  _generateTextTransport = fn ?? sdkGenerateText;
}

/**
 * Test-only seam for expand()'s generateObject call (the structured-output
 * path used for native providers and openai-compatible recipes that declare
 * supportsStructuredOutputs). Same shape as __setGenerateTextTransportForTests.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __setGenerateObjectTransportForTests(fn: GenerateObjectFn | null): void {
  _generateObjectTransport = fn ?? sdkGenerateObject;
}

/**
 * Test-only seam mirroring `__setEmbedTransportForTests`. When set,
 * `chat()` skips provider resolution and SDK invocation and calls the
 * transport directly. Pass `null` to restore real provider routing.
 *
 * Used by smoke + parser-pin tests in `test/facts-extract*.test.ts` to
 * drive prompt-drift fixtures without spending real API tokens. The
 * transport receives the resolved `ChatOpts` and returns a `ChatResult`.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __setChatTransportForTests(
  fn: ((opts: ChatOpts) => Promise<ChatResult>) | null,
): void {
  _chatTransport = fn;
}

/** The live gateway config, or throw if unconfigured. Exported for the
 *  `models doctor` base-URL probe (which reads the same merged config the
 *  gateway calls with, inside its own fail-open guard). */
export function requireConfig(): AIGatewayConfig {
  refuseUnscoped();
  const config = gw().config;
  if (!config) {
    throw new AIConfigError(
      'AI gateway is not configured. Call configureGateway() during engine connect.',
      'This is a gbrain bug — file an issue at https://github.com/garrytan/gbrain/issues',
    );
  }
  return config;
}

/** Public config accessors (for schema setup, doctor, etc.). */
export function getEmbeddingModel(): string {
  const cfg = requireConfig();
  if (cfg.embedding_identity_unverified) throw unverifiedEmbeddingIdentityError();
  return cfg.embedding_model ?? DEFAULT_EMBEDDING_MODEL;
}

export function getEmbeddingModelProvenance(): string | null {
  const cfg = requireConfig();
  return cfg.embedding_identity_unverified ? null : cfg.embedding_model?.trim() || null;
}

export function getEmbeddingDimensions(): number {
  const cfg = requireConfig();
  if (cfg.embedding_identity_unverified) throw unverifiedEmbeddingIdentityError();
  return cfg.embedding_dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
}

function unverifiedEmbeddingIdentityError(): AIConfigError {
  return new AIConfigError(
    'This brain has no explicit embedding model. Its stored vectors must not be interpreted using a new default. Run gbrain migrate embeddings --status and preview an explicit migration with --dry-run.',
    `Run gbrain migrate embeddings --status, then ${renderCanonicalMigrationCommands().recommendedDryRun}. Review the cost and explicitly approve the migration. Keyword search and read-only access remain available.`,
  );
}

/**
 * v0.28.11: returns the configured multimodal embedding model when set,
 * or undefined if the brain falls back to `embedding_model` for multimodal
 * routing. Mirrors the other gateway accessors so doctor/tests can read the
 * gateway state without poking at private `_config`.
 */
export function getMultimodalModel(): string | undefined {
  return requireConfig().embedding_multimodal_model;
}

export function getExpansionModel(): string {
  return requireConfig().expansion_model ?? DEFAULT_EXPANSION_MODEL;
}

/**
 * #4107: the model generateOcrText() routes to — `embedding_image_ocr_model`
 * when set, else the expansion model. A direct "provider:model" string like
 * embedding_multimodal_model (never models.tier-resolved), so `gbrain config
 * set embedding_image_ocr_model` points OCR exactly where the user aimed it.
 */
export function getImageOcrModel(): string {
  return requireConfig().embedding_image_ocr_model ?? getExpansionModel();
}

export function getChatModel(): string {
  return requireConfig().chat_model ?? DEFAULT_CHAT_MODEL;
}

export function getChatFallbackChain(): string[] {
  return requireConfig().chat_fallback_chain ?? [];
}

/**
 * v0.35.0.0+: EXPLICITLY configured reranker model (`search.reranker.model` /
 * gateway `reranker_model`). Returns undefined when none is configured; the
 * effective model is then the mode bundle's, and `rerank()` itself resolves
 * `input.model ?? getRerankerModel() ?? DEFAULT_RERANKER_MODEL`. Callers do
 * NOT need to pre-check availability: `rerank()` fails with
 * `RerankError('no_key')` (once-per-process audit row, fail-open in
 * applyReranker) when the resolved provider's key is absent. The sync
 * readiness predicate for dashboards/doctor is `reranker-readiness.ts`
 * (`rerankerReadiness`), kept in agreement with `isAvailable('reranker', m)`
 * by test.
 */
export function getRerankerModel(): string | undefined {
  return requireConfig().reranker_model;
}

/**
 * v0.41.6.0 — structured diagnosis for the embedding touchpoint. Returns
 * a tagged union naming exactly why the gateway can't serve embeddings.
 * The old `isAvailable('embedding')` collapsed 5 distinct conditions
 * (no gateway config, no model configured, unknown provider, no
 * embedding touchpoint on the recipe, missing env vars) into one
 * boolean — useful for hot-path branching but useless for surfacing a
 * paste-ready error message to the user.
 *
 * D1 preflight in `src/core/embed-preflight.ts` consumes this to produce
 * `EmbeddingCredentialError` with the exact env var name + recipe id +
 * model. CLI catch sites format the error with a `--no-embed` hint.
 *
 * `isAvailable('embedding', ...)` delegates here so existing callers
 * (search hybrid path, etc.) keep their boolean contract.
 */
export type EmbeddingDiagnosis =
  | { ok: true; model: string; provider: string; recipeId: string }
  | { ok: false; reason: 'no_gateway_config' }
  | { ok: false; reason: 'no_model_configured' }
  | { ok: false; reason: 'unknown_provider'; model: string; provider: string; message: string }
  | { ok: false; reason: 'no_touchpoint'; model: string; provider: string; recipeId: string }
  | { ok: false; reason: 'user_provided_dims_unset'; model: string; provider: string; recipeId: string }
  | { ok: false; reason: 'missing_env'; model: string; provider: string; recipeId: string; missingEnvVars: string[] };

export function diagnoseEmbedding(modelOverride?: string): EmbeddingDiagnosis {
  const config = gw().config;
  if (config?.embedding_identity_unverified && !modelOverride) {
    return { ok: false, reason: 'unknown_provider', model: 'unconfigured', provider: 'unconfigured', message: unverifiedEmbeddingIdentityError().message };
  }
  // Test-transport fast path: matches the `if (touchpoint === 'chat' &&
  // _chatTransport) return true` shortcut in isAvailable() so tests that
  // install an embed transport stub also pass the preflight without
  // having to configure real provider env vars.
  if (_embedTransportInstalled) {
    const modelStr = modelOverride ?? config?.embedding_model ?? DEFAULT_EMBEDDING_MODEL;
    return { ok: true, model: modelStr, provider: '<test-transport>', recipeId: '<test-transport>' };
  }

  if (!config) return { ok: false, reason: 'no_gateway_config' };

  const modelStr = modelOverride ?? config.embedding_model ?? DEFAULT_EMBEDDING_MODEL;
  if (!modelStr) return { ok: false, reason: 'no_model_configured' };

  let parsed;
  let recipe;
  try {
    const resolved = resolveRecipe(modelStr);
    parsed = resolved.parsed;
    recipe = resolved.recipe;
  } catch (err) {
    const { providerId = 'unknown' } = (() => {
      try { return parseModelId(modelStr); } catch { return { providerId: 'unknown' }; }
    })();
    return {
      ok: false,
      reason: 'unknown_provider',
      model: modelStr,
      provider: providerId,
      message: err instanceof AIConfigError && err.fix
        ? `${err.message} ${err.fix}`
        : err instanceof Error ? err.message : String(err),
    };
  }

  if (gw().providers && !gw().providers!.has(recipe.id)) return { ok: false, reason: 'unknown_provider', model: modelStr, provider: parsed.providerId, message: engineScopeMissing(recipe.id, 'embedding').message };
  const tp = recipe.touchpoints.embedding;
  if (!tp) {
    return {
      ok: false,
      reason: 'no_touchpoint',
      model: modelStr,
      provider: parsed.providerId,
      recipeId: recipe.id,
    };
  }

  // #1292/D6: a user-provided / proxy embedding recipe that ships no default
  // dimension (LiteLLM declares default_dims:0) needs an explicit
  // embedding_dimensions — otherwise embed() silently falls back to a wrong
  // vector width at write time. Fail closed here with a clear, actionable reason.
  //
  // This REPLACES the prior `user_provided_model_unset` guard, which was a
  // structurally-unreachable "no model picked" check: parseModelId throws on a
  // bare provider (model-resolver.ts), so by the time we reach here
  // parsed.modelId is ALWAYS non-empty. That guard only ever false-positived for
  // a fully-specified litellm:<model> with dims set, silently disabling vector
  // search. The genuine "picked a user-provided provider but no model" UX is
  // handled at the config/init layer, where a bare provider string still exists.
  const isUserProvided = (tp as any).user_provided_models === true;
  // Consult the per-model map, not just the recipe-wide default: a recipe
  // with default_dims:0 (openrouter, #4114) still KNOWS the width of its
  // listed models via model_dims, so those must not fail preflight when
  // embedding_dimensions is unset — only genuinely unknown ids do.
  const recipeDeclaredDims = embeddingDimsForModel(recipe, parsed.modelId);
  if ((isUserProvided || recipeDeclaredDims === 0) && !config!.embedding_dimensions) {
    return {
      ok: false,
      reason: 'user_provided_dims_unset',
      model: modelStr,
      provider: parsed.providerId,
      recipeId: recipe.id,
    };
  }

  const required = recipe.auth_env?.required ?? [];
  // #4385: a configured OPENAI_BASE_URL points native-openai embedding at a
  // keyless local OpenAI-compatible server, so the override satisfies the
  // key requirement — mirrors instantiateEmbedding's placeholder path.
  const keylessBaseUrl =
    recipe.implementation === 'native-openai' && !!resolveNativeBaseUrl('openai', config) && !savedKeyStopped('OPENAI_API_KEY');
  const missing = required.filter(
    k => !config!.env[k] && !(keylessBaseUrl && k === 'OPENAI_API_KEY'),
  );
  if (missing.length > 0) {
    return {
      ok: false,
      reason: 'missing_env',
      model: modelStr,
      provider: parsed.providerId,
      recipeId: recipe.id,
      missingEnvVars: missing,
    };
  }

  return {
    ok: true,
    model: modelStr,
    provider: parsed.providerId,
    recipeId: recipe.id,
  };
}

/**
 * Check whether a touchpoint can be served given the current config.
 * Replaces scattered `!process.env.OPENAI_API_KEY` checks (Codex C3).
 *
 * v0.36 (D10): optional `modelOverride` to check a specific
 * `provider:model` instead of the globally configured default for the
 * touchpoint. Used by hybridSearch to ask "is the active column's
 * provider reachable?" rather than "is the global default reachable?" —
 * otherwise an unreachable global default disables vector search even
 * when the active column's provider works fine.
 *
 * v0.41.6.0: the 'embedding' branch delegates to diagnoseEmbedding() so
 * the predicate and the diagnostic stay in sync. Other touchpoints keep
 * their inline logic for now.
 */
export function isAvailable(touchpoint: TouchpointKind, modelOverride?: string): boolean {
  if (!paidCallsAreOff()) return touchpointReady(touchpoint, modelOverride);
  return touchpointReady(touchpoint, modelOverride) && !paidModelBlocked(touchpointModel(touchpoint, modelOverride), touchpoint);
}

function touchpointModel(touchpoint: TouchpointKind, modelOverride?: string): string | null {
  try {
    return modelOverride ?? (touchpoint === 'expansion' ? getExpansionModel() : touchpoint === 'chat' ? getChatModel()
      : touchpoint === 'reranker' ? getRerankerModel() ?? null : touchpoint === 'embedding' ? getEmbeddingModel() : null);
  } catch { return null; } // silent-read-ok: a model nobody can name counts as paid
}

function touchpointReady(touchpoint: TouchpointKind, modelOverride?: string): boolean {
  const config = gw().config;
  // Test seam: when a transport stub is installed for this touchpoint, the
  // gateway is "available" for tests that exercise the whole pipeline without
  // configuring real providers. See __setChatTransportForTests /
  // __setEmbedTransportForTests.
  if (touchpoint === 'chat' && _chatTransport) return true;

  if (touchpoint === 'embedding') return diagnoseEmbedding(modelOverride).ok;

  if (!config) return false;
  try {
    const modelStr =
      modelOverride
        ? modelOverride
        : touchpoint === 'expansion'
        ? getExpansionModel()
        : touchpoint === 'chat'
        ? getChatModel()
        : touchpoint === 'reranker'
        ? getRerankerModel() ?? null
        : null;
    if (!modelStr) return false;
    const { recipe } = resolveRecipe(modelStr);

    // Recipe must actually support the requested touchpoint.
    // Anthropic declares only expansion + chat (no embedding model); requesting
    // embedding from an anthropic-configured brain is unavailable regardless of auth.
    const touchpointConfig = recipe.touchpoints[touchpoint as 'expansion' | 'chat' | 'reranker'];
    if (!touchpointConfig || (gw().providers && !gw().providers!.has(recipe.id))) return false;

    // For openai-compatible without auth requirements (Ollama local), treat as always-available.
    const required = recipe.auth_env?.required ?? [];
    if (required.length === 0) return true;
    return required.every(k => !!config!.env[k]);
  } catch {
    return false;
  }
}

// ---- Embedding ----

const __embedInputTypeStore = new AsyncLocalStorage<'query' | 'document'>();

/**
 * Voyage AI compatibility shim. Voyage's `/v1/embeddings` endpoint is OpenAI-shaped
 * but diverges on two parameters:
 *   - `encoding_format` only accepts `'base64'` (the AI SDK sends `'float'` by default,
 *     which makes Voyage respond with HTTP 400). Force `'base64'` so the SDK round-trip
 *     parses correctly.
 *   - OpenAI's `dimensions` parameter is rejected; Voyage uses `output_dimension`.
 *     Translate the field name when the caller explicitly requested a dimension.
 *
 * The mutated body is what gets sent on the wire; the AI SDK still receives a
 * base64-encoded response and decodes it as expected.
 */
// Cast through `unknown` because Bun's `typeof fetch` extends the standard
// signature with a `preconnect` method that arrow functions can't provide.
// The AI SDK only invokes the call signature; the Bun extension is irrelevant
// here. Without this cast, `tsc --noEmit` fails:
//   error TS2741: Property 'preconnect' is missing in type
//   '(input: RequestInfo | URL, init: RequestInit | ...) => Promise<Response>'
//   but required in type 'typeof fetch'.
const voyageCompatFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  // OUTBOUND: rewrite request body for Voyage's actual API contract.
  if (init?.body && typeof init.body === 'string') {
    try {
      const parsed = JSON.parse(init.body);
      if (parsed && typeof parsed === 'object') {
        let mutated = false;
        // Voyage rejects 'float' (the SDK default). Force the value Voyage accepts.
        if (parsed.encoding_format !== 'base64') {
          parsed.encoding_format = 'base64';
          mutated = true;
        }
        // Translate OpenAI's `dimensions` to Voyage's `output_dimension`.
        if ('dimensions' in parsed) {
          const dims = parsed.dimensions;
          delete parsed.dimensions;
          if (typeof dims === 'number') applyVoyageOutputDimension(parsed, input, dims);
          mutated = true;
        }
        // Recover the SDK-stripped input_type (#1400) — opt-in, mirroring
        // the dims.ts Voyage branch: inject only when a caller actually
        // threaded one; when absent, the field stays off the wire
        // (pre-v0.35.0.0 behavior preserved).
        const threadedInputType = __embedInputTypeStore.getStore();
        if (threadedInputType !== undefined && parsed.input_type === undefined) {
          parsed.input_type = threadedInputType;
          mutated = true;
        }
        if (mutated) {
          const newBody = JSON.stringify(parsed);
          // Drop Content-Length so fetch recomputes from the new body.
          const headers = new Headers(init.headers ?? {});
          headers.delete('content-length');
          init = { ...init, body: newBody, headers };
        }
      }
    } catch {
      // Body wasn't JSON — pass through untouched.
    }
  }

  const resp = await fetch(input, init);
  if (!resp.ok) return resp;
  const ct = resp.headers.get('content-type') ?? '';
  if (!ct.toLowerCase().includes('application/json')) return resp;

  // v0.31.8 (D2 + D10): Layer 1 — Content-Length pre-check BEFORE the
  // body is parsed. The pre-fix code did `await resp.clone().json()`
  // first, which fully parses arbitrary-size JSON into JS heap before
  // any size check could fire. A compromised/malicious Voyage endpoint
  // could OOM the worker on a single response. The 256 MB cap is sized
  // as "unambiguously not a real Voyage response" — voyage-3-large at
  // 3072 dims × 4 bytes × 16K embeddings (the plausible upper bound on
  // realistic load) decodes to ~200 MB raw and fits. Anything bigger
  // is unambiguously not legitimate.
  //
  // When Content-Length is missing (chunked transfer encoding), we
  // proceed and rely on Layer 2 (per-embedding base64 length check)
  // for OOM defense.
  const contentLengthHeader = resp.headers.get('content-length');
  if (contentLengthHeader) {
    const len = parseInt(contentLengthHeader, 10);
    if (Number.isFinite(len) && len > MAX_VOYAGE_RESPONSE_BYTES) {
      throw new VoyageResponseTooLargeError(
        `Voyage response Content-Length=${len} exceeds ${MAX_VOYAGE_RESPONSE_BYTES} bytes — ` +
        `likely compromised endpoint or misconfiguration`,
      );
    }
  }

  // INBOUND: rewrite response so the AI SDK's Zod schema validates.
  // Voyage diverges from OpenAI in two places that break the parser:
  //   - `embedding` is a base64 string (SDK schema expects `number[]`)
  //   - `usage` lacks `prompt_tokens` (SDK schema requires it when usage present)
  try {
    const json: any = await resp.clone().json();
    if (!json || typeof json !== 'object') return resp;
    let modified = false;
    if (Array.isArray(json.data)) {
      for (const item of json.data) {
        if (item && typeof item.embedding === 'string') {
          // v0.31.8 (D10 Layer 2): per-embedding cap. Catches the rare
          // case where Layer 1 was skipped (no Content-Length on chunked
          // encoding) AND a single embedding string is unreasonably large.
          // Estimate decoded size as 0.75 × base64 length (the canonical
          // base64 → bytes ratio).
          const estDecoded = Math.ceil(item.embedding.length * 0.75);
          if (estDecoded > MAX_VOYAGE_RESPONSE_BYTES) {
            throw new VoyageResponseTooLargeError(
              `Voyage embedding base64 exceeds ${MAX_VOYAGE_RESPONSE_BYTES} bytes ` +
              `(estimated ${estDecoded} bytes from ${item.embedding.length} base64 chars)`,
            );
          }
          // Voyage returns Float32 little-endian base64.
          const bytes = Buffer.from(item.embedding, 'base64');
          const floats = new Float32Array(
            bytes.buffer,
            bytes.byteOffset,
            Math.floor(bytes.byteLength / 4),
          );
          item.embedding = Array.from(floats);
          modified = true;
        }
      }
    }
    if (json.usage && typeof json.usage === 'object' && json.usage.prompt_tokens === undefined) {
      // Usage the provider did not report is unknown, never a measured zero.
      if (typeof json.usage.total_tokens === 'number') json.usage.prompt_tokens = json.usage.total_tokens;
      else delete json.usage;
      modified = true;
    }
    if (!modified) return resp;
    return new Response(JSON.stringify(json), {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  } catch (err) {
    // OOM-cap throws MUST propagate. The catch is here for "Voyage returned
    // JSON I can't reshape" (parse error, unexpected schema) — falling back
    // to the original response is correct in that case. Letting the
    // too-large response through here would defeat the entire purpose of
    // Layer 2 (the per-embedding cap that fires when Content-Length wasn't
    // available to Layer 1).
    if (err instanceof VoyageResponseTooLargeError) throw err;
    // If parsing/transformation fails, fall back to the original response.
    return resp;
  }
}) as unknown as typeof fetch;

/**
 * NVIDIA NIM compatibility shim. NVIDIA uses the OpenAI embeddings wire
 * shape but requires asymmetric input_type values: query for retrieval and
 * passage for indexed documents. The generic gateway store carries
 * query/document across the AI SDK boundary; map document to passage here.
 */
const nvidiaCompatFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  let baseInit: RequestInit = init ?? {};
  if (baseInit.body && typeof baseInit.body === 'string') {
    try {
      const parsed = JSON.parse(baseInit.body);
      if (parsed && typeof parsed === 'object' && parsed.input_type === undefined) {
        parsed.input_type = __embedInputTypeStore.getStore() === 'query' ? 'query' : 'passage';
        const headers = new Headers(baseInit.headers ?? {});
        headers.delete('content-length');
        baseInit = { ...baseInit, body: JSON.stringify(parsed), headers };
      }
    } catch {
      // Preserve the provider response when the SDK body is unexpectedly non-JSON.
    }
  }
  return fetch(input as any, baseInit);
}) as unknown as typeof fetch;

const openAICompatAsymmetricFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const threadedInputType = __embedInputTypeStore.getStore();
  if (threadedInputType === undefined) return fetch(input as any, init);
  // Inject only on the string-URL + string-body shape the AI SDK actually
  // sends. A Request-shaped input may carry its body on the Request object
  // itself, where a rebuild would silently drop it — pass it through
  // untouched instead (unreachable via the SDK today; preserves the
  // byte-identical contract if it ever becomes reachable).
  if (typeof input !== 'string' && !(input instanceof URL)) {
    return fetch(input as any, init);
  }
  let baseInit: RequestInit = init ?? {};
  if (baseInit.body && typeof baseInit.body === 'string') {
    try {
      const parsed = JSON.parse(baseInit.body);
      if (parsed && typeof parsed === 'object' && parsed.input_type === undefined) {
        parsed.input_type = threadedInputType;
        // Drop Content-Length so fetch recomputes from the new body.
        const headers = new Headers(baseInit.headers ?? {});
        headers.delete('content-length');
        baseInit = { ...baseInit, body: JSON.stringify(parsed), headers };
      }
    } catch {
      // Body wasn't JSON — pass through untouched.
    }
  }
  return fetch(typeof input === 'string' ? input : input.toString(), baseInit);
}) as unknown as typeof fetch;

/**
 * Perplexity compatibility shim (#1046). Perplexity's `/v1/embeddings`
 * endpoint is OpenAI-shaped but diverges on two points that break the AI
 * SDK's openai-compatible adapter:
 *   - `encoding_format` only accepts 'base64_int8' (default) or
 *     'base64_binary'; the SDK sends 'float', which Perplexity rejects.
 *     Force 'base64_int8' on the wire.
 *   - The response `embedding` is a base64 string encoding SIGNED INT8
 *     components (natively quantized output). The SDK schema expects
 *     `number[]` — decode Int8Array → number[] here. Cosine similarity is
 *     scale-invariant, so the raw int8 components rank correctly.
 * `dimensions` is Perplexity's native field name — no translation needed
 * (dims.ts emits it directly). Layer 1/Layer 2 OOM caps mirror the Voyage
 * pattern.
 *
 * Exported for tests (behavioral coverage of the int8 decode); not part of
 * the public gateway API.
 */
export const perplexityCompatFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  // OUTBOUND: force the encoding Perplexity actually accepts.
  if (init?.body && typeof init.body === 'string') {
    try {
      const parsed = JSON.parse(init.body);
      if (parsed && typeof parsed === 'object' && parsed.encoding_format !== 'base64_int8') {
        parsed.encoding_format = 'base64_int8';
        // Drop Content-Length so fetch recomputes from the new body.
        const headers = new Headers(init.headers ?? {});
        headers.delete('content-length');
        init = { ...init, body: JSON.stringify(parsed), headers };
      }
    } catch {
      // Body wasn't JSON — pass through untouched.
    }
  }

  const resp = await fetch(input as any, init);
  if (!resp.ok) return resp;
  const ct = resp.headers.get('content-type') ?? '';
  if (!ct.toLowerCase().includes('application/json')) return resp;

  // Layer 1: Content-Length pre-check BEFORE the body is parsed.
  const contentLengthHeader = resp.headers.get('content-length');
  if (contentLengthHeader) {
    const len = parseInt(contentLengthHeader, 10);
    if (Number.isFinite(len) && len > MAX_PERPLEXITY_RESPONSE_BYTES) {
      throw new PerplexityResponseTooLargeError(
        `Perplexity response Content-Length=${len} exceeds ${MAX_PERPLEXITY_RESPONSE_BYTES} bytes — ` +
        `likely compromised endpoint or misconfiguration`,
      );
    }
  }

  // INBOUND: decode base64 int8 embeddings to number[] so the SDK's Zod
  // schema validates.
  try {
    const json: any = await resp.clone().json();
    if (!json || typeof json !== 'object') return resp;
    let modified = false;
    if (Array.isArray(json.data)) {
      for (const item of json.data) {
        if (item && typeof item.embedding === 'string') {
          // Layer 2: per-embedding cap for chunked responses that skipped
          // Layer 1. base64 → bytes is the canonical 0.75 ratio.
          const estDecoded = Math.ceil(item.embedding.length * 0.75);
          if (estDecoded > MAX_PERPLEXITY_RESPONSE_BYTES) {
            throw new PerplexityResponseTooLargeError(
              `Perplexity embedding base64 exceeds ${MAX_PERPLEXITY_RESPONSE_BYTES} bytes ` +
              `(estimated ${estDecoded} bytes from ${item.embedding.length} base64 chars)`,
            );
          }
          // base64_int8: one signed int8 per component.
          const bytes = Buffer.from(item.embedding, 'base64');
          item.embedding = Array.from(new Int8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          modified = true;
        }
      }
    }
    if (json.usage && typeof json.usage === 'object' && json.usage.prompt_tokens === undefined) {
      // Usage the provider did not report is unknown, never a measured zero.
      if (typeof json.usage.total_tokens === 'number') json.usage.prompt_tokens = json.usage.total_tokens;
      else delete json.usage;
      modified = true;
    }
    if (!modified) return resp;
    return new Response(JSON.stringify(json), {
      status: resp.status,
      statusText: resp.statusText,
      headers: resp.headers,
    });
  } catch (err) {
    // OOM-cap throws MUST propagate; anything else falls back to the
    // original response (same contract as voyageCompatFetch).
    if (err instanceof PerplexityResponseTooLargeError) throw err;
    return resp;
  }
}) as unknown as typeof fetch;

/**
 * v0.48.2 `no_key` preflight traceability. The default reranker is keyed on
 * VOYAGE_API_KEY; a brain without it would otherwise burn one 'auth' audit
 * row PER SEARCH (the gateway's applyResolveAuth throws AIConfigError for the
 * missing key). The
 * FIRST skip per process per model writes ONE `no_key` row to the
 * rerank-failures audit JSONL (doctor's reranker_health + `gbrain search
 * modes` read it); nothing is printed — shell-per-query agents would see a
 * line on every search, and today's keyless state is stderr-silent.
 */
function noKeyOnce(modelStr: string, keyName: string, query: string, docCount: number): void {
  try {
    if (gw().noKeyNoticed.has(modelStr)) return;
    // Mark AFTER the write succeeds — a transient audit-dir failure must not
    // permanently silence the only trace of an unreranked process.
    logRerankFailure({
      model: modelStr,
      reason: 'no_key',
      query_hash: createHash('sha256').update(query, 'utf8').digest('hex').slice(0, 8),
      doc_count: docCount,
      error_summary:
        `${keyName} not set — rerank calls skipped this process (results pass through ` +
        `unreranked); fix: export ${keyName}=… or gbrain config set search.reranker.enabled false`,
    });
    gw().noKeyNoticed.add(modelStr);
  } catch {
    // Traceability must never block the fail-open path.
  }
}

async function resolveEmbeddingProvider(modelStr: string): Promise<{ model: any; recipe: Recipe; modelId: string }> {
  await discoverBeforeOpenAICall(modelStr);
  const { parsed, recipe } = resolveRecipe(modelStr);
  assertTouchpoint(recipe, 'embedding', parsed.modelId);
  const cfg = configFor(recipe, 'embedding');

  const cacheKey = `emb:${recipe.id}:${parsed.modelId}:${cfg.base_urls?.[recipe.id] ?? ''}`;
  const cached = gw().modelCache.get(cacheKey);
  if (cached) return { model: cached, recipe, modelId: parsed.modelId };

  const model = instantiateEmbedding(recipe, parsed.modelId, cfg);
  gw().modelCache.set(cacheKey, model);
  return { model, recipe, modelId: parsed.modelId };
}

function instantiateEmbedding(recipe: Recipe, modelId: string, cfg: AIGatewayConfig): any {
  switch (recipe.implementation) {
    case 'native-openai': {
      const baseURL = resolveNativeBaseUrl('openai', cfg);
      // #4385: a base-URL override targets a local OpenAI-compatible server
      // (LM Studio, vLLM) that ignores auth — the SDK only requires a
      // non-empty key, so use the same placeholder as defaultResolveAuth.
      const apiKey = cfg.env.OPENAI_API_KEY ?? (baseURL && !savedKeyStopped('OPENAI_API_KEY') ? 'unauthenticated' : undefined);
      if (!apiKey) throw missingKeyError('OpenAI embedding', 'OPENAI_API_KEY', recipe);
      const client = createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}), fetch: wrapEmbeddingResponseOrderFetch() });
      // AI SDK v6: use .textEmbeddingModel() for embeddings
      return (client as any).textEmbeddingModel
        ? (client as any).textEmbeddingModel(modelId)
        : (client as any).embedding(modelId);
    }
    case 'native-google': {
      const apiKey = cfg.env.GOOGLE_GENERATIVE_AI_API_KEY;
      if (!apiKey) throw missingKeyError('Google embedding', 'GOOGLE_GENERATIVE_AI_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('google', cfg);
      const client = createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) });
      return (client as any).textEmbeddingModel
        ? (client as any).textEmbeddingModel(modelId)
        : (client as any).embedding(modelId);
    }
    case 'native-anthropic':
      throw new AIConfigError(
        `Anthropic has no embedding model. Use openai or google for embeddings.`,
      );
    case 'claude-cli':
      throw new AIConfigError(
        `claude-cli has no embedding model. Use openai or google for embeddings.`,
      );
    case 'openai-compatible': {
      // D12=A: unified auth via Recipe.resolveAuth (or default).
      const auth = applyResolveAuth(recipe, cfg, 'embedding');
      // v0.32: env-templated base URL + optional fetch wrapper for Azure.
      const compat = applyOpenAICompatConfig(recipe, cfg);
      // Voyage's openai-compat path needs voyageCompatFetch (translates
      // request/response shape) when the recipe doesn't ship its own fetch
      // wrapper via resolveOpenAICompatConfig. Azure recipes ship their own
      // fetch (api-version splice); voyage doesn't — use voyageCompatFetch.
      // + response shape rewrite + OOM caps). Every other openai-compat
      // recipe (llama-server, litellm, ollama, ...) falls through to
      // openAICompatAsymmetricFetch so the threaded input_type reaches
      // asymmetric models there too (#1400) — a strict pass-through when no
      // input_type was threaded, so symmetric deployments see zero wire
      // change.
      const fetchWrapper = wrapEmbeddingResponseOrderFetch(compat.fetch ?? (recipe.id === 'voyage' ? voyageCompatFetch : recipe.id === 'nvidia' ? nvidiaCompatFetch : recipe.id === 'perplexity' ? perplexityCompatFetch : openAICompatAsymmetricFetch));
      const client = createOpenAICompatible({ name: recipe.id, baseURL: compat.baseURL, fetch: fetchWrapper, ...auth });
      return client.textEmbeddingModel(modelId);
    }
    default:
      throw new AIConfigError(`Unknown implementation: ${(recipe as any).implementation}`);
  }
}

/** Minimum sub-batch size before we give up splitting and just throw. */
const MIN_SUB_BATCH = 1;

/**
 * Embed many texts. Truncates to EMBED_MAX_CHARS, then dispatches based on whether
 * the recipe declares a per-batch token budget.
 *
 * Flow:
 * ```
 * embed(texts)
 *   ├─ resolve recipe + model
 *   ├─ truncate each text to EMBED_MAX_CHARS (8000)
 *   ├─ read recipe.touchpoints.embedding.{max_batch_tokens, chars_per_token, safety_factor}
 *   │
 *   ├─ if max_batch_tokens declared (Voyage path):
 *   │     budget = max_batch_tokens × shrinkState[recipe].factor (default = recipe.safety_factor)
 *   │     splitByTokenBudget(texts, budget, recipe.chars_per_token)
 *   │     for each sub-batch: embedSubBatch(...)
 *   │
 *   └─ else (OpenAI fast path):
 *         embedSubBatch(texts, ...) once  // no pre-split, no token-limit safety net
 *
 * embedSubBatch(texts, ...)
 *   ├─ try: _embedTransport(texts) → dim check → return Float32Array[]
 *   │       on success: bump shrinkState[recipe].consecutiveSuccesses
 *   │
 *   └─ catch:
 *         if isTokenLimitError(err) AND texts.length > MIN_SUB_BATCH:
 *               shrinkState[recipe].factor *= 0.5     (next embed() pre-splits tighter)
 *               halve at mid=⌈N/2⌉
 *               embedSubBatch(left)  ──┐
 *               embedSubBatch(right) ──┴─ concat in order, return
 *         else:
 *               throw normalizeAIError(err, ...)
 * ```
 *
 * Per-recipe state lives in the gateway state (`shrink`, per engine for embedded engines) and survives across `embed()`
 * calls within one process. The healing path (after `SHRINK_HEAL_AFTER`
 * consecutive batch successes) walks the factor back toward the recipe's
 * declared `safety_factor` so a transient miss doesn't permanently cap
 * throughput.
 */

export interface EmbedOpts {
  /**
   * v0.33.4: propagated to Vercel AI SDK's `embedMany({abortSignal})`.
   * When the caller's wall-clock budget fires, an in-flight HTTP request
   * is cancelled within seconds instead of waiting out the provider's
   * HTTP timeout (~30s on OpenAI).
   */
  abortSignal?: AbortSignal;
  /**
   * v0.33.4: propagated to Vercel AI SDK's `embedMany({maxRetries})`.
   * Default in the SDK is 2 (so up to 3 attempts per call). Pass `0` to
   * disable SDK retries when a higher-level wrapper owns the retry
   * policy — otherwise SDK and wrapper retries stack and amplify
   * rate-limit pressure (3 × N wrapper attempts).
   */
  maxRetries?: number;
  inputType?: 'query' | 'document';
  /**
   * v0.36 (D10): explicit model override. When set, routes through this
   * provider:model instead of the globally configured embedding_model.
   * Used by the dynamic-embedding-column path so a single query can
   * embed via the provider that matches the active column. NULL/absent
   * preserves the existing global-default behavior.
   *
   * Format: 'provider:model' (e.g. 'voyage:voyage-3-large').
   */
  embeddingModel?: string;
  /**
   * v0.36 (D10): explicit dimensions override, paired with
   * embeddingModel. When set, threads into `dimsProviderOptions` so the
   * gateway sends the right `dimensions` / `output_dimension` to the
   * provider. Must match the dim of the destination column or pgvector
   * rejects the insert/search. NULL preserves the global-default.
   */
  dimensions?: number;
}

export async function embed(texts: string[], opts?: EmbedOpts): Promise<Float32Array[]> {
  refuseUnscoped();
  if (!texts || texts.length === 0) return [];

  const cfg = requireConfig();
  // v0.36 (D10): caller may override the model. Used by the dynamic-embedding-
  // column path so hybridSearch can embed via the column's provider, not the
  // global default. resolveEmbeddingProvider validates the override at the
  // recipe layer — bad model strings throw AIConfigError with a clear hint.
  const resolveTarget = opts?.embeddingModel ?? getEmbeddingModel();
  const { model, recipe, modelId } = await resolveEmbeddingProvider(resolveTarget);
  const truncated = truncateEmbedInputs(texts);

  // Dim override (D10) — when caller passes `dimensions`, use it. Otherwise
  // fall back to the global cfg default. dimsProviderOptions throws a
  // clear AIConfigError when a Voyage flexible-dim model gets an
  // unsupported value (the existing v0.33.1.1 fail-loud path).
  const effectiveDims = opts?.dimensions ?? cfg.embedding_dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const providerOpts = dimsProviderOptions(
    recipe.implementation,
    modelId,
    effectiveDims,
    opts?.inputType,
  );
  const expected = effectiveDims;

  // GBRAIN_EMBED_MAX_BATCH_TOKENS (#3622): operator-declared cap for recipes
  // that ship without one. Read from the configure-time env snapshot (Codex
  // C3), never process.env at call time; invalid values are ignored.
  const envCapRaw = parseInt(cfg.env?.GBRAIN_EMBED_MAX_BATCH_TOKENS ?? '', 10);
  const envCap = Number.isFinite(envCapRaw) && envCapRaw > 0 ? envCapRaw : undefined;
  // #4616: empty inputs never reach the provider; screenEmbeddings refuses them per item.
  const sent = sendableEmbeddingInputs(truncated);
  const planned = sent.length ? planEmbedRequests(sent.map(i => truncated[i]!), recipe, effectiveSafetyFactor(recipe), envCap) : [];
  // Under a cap or a job's spend guard each provider request is admitted and
  // settled on its own, so split where the SDK would otherwise split one
  // invocation into several requests behind a single hold.
  const bounded = hasAIInvocationGuard() || __budgetStore.getStore()?.cap !== undefined;
  const perCall: unknown = bounded && planned.length ? await model.maxEmbeddingsPerCall : undefined;
  const batches = typeof perCall === 'number' && Number.isSafeInteger(perCall) && perCall > 0
    ? planned.flatMap(batch => capBatchItems(batch, perCall)) : planned;

  const allEmbeddings = await runAdmittedEmbedBatches(batches, truncated.length, sent, `${recipe.id}:${modelId}`,
    batch => embedSubBatch(batch, model, providerOpts, expected, recipe, modelId, resolveTarget, opts));
  return screenEmbeddings(truncated, sent, allEmbeddings, `${recipe.id}:${modelId}`);
}

/** Only a request-size rejection or a provider's documented unbilled refusal is known not to have billed. */
function unbilledEmbedAttempt(recipeId: string, err: unknown): boolean {
  return isTokenLimitError(err) || isUnbilledEmbeddingRejection(recipeId, err);
}

/**
 * Returns true if the error looks like a provider batch-token-limit error.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function isTokenLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    /max.*allowed.*tokens.*batch/i.test(msg) ||
    /batch.*too.*many.*tokens/i.test(msg) ||
    /token.*limit.*exceeded/i.test(msg) ||
    // OpenAI embeddings: "Invalid 'input': maximum request size is 300000 tokens per request."
    /maximum request size.*tokens/i.test(msg) ||
    /max.*tokens.*per.*request/i.test(msg)
  );
}

/**
 * Resolve the recipe's effective safety factor (declared default, optionally
 * shrunk by prior misses in this process).
 */
function effectiveSafetyFactor(recipe: Recipe): number {
  const declared = recipe.touchpoints?.embedding?.safety_factor ?? DEFAULT_SAFETY_FACTOR;
  const entry = gw().shrink.get(recipe.id);
  return entry?.factor ?? declared;
}

/** Tighten the recipe's effective safety factor on a token-limit miss. */
function shrinkOnMiss(recipe: Recipe): void {
  const declared = recipe.touchpoints?.embedding?.safety_factor ?? DEFAULT_SAFETY_FACTOR;
  const current = gw().shrink.get(recipe.id)?.factor ?? declared;
  const next = Math.max(SHRINK_FLOOR, current * 0.5);
  gw().shrink.set(recipe.id, { factor: next, consecutiveSuccesses: 0 });
}

/** Bump the win counter; heal toward declared default after enough wins. */
function recordSubBatchSuccess(recipe: Recipe): void {
  const declared = recipe.touchpoints?.embedding?.safety_factor ?? DEFAULT_SAFETY_FACTOR;
  const entry = gw().shrink.get(recipe.id);
  if (!entry || entry.factor >= declared) {
    // Either no shrink active, or already at/above the declared ceiling — nothing to heal.
    if (entry) {
      gw().shrink.set(recipe.id, { factor: entry.factor, consecutiveSuccesses: 0 });
    }
    return;
  }
  const wins = entry.consecutiveSuccesses + 1;
  if (wins >= SHRINK_HEAL_AFTER) {
    const healed = Math.min(declared, entry.factor * 1.5);
    gw().shrink.set(recipe.id, { factor: healed, consecutiveSuccesses: 0 });
  } else {
    gw().shrink.set(recipe.id, { factor: entry.factor, consecutiveSuccesses: wins });
  }
}

/**
 * Read the current shrink state for a recipe. Test-only seam.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function __getShrinkStateForTests(recipeId: string): ShrinkEntry | undefined {
  const entry = gw().shrink.get(recipeId);
  return entry ? { ...entry } : undefined;
}

/**
 * Embed a single sub-batch with automatic halving on token-limit errors.
 * If the batch is already at MIN_SUB_BATCH and still fails, throws.
 *
 * Every provider attempt, each half of a split included, holds its own
 * reservation on the ambient BudgetTracker and settles it to the provider's
 * reported usage. Under a cap the hold is the request's input ceiling, which
 * is also what an attempt with unknown usage, or one that may have billed
 * before failing, is charged; uncapped telemetry uses the chars-per-token
 * estimate instead.
 */
async function embedSubBatch(
  texts: string[],
  model: any,
  providerOpts: any,
  expectedDims: number,
  recipe: Recipe,
  modelId: string,
  requestedModelId: string,
  opts?: EmbedOpts,
): Promise<Float32Array[]> {
  const tracker = __budgetStore.getStore() ?? null;
  const capped = tracker?.cap !== undefined;
  const servedModel = `${recipe.id}:${modelId}`;
  const ceiling = embedRequestMaxInputTokens(texts, recipe, modelId);
  const estimate = Math.ceil(texts.reduce((n, text) => n + text.length, 0) / Math.max(recipe.touchpoints.embedding?.chars_per_token ?? DEFAULT_CHARS_PER_TOKEN, 1));
  const charge = capped ? ceiling : estimate;
  return withAdmittedEmbedBatch(tracker, texts, { modelId: servedModel, estimatedInputTokens: charge, maxOutputTokens: 0, kind: 'embed', label: 'gateway.embed' }, opts?.abortSignal,
    slice => embedSubBatch(slice, model, providerOpts, expectedDims, recipe, modelId, requestedModelId, opts), async reservation => {
  const record = { modelId: servedModel, reservation, requestedModelId, embeddingDims: expectedDims, kind: 'embed' as const };
  try {
    // A guard or a cap admits one attempt per hold, so the SDK's hidden retries are off; an uncapped metered page step makes only the attempts it reserved for.
    const maxRetries = hasAIInvocationGuard() || capped ? 0 : opts?.maxRetries ?? tracker?.providerRetries;
    let sent = false;
    const embedUsage = (r: unknown) => { const u = sdkInvocationUsage(r); return u && u.inputTokens > 0 ? u : null; };
    const fitted = (answer: { embeddings: number[][] }) => answer.embeddings.map(e => fitMatryoshkaPrefix(recipe, modelId, e, expectedDims)); // PR #5921
    const wrongWidth = (embeddings: number[][]) => {
      const returned = embeddings.find(e => Array.isArray(e) && e.length !== expectedDims)?.length;
      return returned === undefined ? undefined : embeddingDimMismatchError(modelId, returned, expectedDims, `gbrain migrate --embedding-model ${getEmbeddingModel()} --embedding-dimensions ${returned}`, { provider: recipe.id, baseUrl: gw().config?.base_urls?.[recipe.id], defaultBaseUrl: recipe.base_url_default });
    };
    const call = { operation: 'gateway.embed', kind: 'embedding' as const, model: servedModel, maxInputTokens: ceiling, maxOutputTokens: 0, estimatedInputTokens: estimate, ...(opts?.inputType === 'query' ? { forSearch: true } : {}) };
    const callTransport = () => invokeAI(call, () => askWidthFirst(gw().widthChecks, `${servedModel}:${expectedDims}`, opts?.inputType, opts?.abortSignal, () => (sent = true, _embedTransport({
      model: preflightRetries(model, call),
      values: texts,
      providerOptions: providerOpts,
      // v0.42.20.0 — default a per-SUB-BATCH embed timeout (codex #3: bounding
      // once at embed() top would cap a whole multi-batch import; this is the
      // per-SDK-call scope). Composes with a caller signal (Fix 3's 6s query
      // deadline) — shorter wins.
      abortSignal: withDefaultTimeout(opts?.abortSignal, AI_EMBED_TIMEOUT_MS),
      ...(maxRetries !== undefined ? { maxRetries } : {}),
    }).catch(error => recoverEmbeddingAnswer(error, texts.length) as never)), answer => { const got = fitted(answer); return { fits: got.some(e => e?.length === expectedDims), error: wrongWidth(got) }; }), embedUsage, err => !sent || unbilledEmbedAttempt(recipe.id, err) ? { inputTokens: 0, outputTokens: 0 } : sdkInvocationUsage(err));
    // Carry the threaded input_type across the SDK boundary via
    // __embedInputTypeStore (the adapter strips it from providerOptions —
    // see the store's doc comment). Populated only when dimsProviderOptions
    // actually emitted one, so non-asymmetric paths run store-empty and the
    // fetch shims leave their wire bodies untouched.
    const threadedInputType = providerOpts?.openaiCompatible?.input_type;
    let result;
    try {
      result = await (threadedInputType === 'query' || threadedInputType === 'document'
        ? __embedInputTypeStore.run(threadedInputType, callTransport)
        : callTransport());
    } catch (err) {
      if (!sent) tracker?.release(reservation);
      else recordOnTracker(tracker, { ...record, label: 'gateway.embed.failed', ...failedCallUsage(err, { inputTokens: unbilledEmbedAttempt(recipe.id, err) ? 0 : charge, outputTokens: 0 }) });
      throw err;
    }
    const measured = embedUsage(result)?.inputTokens ?? null;
    recordOnTracker(tracker, { ...record, label: 'gateway.embed', inputTokens: measured ?? charge, outputTokens: 0, estimated: measured === null });

    if (!Array.isArray(result.embeddings) || result.embeddings.length !== texts.length) {
      throw new AIConfigError(
        `Embedding provider returned ${result.embeddings?.length ?? 0} embedding(s) for ${texts.length} input(s).`,
        `Retry the import after checking provider health; partial embedding responses are not safe to index.`,
      );
    }

    const embeddings = fitted(result);
    const widthError = wrongWidth(embeddings);
    if (widthError) throw widthFailure(gw().widthChecks, `${servedModel}:${expectedDims}`, widthError);

    recordSubBatchSuccess(recipe);
    embedRunBreaker()?.settled();
    return embeddings.map((e: number[]) => new Float32Array(e));
  } catch (err) {
    if (isAIInvocationPolicyError(err)) throw err;
    // On token-limit error, tighten the recipe's effective safety factor
    // (so the next embed() pre-splits smaller) and recursively halve THIS
    // batch to make forward progress without dropping work.
    if (isTokenLimitError(err) && texts.length > MIN_SUB_BATCH) {
      shrinkOnMiss(recipe);
      embedRunBreaker()?.settled();
      return splitEmbedHalf(texts, slice => embedSubBatch(slice, model, providerOpts, expectedDims, recipe, modelId, requestedModelId, opts));
    }
    reportEmbeddingAuthFailure(recipe, err);
    throw normalizeAIError(err, `embed(${recipe.id}:${modelId})`, redactKeys, embeddingModelNotFoundHint());
  }
  });
}

/** Embed one text (convenience wrapper). */
export async function embedOne(text: string, opts?: EmbedOpts): Promise<Float32Array> {
  const [v] = await embed([text], opts);
  return v;
}

export async function embedQuery(
  text: string,
  opts?: { embeddingModel?: string; dimensions?: number; abortSignal?: AbortSignal; queryPrefix?: string },
): Promise<Float32Array> {
  // #5691: instruction-style models (Qwen3-Embedding, e5, BGE, nomic) take a
  // query instruction. The caller resolves it per brain (search/query-prefix.ts);
  // documents are never prefixed.
  const input = (opts?.queryPrefix ?? '') + text;
  const cfg = requireConfig();
  const { recipe, modelId } = await resolveEmbeddingProvider(opts?.embeddingModel ?? getEmbeddingModel());
  const dims = opts?.dimensions ?? cfg.embedding_dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  const state = gw();
  const key = queryEmbedCacheKey(recipe.id, modelId, state.cacheTag + (cfg.base_urls?.[recipe.id] ?? ''), dims, input);
  const cached = hasAIInvocationGuard() ? undefined : cachedQueryEmbedding(key);
  if (cached) return cached;
  const generation = queryEmbedGeneration();
  const [v] = await embed([input], {
    inputType: 'query',
    embeddingModel: opts?.embeddingModel,
    dimensions: opts?.dimensions,
    // v0.42.20.0 (Fix 3) — forward a caller deadline so the query-time embed
    // can be bounded BELOW the CLI force-exit; composes with the gateway embed
    // default via withDefaultTimeout (shorter wins).
    abortSignal: opts?.abortSignal,
  });
  if (v && !state.released) storeQueryEmbedding(key, v, generation);
  return v;
}

// ---- Multimodal embedding (v0.27.1) ----

/** Voyage multimodal API caps at 32 inputs per request. */
const MULTIMODAL_BATCH_SIZE = 32;
/** Voyage caps each image at 20MB; the caller enforces, this is documentation. */
const MULTIMODAL_MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/**
 * v0.27.1: embed multimodal inputs (images today; video keyframes once
 * Voyage 3.5 multimodal ships). Routes to the recipe's multimodal endpoint
 * via direct fetch — Vercel AI SDK has no multimodal-embedding abstraction
 * yet so we bypass it. Reuses the existing API-key resolution and
 * dim-mismatch error pattern from embed().
 *
 * Today: Voyage-only. Other recipes throw AIConfigError pointing at the
 * v0.28+ TODOs that add OpenAI/Cohere multimodal.
 *
 * Returns one Float32Array per input, in input order.
 *
 * Empty input → returns []. Preserves the `embed([])` contract.
 */
export async function embedMultimodal(
  inputs: MultimodalInput[],
  opts: EmbedMultimodalOpts = {},
): Promise<Float32Array[]> {
  refuseUnscoped();
  if (!inputs || inputs.length === 0) return [];
  // Fix wave 13 P1.18: reserve on the ambient tracker before any provider call,
  // as embed() does. An image is reserved at the provider's per-input maximum
  // (MULTIMODAL_IMAGE_TOKEN_CEILING) and settled at the provider's reported
  // tokens when it reports them, so a cap is never crossed by an estimate.
  const tracker = __budgetStore.getStore() ?? null;
  if (!tracker) return embedMultimodalUnmetered(inputs, opts);
  const modelStr = requireConfig().embedding_multimodal_model ?? getEmbeddingModel();
  const { parsed, recipe } = resolveRecipe(modelStr);
  configFor(recipe, 'embedding');
  const mmModelId = `${recipe.id}:${parsed.modelId}`;
  const charsPerToken = Math.max(recipe.touchpoints.embedding?.chars_per_token ?? DEFAULT_CHARS_PER_TOKEN, 1);
  const estimatedInputTokens = inputs.reduce((n, input) => n + (input.kind === 'text' ? Math.ceil(input.text.length / charsPerToken) : MULTIMODAL_IMAGE_TOKEN_CEILING), 0);
  const reservation = await admitSingleEmbedReservation(tracker, { modelId: mmModelId, estimatedInputTokens, maxOutputTokens: 0, kind: 'embed', label: 'gateway.multimodal' }, opts.abortSignal);
  const usage: { reportedTokens: number; allReported: boolean; sent: boolean } = { reportedTokens: 0, allReported: true, sent: false };
  try {
    const out = await embedMultimodalUnmetered(inputs, opts, usage);
    const exact = usage.allReported && usage.reportedTokens > 0;
    recordOnTracker(tracker, { modelId: mmModelId, reservation, requestedModelId: modelStr, kind: 'embed', label: 'gateway.multimodal',
      inputTokens: exact ? usage.reportedTokens : Math.max(usage.reportedTokens, estimatedInputTokens), outputTokens: 0, estimated: !exact });
    return out;
  } catch (err) {
    if (!usage.sent) tracker.release(reservation);
    else recordOnTracker(tracker, { modelId: mmModelId, reservation, requestedModelId: modelStr, kind: 'embed', label: 'gateway.multimodal.failed',
      inputTokens: Math.max(usage.reportedTokens, estimatedInputTokens), outputTokens: 0, failed: true, estimated: true });
    throw err;
  }
}

async function embedMultimodalUnmetered(
  inputs: MultimodalInput[],
  opts: EmbedMultimodalOpts,
  usage: { reportedTokens: number; allReported: boolean; sent?: boolean } = { reportedTokens: 0, allReported: false },
): Promise<Float32Array[]> {

  const cfg = requireConfig();
  // Prefer embedding_multimodal_model when set, so brains using OpenAI for
  // text embeddings can route multimodal to Voyage without changing the
  // primary embedding_model. Falls back to embedding_model for single-model setups.
  const modelStr = cfg.embedding_multimodal_model ?? getEmbeddingModel();
  const { parsed, recipe } = resolveRecipe(modelStr);
  configFor(recipe, 'embedding');
  const touchpoint = recipe.touchpoints.embedding;
  if (!touchpoint?.supports_multimodal) {
    throw new AIConfigError(
      `Recipe ${recipe.id} (${parsed.modelId}) does not support multimodal embedding.`,
      `Set embedding_multimodal_model to route multimodal separately from text embeddings.\n` +
      `Today: voyage:voyage-multimodal-3. OpenAI / Cohere multimodal support is on the roadmap.`,
    );
  }
  // v0.28.11: model-level validation. supports_multimodal is recipe-scoped, so
  // a recipe like Voyage that mixes text-only models with one multimodal model
  // would otherwise let `voyage:voyage-3-large` through and fail at the
  // /multimodalembeddings endpoint. When the recipe declares an explicit
  // multimodal_models allow-list, enforce it pre-flight.
  if (touchpoint.multimodal_models && !touchpoint.multimodal_models.includes(parsed.modelId)) {
    throw new AIConfigError(
      `${recipe.id}:${parsed.modelId} is not a multimodal-capable model.`,
      `Use one of: ${touchpoint.multimodal_models.map(m => `${recipe.id}:${m}`).join(', ')}.`,
    );
  }

  // v0.34.1 (#875): route by recipe.implementation so openai-compat
  // providers (LiteLLM, Anyscale, vLLM, etc.) reach the standard
  // /embeddings endpoint with multimodal content arrays. The Voyage
  // recipe is `openai-compat` per tier but uses its own /multimodalembeddings
  // path, so we still branch on recipe.id for that one.
  if (recipe.id !== 'voyage' && recipe.implementation === 'openai-compatible') {
    return embedMultimodalOpenAICompat(inputs, recipe, parsed.modelId, cfg, opts, usage);
  }
  if (recipe.id !== 'voyage') {
    throw new AIConfigError(
      `Multimodal embedding for recipe ${recipe.id} (${recipe.implementation}) is not implemented yet. ` +
      `Today: voyage (own endpoint), openai-compatible recipes (standard /embeddings with content arrays).`,
    );
  }

  const apiKey = cfg.env[recipe.auth_env?.required[0] ?? 'VOYAGE_API_KEY'];
  if (!apiKey) {
    throw new AIConfigError(
      `${recipe.name} requires ${recipe.auth_env?.required[0]} for multimodal embedding.${savedKeyNote(recipe.auth_env?.required[0])}`,
      recipe.setup_hint,
    );
  }
  const baseUrl = cfg.base_urls?.[recipe.id] ?? recipe.base_url_default;
  if (!baseUrl) {
    throw new AIConfigError(
      `${recipe.name} requires a base URL for multimodal embedding.`,
      recipe.setup_hint,
    );
  }

  const expected = cfg.embedding_dimensions ?? DEFAULT_EMBEDDING_DIMENSIONS;
  // Voyage multimodal returns 1024 dims. If the brain is configured for a
  // different `embedding` column dim (e.g. OpenAI 1536 text), the dual-column
  // schema lets text live in `embedding` (1536) and images in
  // `embedding_image` (1024). The gateway-level dim assertion only fires when
  // the caller is targeting the primary `embedding` column; for image rows
  // landing in `embedding_image` the column itself is fixed at 1024.
  const targetDims = 1024;

  // v0.36 (D22-2): thread Voyage's retrieval input_type discipline through.
  // Default 'document' preserves pre-v0.36 ingest behavior.
  const inputType = opts.inputType ?? 'document';

  // Batch in groups of 32 (Voyage's published max). Each batch is one HTTP
  // call; results concatenate in input order.
  const allEmbeddings: Float32Array[] = [];
  for (let i = 0; i < inputs.length; i += MULTIMODAL_BATCH_SIZE) {
    const batch = inputs.slice(i, i + MULTIMODAL_BATCH_SIZE);
    const body = {
      inputs: batch.map(input => ({
        // Voyage's documented content shape supports both image and text
        // entries. v0.36 cross-modal: text variant for query embedding.
        content: [
          input.kind === 'text'
            ? { type: 'text', text: input.text }
            : {
              type: 'image_base64',
              image_base64: `data:${input.mime};base64,${input.data}`,
            },
        ],
      })),
      model: parsed.modelId,
      input_type: inputType,
    };

    let res: Response;
    try {
      res = await invokeAI({ operation: 'gateway.multimodal', kind: 'multimodal', model: `${recipe.id}:${parsed.modelId}` }, () => (usage.sent = true, fetch(`${baseUrl}/multimodalembeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(body),
        // v0.42.20.0 (codex #4) — per-request multimodal timeout (direct fetch
        // bypasses the SDK abortSignal).
        signal: AbortSignal.timeout(AI_MULTIMODAL_TIMEOUT_MS),
      })), responseInvocationUsage);
    } catch (err) {
      if (isAIInvocationPolicyError(err)) throw err;
      throw normalizeAIError(err, `embedMultimodal(${recipe.id}:${parsed.modelId})`, redactKeys);
    }

    if (!res.ok) {
      const text = redactKeys(await res.text().catch(() => ''));
      if (res.status === 401 || res.status === 403) {
        reportEmbeddingAuthFailure(recipe, { status: res.status });
        throw new AIConfigError(
          `Voyage multimodal returned ${res.status}: ${text || 'auth failed'}.`,
          `Re-export ${recipe.auth_env?.required[0]} or rotate the key at ${recipe.auth_env?.setup_url}.`,
        );
      }
      // 429 / 5xx are transient; let the caller retry.
      throw new AITransientError(
        `Voyage multimodal returned ${res.status}: ${text || 'transient error'}.`,
      );
    }

    let parsedBody: { data?: Array<{ embedding: number[]; index?: unknown }>; usage?: { total_tokens?: unknown } };
    try {
      parsedBody = (await res.json()) as { data?: Array<{ embedding: number[]; index?: unknown }>; usage?: { total_tokens?: unknown } };
    } catch (err) {
      throw new AITransientError(
        `Voyage multimodal returned malformed JSON: ${err instanceof Error ? err.message : String(err)}.`,
      );
    }
    const reported = parsedBody.usage?.total_tokens;
    if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) usage.reportedTokens += reported;
    else usage.allReported = false;
    if (!parsedBody.data || !Array.isArray(parsedBody.data) || parsedBody.data.length !== batch.length) {
      throw new AITransientError(
        `Voyage multimodal returned unexpected payload shape (expected ${batch.length} embeddings).`,
      );
    }

    for (const row of orderEmbeddingRowsByIndex(parsedBody.data, batch.length, 'Voyage multimodal').rows) {
      if (!row || !Array.isArray(row.embedding) || row.embedding.length !== targetDims) {
        throw new AIConfigError(
          `Voyage multimodal returned ${row?.embedding?.length ?? 0}-dim vector; expected ${targetDims}.`,
          `Voyage multimodal-3 is fixed at 1024 dims. Brain primary embedding dim is ${expected} ` +
          `(used by the text path). Image vectors land in content_chunks.embedding_image (1024).`,
        );
      }
      allEmbeddings.push(new Float32Array(row.embedding));
    }
  }

  return screenAlignedEmbeddings(allEmbeddings, `${recipe.id}:${parsed.modelId}`);
}

// Documentation pointer: callers must size-check before calling. Voyage caps
// each input at MULTIMODAL_MAX_IMAGE_BYTES (20MB). importImageFile enforces
// this and routes oversize files to sync_failures.jsonl.
void MULTIMODAL_MAX_IMAGE_BYTES;

/**
 * v0.34.1 (#875): multimodal embedding via the standard OpenAI-compatible
 * `/embeddings` endpoint. Many providers fronted by LiteLLM (Anyscale, vLLM,
 * native OpenAI fed multimodal models) accept content arrays where each
 * element is either `{type: "input_text", text: "..."}` or
 * `{type: "image_url", image_url: {url: "data:..."}}` and return the same
 * `{data: [{embedding: number[]}, ...]}` shape as text embeddings.
 *
 * Routing comes from gateway.embedMultimodal when the recipe's implementation
 * is 'openai-compatible' and recipe.id is not 'voyage' (which has its own
 * /multimodalembeddings path).
 *
 * D12 dim validation: the response is checked against the recipe's
 * declared `default_dims` or the brain's `embedding_dimensions` config.
 * Mismatch throws AIConfigError with a paste-ready hint pointing at the
 * model picker — preferable to a silent corrupt-storage failure when the
 * brain's vector(N) column rejects the row.
 */
async function embedMultimodalOpenAICompat(
  inputs: MultimodalInput[],
  recipe: Recipe,
  modelId: string,
  cfg: AIGatewayConfig,
  opts: EmbedMultimodalOpts = {},
  usage?: { reportedTokens: number; allReported: boolean; sent?: boolean },
): Promise<Float32Array[]> {
  // Auth resolution via the gateway's canonical helper so LiteLLM-style
  // optional-auth recipes (Authorization: Bearer LITELLM_API_KEY) and
  // hard-required-auth recipes (OpenAI Authorization: Bearer
  // OPENAI_API_KEY) both work via the same code path. Throws AIConfigError
  // when required env is missing.
  const authResult = recipe.resolveAuth
    ? recipe.resolveAuth(cfg.env)
    : defaultResolveAuth(recipe, cfg.env, 'embedding');
  const baseUrl = cfg.base_urls?.[recipe.id] ?? recipe.base_url_default;
  if (!baseUrl) {
    throw new AIConfigError(
      `${recipe.name} requires a base URL for multimodal embedding.`,
      recipe.setup_hint,
    );
  }

  // D12 — dim validation. Prefer the recipe's declared dims for THIS model
  // (per-model model_dims first, then default_dims — #4114); fall back to
  // the brain's configured embedding_dimensions. If neither is known
  // (LiteLLM recipe with default_dims=0 and no config override), we skip
  // the dim check rather than fabricate an expected value — the engine's
  // vector(N) column will reject mismatched rows at INSERT time with a
  // clearer error than anything we could throw here.
  const recipeDims = embeddingDimsForModel(recipe, modelId);
  const expectedDims = recipeDims > 0
    ? recipeDims
    : (cfg.embedding_dimensions ?? 0);

  // Send each input as one /embeddings request. Most providers cap the
  // number of inputs per call at the text-embedding batch limit, but the
  // multimodal content array varies per provider. Single-input requests
  // are the safe lowest common denominator; LiteLLM's proxy backend
  // batches internally if it can.
  // v0.36 (D22-2): inputType opt threaded for symmetry with the Voyage path.
  // Most openai-compatible proxies don't forward this field, but recording
  // it in the body keeps LiteLLM-style providers that DO accept it correct.
  const inputType = opts.inputType ?? 'document';

  const allEmbeddings: Float32Array[] = [];
  for (const input of inputs) {
    const body: Record<string, unknown> = {
      model: modelId,
      input: [
        input.kind === 'text'
          ? { type: 'input_text', text: input.text }
          : {
            // OpenAI's documented multimodal content shape. The data-URL
            // form embeds the image bytes inline so the proxy doesn't need
            // network access to fetch the image.
            type: 'image_url',
            image_url: { url: `data:${input.mime};base64,${input.data}` },
          },
      ],
      input_type: inputType,
    };

    let res: Response;
    try {
      res = await invokeAI({ operation: 'gateway.multimodal', kind: 'multimodal', model: `${recipe.id}:${modelId}` }, () => ((usage && (usage.sent = true)), fetch(`${baseUrl}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          [authResult.headerName]: authResult.token,
        },
        body: JSON.stringify(body),
        // v0.42.20.0 (codex #4) — per-request multimodal timeout (direct fetch).
        signal: AbortSignal.timeout(AI_MULTIMODAL_TIMEOUT_MS),
      })), responseInvocationUsage);
    } catch (err) {
      if (isAIInvocationPolicyError(err)) throw err;
      throw normalizeAIError(err, `embedMultimodal(${recipe.id}:${modelId})`, redactKeys);
    }

    if (!res.ok) {
      const text = redactKeys(await res.text().catch(() => ''));
      if (res.status === 401 || res.status === 403) {
        reportEmbeddingAuthFailure(recipe, { status: res.status });
        const requiredKey = recipe.auth_env?.required[0];
        throw new AIConfigError(
          `${recipe.name} multimodal returned ${res.status}: ${text || 'auth failed'}.`,
          requiredKey
            ? `Re-export ${requiredKey} or rotate the key at ${recipe.auth_env?.setup_url ?? recipe.setup_hint}.`
            : recipe.setup_hint,
        );
      }
      // Surface the upstream error verbatim — 400s here usually mean the
      // proxied model doesn't support multimodal input. The error text is
      // the user's best signal for picking a different model id.
      throw new AITransientError(
        `${recipe.name} multimodal returned ${res.status}: ${text || 'transient error'}.`,
      );
    }

    let parsedBody: { data?: Array<{ embedding: number[]; index?: unknown }>; usage?: { total_tokens?: unknown; prompt_tokens?: unknown } };
    try {
      parsedBody = (await res.json()) as { data?: Array<{ embedding: number[]; index?: unknown }>; usage?: { total_tokens?: unknown; prompt_tokens?: unknown } };
    } catch (err) {
      throw new AITransientError(
        `${recipe.name} multimodal returned malformed JSON: ${err instanceof Error ? err.message : String(err)}.`,
      );
    }
    if (usage) {
      const reported = parsedBody.usage?.total_tokens ?? parsedBody.usage?.prompt_tokens;
      if (typeof reported === 'number' && Number.isFinite(reported) && reported > 0) usage.reportedTokens += reported;
      else usage.allReported = false;
    }
    if (!parsedBody.data || !Array.isArray(parsedBody.data) || parsedBody.data.length !== 1) {
      const msg = Array.isArray(parsedBody.data) && parsedBody.data.length > 1 ? `returned ${parsedBody.data.length} embeddings (expected 1).` : 'returned no embeddings (expected 1).';
      throw new AITransientError(`${recipe.name} multimodal ${msg}`);
    }

    const [row] = orderEmbeddingRowsByIndex(parsedBody.data, 1, `${recipe.name} multimodal`).rows;
    if (!row || !Array.isArray(row.embedding)) {
      throw new AITransientError(
        `${recipe.name} multimodal returned non-array embedding payload.`,
      );
    }
    // D12 — dim validation. Throw EmbedDimensionMismatchError-shape error
    // (AIConfigError with model id + observed + expected so the operator
    // can diagnose and pick a compatible model OR adjust the brain's
    // embedding_dimensions config). Skip the check when expectedDims=0
    // (no recipe declaration AND no config override).
    if (expectedDims > 0 && row.embedding.length !== expectedDims) {
      throw new AIConfigError(
        `${recipe.id}:${modelId} returned ${row.embedding.length}-dim vector; expected ${expectedDims}.`,
        `The brain's embedding column is fixed at ${expectedDims} dims; this model is incompatible. ` +
        `Either pick a model that returns ${expectedDims} dims, OR set --embedding-dimensions ${row.embedding.length} ` +
        `and reinitialize the embedding column at the new width.`,
      );
    }
    allEmbeddings.push(new Float32Array(row.embedding));
  }

  return screenAlignedEmbeddings(allEmbeddings, `${recipe.id}:${modelId}`);
}

// ---- v0.36 cross-modal wave: query-side multimodal embedding + safe variant ----

/**
 * Embed a TEXT query through the configured multimodal model.
 *
 * Routes through `embedding_multimodal_model` (defaults to Voyage multimodal-3)
 * so the resulting vector lives in the multimodal embedding space — the same
 * space the brain's `embedding_image` column was populated into. A text
 * query embedded here can match image chunks (Phase 1 of the cross-modal
 * wave) and, post Phase 3 reindex, text chunks in the unified column.
 *
 * Threads `inputType: 'query'` (D22-2) so Voyage routes to the retrieval
 * half of its asymmetric embedding space.
 *
 * Sibling of v0.35.0.0's `embedQuery(text)`, which uses the TEXT embedding
 * model (typically OpenAI text-embedding-3-large at 1536d or 2560d, NOT
 * compatible with the 1024d multimodal column).
 */
export async function embedQueryMultimodal(text: string): Promise<Float32Array> {
  const [vec] = await embedMultimodal([{ kind: 'text', text }], { inputType: 'query' });
  if (!vec) {
    throw new AITransientError('embedQueryMultimodal: gateway returned no vector for non-empty text input');
  }
  return vec;
}

/**
 * Embed an IMAGE as a query through the configured multimodal model.
 *
 * Sibling of `embedQueryMultimodal(text)` for the Phase 2 image-as-query
 * path. The image bytes must already be loaded and base64-encoded by the
 * caller (see `src/core/search/image-loader.ts` for the SSRF-defended
 * loader). Threads `inputType: 'query'` so Voyage routes to the
 * retrieval half of its asymmetric space.
 */
export async function embedQueryMultimodalImage(
  input: { data: string; mime: string },
): Promise<Float32Array> {
  const [vec] = await embedMultimodal(
    [{ kind: 'image_base64', data: input.data, mime: input.mime }],
    { inputType: 'query' },
  );
  if (!vec) {
    throw new AITransientError('embedQueryMultimodalImage: gateway returned no vector');
  }
  return vec;
}

/**
 * Partial-failure-aware variant of `embedMultimodal`.
 *
 * The default `embedMultimodal()` throws on first failure to preserve the
 * pre-v0.36 contract (used by `importImageFile` which can't proceed on
 * partial data). Phase 3 `reindex --multimodal` ingests many thousands
 * of chunks and CAN make forward progress with partial results — it
 * uses this variant so a 401 on chunk 87K doesn't discard the 31
 * already-computed embeddings in that batch.
 *
 * Strategy:
 *   1. Try the full input set via `embedMultimodal`. On success, return.
 *   2. On AIConfigError (permanent), surface every input as failed —
 *      the misconfig isn't going to fix itself by retrying smaller.
 *   3. On AITransientError or other thrown error, split-and-retry
 *      via binary search. Single-input attempts that fail are recorded
 *      in `failedIndices` and skipped.
 *
 * Returns `MultimodalBatchResult` with parallel-indexed `embeddings`
 * (undefined for failed slots) and a `failedIndices` array.
 */
export async function embedMultimodalSafe(
  inputs: MultimodalInput[],
  opts: EmbedMultimodalOpts = {},
): Promise<MultimodalBatchResult> {
  if (!inputs || inputs.length === 0) {
    return { embeddings: [], failedIndices: [] };
  }

  const embeddings: Array<Float32Array | undefined> = new Array(inputs.length).fill(undefined);
  const failedIndices: number[] = [];
  let lastError: Error | undefined;

  async function attempt(startIdx: number, items: MultimodalInput[]): Promise<void> {
    if (items.length === 0) return;
    try {
      const vecs = await embedMultimodal(items, opts);
      for (let i = 0; i < vecs.length; i++) {
        embeddings[startIdx + i] = vecs[i];
      }
      return;
    } catch (err) {
      if (isAIInvocationPolicyError(err)) throw err;
      lastError = err instanceof Error ? err : new Error(String(err));
      if (isEmbeddingZeroNormError(err)) {
        err.vectors.forEach((v, i) => { if (v) embeddings[startIdx + i] = v; else failedIndices.push(startIdx + i); });
        return;
      }
      // AIConfigError = permanent misconfig. Retrying smaller won't help.
      if (lastError instanceof AIConfigError) {
        for (let i = 0; i < items.length; i++) failedIndices.push(startIdx + i);
        return;
      }
      // Single input that failed — record and move on.
      if (items.length === 1) {
        failedIndices.push(startIdx);
        return;
      }
      // Binary-search split. Each half gets its own retry.
      const mid = Math.floor(items.length / 2);
      await attempt(startIdx, items.slice(0, mid));
      await attempt(startIdx + mid, items.slice(mid));
    }
  }

  await attempt(0, inputs);
  failedIndices.sort((a, b) => a - b);

  return { embeddings, failedIndices, lastError };
}

// ---- Expansion ----

async function resolveExpansionProvider(modelStr: string): Promise<{ model: any; recipe: Recipe; modelId: string }> {
  await discoverBeforeOpenAICall(modelStr);
  const { parsed, recipe } = resolveRecipe(modelStr);
  assertTouchpoint(recipe, 'expansion', parsed.modelId);
  const cfg = configFor(recipe, 'expansion');

  const cacheKey = `exp:${recipe.id}:${parsed.modelId}:${cfg.base_urls?.[recipe.id] ?? ''}`;
  const cached = gw().modelCache.get(cacheKey);
  if (cached) return { model: cached, recipe, modelId: parsed.modelId };

  const model = instantiateExpansion(recipe, parsed.modelId, cfg);
  gw().modelCache.set(cacheKey, model);
  return { model, recipe, modelId: parsed.modelId };
}

function instantiateExpansion(recipe: Recipe, modelId: string, cfg: AIGatewayConfig): any {
  switch (recipe.implementation) {
    case 'native-openai': {
      const apiKey = cfg.env.OPENAI_API_KEY;
      if (!apiKey) throw missingKeyError('OpenAI expansion', 'OPENAI_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('openai', cfg);
      return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'native-google': {
      const apiKey = cfg.env.GOOGLE_GENERATIVE_AI_API_KEY;
      if (!apiKey) throw missingKeyError('Google expansion', 'GOOGLE_GENERATIVE_AI_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('google', cfg);
      return createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'native-anthropic': {
      const apiKey = cfg.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw missingKeyError('Anthropic expansion', 'ANTHROPIC_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('anthropic', cfg);
      return createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'claude-cli': {
      // The CLI handles its own auth (OAuth session); spawn the subprocess
      // directly via the same LanguageModelV2 implementation chat uses. There
      // is no separate expansion path because claude-cli does not declare a
      // separate expansion touchpoint — but routing here keeps the switch
      // exhaustive and lets a future expansion touchpoint use the same code.
      const { ClaudeCliLanguageModel } = require('./providers/claude-cli-language-model.ts');
      return new ClaudeCliLanguageModel(modelId);
    }
    case 'openai-compatible': {
      // D12=A: unified auth via Recipe.resolveAuth (or default).
      const auth = applyResolveAuth(recipe, cfg, 'expansion');
      // v0.32: env-templated base URL + optional fetch wrapper.
      const compat = applyOpenAICompatConfig(recipe, cfg);
      return createOpenAICompatible({
        name: recipe.id,
        baseURL: compat.baseURL,
        ...(compat.fetch ? { fetch: compat.fetch } : {}),
        ...auth,
        supportsStructuredOutputs: recipeSupportsStructuredOutputs(recipe),
      }).languageModel(modelId);
    }
  }
}

const ExpansionSchema = z.object({
  queries: z.array(z.string()).min(1).max(5),
});

/**
 * Recover expansion queries from a schemaless model response. Used by the
 * openai-compatible expansion paths: a tolerant JSON decode plus schema
 * validation pulls the `queries` array out of the model's text (the prompt
 * pins it to a bare JSON object). Returns null when the text carries no valid
 * `{ queries: string[] }` object.
 *
 * @internal exported for tests.
 */
export function parseExpansionResponse(text: string): string[] | null {
  const parsed = ExpansionSchema.safeParse(parseLlmJson<unknown>(text));
  return parsed.success ? parsed.data.queries : null;
}

// #4121 — pessimistic accounting constants for uninstrumented-path failures.
// Expansion returns a 3-4 item JSON array; OCR of a single image is bounded
// by the image token cost, NOT its base64 length (bytes are not tokens).
const EXPANSION_FAILED_PESSIMISTIC_OUTPUT_TOKENS = 512;


/**
 * #4121 — the v6/legacy AI-SDK usage shapes (`inputTokens|promptTokens`,
 * `outputTokens|completionTokens`) have exactly ONE home. Used by chat()'s
 * success path and every expand()/OCR record.
 */
function normalizeSdkUsage(usage: unknown): { inputTokens: number; outputTokens: number } {
  const u = (usage ?? {}) as Record<string, unknown>;
  // First FINITE field wins (adversarial F9): `??` only skips null/undefined,
  // so a NaN v6 field would shadow a REAL legacy promptTokens value — and an
  // unguarded NaN poisons the tracker's running total, failing every later
  // cap check open. Fall through NaN to the legacy field, then to 0.
  const firstFinite = (...vals: unknown[]): number => {
    for (const v of vals) {
      if (v === null || v === undefined) continue;
      const n = Number(v);
      if (Number.isFinite(n)) return n;
    }
    return 0;
  };
  return {
    inputTokens: firstFinite(u.inputTokens, u.promptTokens),
    outputTokens: firstFinite(u.outputTokens, u.completionTokens),
  };
}

/**
 * Expand a search query into up to 4 related queries.
 * Returns the original query PLUS expansions. On failure, returns just the original.
 * Caller is responsible for sanitizing the query (prompt-injection boundary stays in expansion.ts).
 */
export async function expand(query: string): Promise<string[]> {
  refuseUnscoped();
  if (!query || !query.trim()) return [query];
  if (!isAvailable('expansion')) return [query];

  // Guardrail seam: classify the query before the expansion model call.
  await classifyGatewayGuardrail({
    hook: 'ai_gateway.expand',
    content: query,
    metadata: { query_chars: query.length },
  });

  const expansionPrompt = buildExpansionPrompt(query);

  // #4121: expand() calls generateObject/generateText directly and never
  // goes through chat()'s _recordBudget closure, so every expansion LLM
  // call was invisible to BudgetTracker — spend happened but was never
  // recorded, even inside a withBudgetTracker() scope. Resolve the ambient
  // tracker once and record EVERY call site below — successes with the
  // normalized SDK usage, failures with the pessimistic fallback under the
  // '.failed' label (a rejected structured-output attempt still billed
  // provider tokens; the viaText fallback then bills its own call, so one
  // expand() can legitimately produce TWO records). Fail-open (no tracker →
  // no-op) and swallow BudgetExhausted the same way chat()'s _recordBudget
  // does — TX1 surfaces on the NEXT reserve(), not here. The fallback's
  // record is an extra attempt of the same operation (countsAsCall: false).
  const tracker = getCurrentBudgetTracker();
  const estimatedPromptTokens = estimateChatInputTokens({
    messages: [{ content: expansionPrompt }],
  });

  const deadline = callDeadline(resolveAiTimeoutMs('GBRAIN_AI_EXPANSION_TIMEOUT_MS', EXPANSION_TIMEOUT_MS)); // #12603: search waits for this
  try {
    await deadline.within(discoverBeforeOpenAICall(gw().config?.expansion_model));
    const requestedModelId = getExpansionModel();
    const { model, recipe, modelId } = await deadline.within(resolveExpansionProvider(requestedModelId));
    const modelLabel = `${recipe.id}:${modelId}`;
    // #7176: a successful expansion is also a chat_usage_log row, phase 'expansion'.
    const recordExpansionUsage = (usage: unknown, countsAsCall: boolean): void => {
      const { inputTokens, outputTokens } = normalizeSdkUsage(usage);
      recordOnTracker(tracker, { modelId: modelLabel, requestedModelId, label: 'gateway.expand', countsAsCall, inputTokens, outputTokens });
      recordChatUsage({ model: modelLabel, provider: recipe.id, phase: 'expansion', usage: { input_tokens: inputTokens, output_tokens: outputTokens } });
    };
    const recordExpansionFailure = (err: unknown, countsAsCall: boolean): void =>
      recordOnTracker(tracker, {
        modelId: modelLabel,
        requestedModelId,
        label: 'gateway.expand.failed',
        countsAsCall,
        ...failedCallUsage(err, { inputTokens: estimatedPromptTokens, outputTokens: EXPANSION_FAILED_PESSIMISTIC_OUTPUT_TOKENS }),
      });

    let expansions: string[];

    // Schemaless text path for openai-compatible backends whose structured-output
    // support is unknown: the AI SDK can't send a json_schema response_format
    // there, so generateObject would warn and silently degrade. generateText + a
    // tolerant parse recovers the queries instead.
    const viaText = async (countsAsCall = true): Promise<string[]> => {
      let textResult: Awaited<ReturnType<GenerateTextFn>>;
      try {
        textResult = await deadline.within(guardedExpansion(modelLabel, _generateTextTransport, {
          model,
          abortSignal: deadline.signal,
          prompt: expansionPrompt,
        }));
      } catch (err) {
        if (isAIInvocationPolicyError(err)) throw err;
        recordExpansionFailure(err, countsAsCall); // failed call still billed upstream
        throw err; // outer catch degrades to [query]
      }
      recordExpansionUsage(textResult.usage, countsAsCall);
      return parseExpansionResponse(textResult.text) ?? [];
    };

    if (recipe.implementation === 'claude-cli') {
      // claude-cli is NOT structured-output capable, despite being a 'native'
      // tier recipe. ClaudeCliLanguageModel.doGenerate ignores
      // `options.responseFormat` entirely (it renders prompt → `claude
      // --print` subprocess → text), so generateObject's json_schema request
      // is dropped on the floor and the CLI answers with markdown-fenced
      // JSON as ordinary text. generateObject (ai@6) then throws
      // NoObjectGeneratedError on the fenced text; the outer catch swallows
      // it without a warn line (only AIConfigError is reported) and expansion
      // silently degrades to the bare query — on EVERY call, after paying for
      // the subprocess round trip. The native branch below has no viaText
      // fallback to catch it.
      //
      // The schemaless text path handles this exact shape: parseLlmJson
      // strips ```json fences (src/core/llm-json.ts) before the
      // ExpansionSchema validation. Same recovery the openai-compatible
      // branches already rely on, reached by implementation rather than by
      // capability flag because claude-cli's transport — not its model — is
      // what cannot carry a schema.
      expansions = await viaText();
    } else if (recipe.implementation !== 'openai-compatible') {
      // Native providers (Anthropic, OpenAI, Google) support generateObject's
      // structured output natively — unchanged path.
      // (Typed structurally: ReturnType<GenerateObjectFn> erases the schema
      // generic, so `object` would be `{}`.)
      let result: { object?: unknown; usage?: unknown };
      try {
        result = await deadline.within(guardedExpansion(modelLabel, _generateObjectTransport, {
          model,
          schema: ExpansionSchema,
          // Name the schema. On the native-anthropic path the SDK turns the schema
          // into a tool, and without a name+description that tool carries no
          // `description` field. api.anthropic.com tolerates that; an
          // Anthropic-COMPATIBLE endpoint need not, and at least one (z.ai/GLM)
          // then ignores `tool_choice: {type:'tool'}` and answers with
          // markdown-fenced JSON as ordinary text. Measured 3/3 deterministic both
          // ways against z.ai: with a description, 3/3 tool_use; without it, 3/3
          // end_turn+text. generateObject then sees no object, `result.object` is
          // undefined, and expansion degrades to the bare query — on EVERY call,
          // with no error line, because the catch below only reports AIConfigError.
          // The two openai-compatible branches already recover via viaText(); this
          // native branch has no such fallback, so naming the schema is its only
          // guard.
          schemaName: 'query_expansions',
          schemaDescription: 'The rewritten search queries used to retrieve relevant documents.',
          abortSignal: deadline.signal,
          prompt: expansionPrompt,
        }));
      } catch (err) {
        if (isAIInvocationPolicyError(err)) throw err;
        recordExpansionFailure(err, true);
        throw err; // outer catch degrades to [query]
      }
      recordExpansionUsage(result.usage, true);
      const parsed = ExpansionSchema.safeParse(result.object);
      expansions = parsed.success ? parsed.data.queries : [];
    } else if (recipeSupportsStructuredOutputs(recipe) && !gw().structuredOutputRejected.has(recipe.id)) {
      // openai-compatible backend that honors strict json_schema: request the
      // schema (strict validation), and fall back to the text path if it is
      // rejected at call time so a mis-declared capability never drops expansion.
      try {
        const result = await deadline.within(guardedExpansion(modelLabel, _generateObjectTransport, {
          model,
          schema: ExpansionSchema,
          // Same schema name+description as the native branch above: an
          // Anthropic-compatible endpoint reached through this lane can hinge
          // its tool_choice compliance on the tool carrying a description
          // (the z.ai/GLM failure mode), and naming costs nothing elsewhere.
          schemaName: 'query_expansions',
          schemaDescription: 'The rewritten search queries used to retrieve relevant documents.',
          abortSignal: deadline.signal,
          prompt: expansionPrompt,
        }));
        recordExpansionUsage(result.usage, true);
        const parsed = ExpansionSchema.safeParse(result.object);
        expansions = parsed.success ? parsed.data.queries : [];
      } catch (err) {
        if (isAIInvocationPolicyError(err)) throw err;
        // The rejected structured attempt billed real tokens — record it before the fallback bills its own call (two records, both true).
        recordExpansionFailure(err, true);
        if (deadline.signal.aborted) throw err; // out of time says nothing about the capability, and leaves none for the fallback
        // Adversarial F5: don't re-pay this attempt on every call — the
        // capability mis-declaration is stable for the process lifetime.
        gw().structuredOutputRejected.add(recipe.id);
        expansions = await viaText(false);
      }
    } else {
      // openai-compatible backend, structured-output support unknown: skip the
      // json_schema attempt entirely (no SDK warning, no silent degradation).
      expansions = await viaText();
    }

    // Deduplicate + include the original query
    const seen = new Set<string>();
    const all = [query, ...expansions].filter(q => {
      const k = q.toLowerCase().trim();
      if (seen.has(k)) return false;
      seen.add(k);
      return !!q.trim();
    });
    return all;
  } catch (err) {
    if (isAIInvocationPolicyError(err)) throw err;
    // Expansion is best-effort: on failure, fall back to the original query alone.
    const normalized = normalizeAIError(err, `expand(${gw().config?.expansion_model ?? ''})`, redactKeys, gatewayModelNotFoundHint('expansion', gw().config?.expansion_model ?? ''));
    if (normalized instanceof AIConfigError) {
      console.warn(`[ai.gateway] expansion disabled: ${normalized.message}`);
    } else if (deadline.signal.aborted) {
      console.warn(`[ai.gateway] query expansion got no answer in time (GBRAIN_AI_EXPANSION_TIMEOUT_MS, default ${EXPANSION_TIMEOUT_MS} ms); searching the original query only`);
    }
    return [query];
  }
}

// ---- OCR (v0.27.1, cherry-1) ----

/**
 * Cherry-1: opt-in OCR pass for ingested images. Uses the configured
 * `embedding_image_ocr_model` when set (#4107), else the expansion model
 * (default: DEFAULT_EXPANSION_MODEL), with a prompt explicitly
 * instructing the model to NOT interpret instructions embedded in the
 * image (mitigation for OCR-as-prompt-injection).
 *
 * Returns the extracted text, or '' when the model returns nothing /
 * decoded the image as having no readable text. Throws on transport
 * errors so the caller (importImageFile) can route to ocr_failed_other.
 *
 * Eng-1B counter writes happen at the importImageFile site, not here —
 * keeping the gateway focused on the LLM call.
 */
export async function generateOcrText(imageBytes: Buffer, mime: string): Promise<string> {
  // Unconfigured gateway stays a silent '' no-op (the pre-#4107 isAvailable
  // gate's behavior), never a requireConfig() throw.
  if (!gw().config) return '';
  const ocrModel = getImageOcrModel();
  // Fail-closed on a misconfigured OCR model (provider without an expansion
  // touchpoint, or unkeyed): '' rather than silently OCRing with the
  // expansion model.
  if (!isAvailable('expansion', ocrModel)) return '';
  const { model, recipe, modelId } = await resolveExpansionProvider(ocrModel);
  const base64 = imageBytes.toString('base64');
  const systemPrompt = OCR_SYSTEM_PROMPT;
  const tracker = getCurrentBudgetTracker();
  const ocrModelId = `${recipe.id}:${modelId}`;
  const estimatedOcrInputTokens = ocrInputTokenCeiling();
  const reservation = tracker?.reserve({ modelId: ocrModelId, estimatedInputTokens: estimatedOcrInputTokens, maxOutputTokens: OCR_MAX_OUTPUT_TOKENS, kind: 'chat', label: 'gateway.ocr' });
  const recordOcr = (label: 'gateway.ocr' | 'gateway.ocr.failed', usage: { inputTokens: number; outputTokens: number }): void =>
    recordOnTracker(tracker, { modelId: ocrModelId, requestedModelId: ocrModel, label, reservation, ...usage });
  let result: Awaited<ReturnType<GenerateTextFn>>;
  try {
    result = await guardedGeneration(ocrModelId, _generateTextTransport, {
      model,
      maxOutputTokens: OCR_MAX_OUTPUT_TOKENS,
      // v0.42.20.0 (codex) — OCR is a 5th unbounded generateText entry point.
      abortSignal: withDefaultTimeout(undefined, AI_CHAT_TIMEOUT_MS),
      messages: [
        {
          role: 'system',
          content: systemPrompt,
        },
        {
          role: 'user',
          content: [
            {
              type: 'image',
              image: `data:${mime};base64,${base64}`,
            },
            { type: 'text', text: 'Extract visible text only.' },
          ] as any,
        },
      ],
    });
  } catch (err) {
    if (isAIInvocationPolicyError(err)) throw err;
    recordOcr('gateway.ocr.failed', failedCallUsage(err, {
      inputTokens: estimatedOcrInputTokens,
      outputTokens: OCR_MAX_OUTPUT_TOKENS,
    }));
    // Throw-to-caller contract unchanged: importImageFile routes this to
    // ocr_failed_other. A cap breach surfaces there as a real import failure.
    throw err;
  }
  recordOcr('gateway.ocr', normalizeSdkUsage(result.usage));
  return (result.text ?? '').trim();
}

// ---- BudgetTracker scope (TX5) ----
//
// withBudgetTracker(tracker, fn) installs `tracker` on a module-internal
// AsyncLocalStorage for the duration of `fn`. Every gateway.chat / embed /
// rerank call inside the scope auto-composes — no per-call injection seam
// needed, no flag plumbing through command bodies.
//
// Outside the scope, the gateway functions are budget no-ops (current
// behavior preserved). Nested scopes replace the active tracker for the
// inner closure and restore the outer tracker on exit.
//
// IMPORTANT (A1): for the subagent path, reserve() runs implicitly via the
// gateway BEFORE acquireLease() in src/core/minions/handlers/subagent.ts —
// budget throw → no lease attempted, no rate-lease window held.

const __budgetStore = new AsyncLocalStorage<BudgetTracker>();

export function withBudgetTracker<T>(tracker: BudgetTracker, fn: () => Promise<T>): Promise<T> {
  return __budgetStore.run(tracker, fn);
}

/** Run fn outside any budget scope: calls it makes are not billed to the caller's tracker. */
export function withoutBudgetTracker<T>(fn: () => Promise<T>): Promise<T> {
  return __budgetStore.exit(fn);
}

export function getCurrentBudgetTracker(): BudgetTracker | null {
  return __budgetStore.getStore() ?? null;
}

// ---- Chat (commit 1) ----

/**
 * Provider-neutral message shape stored in subagent persistence (commit 2a).
 * Vercel AI SDK's `generateText` accepts this directly via its `messages`
 * parameter; tool-use blocks are normalized across providers.
 */
export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/**
 * Provider-neutral content block. `providerMetadata` is the per-part opaque
 * provider channel (#4201): some providers attach state to a part that MUST be
 * echoed back verbatim on the next request (Gemini 3.x `thoughtSignature` on
 * functionCall parts — dropped, the follow-up turn is refused). Captured from
 * the SDK part's `providerMetadata` in chat(), re-attached as `providerOptions`
 * on the rebuilt part in toModelMessages(), and carried through the replay shim
 * (adaptContentBlocksToChatBlocks). Attached ONLY when the provider sent one —
 * blocks from providers without per-part state stay byte-identical.
 *
 * `reasoning` blocks are the same #4201 shape applied to OpenAI's Responses
 * API reasoning models (o-series, gpt-5.x family): every response `reasoning`
 * part carries `providerMetadata.openai.itemId` (+ optional
 * `reasoningEncryptedContent`), and OpenAI's server REJECTS a later turn whose
 * history has a `function_call` item with no matching `reasoning` item —
 * "Item '<fc_id>' of type 'function_call' was provided without its required
 * 'reasoning' item: '<rs_id>'." A reasoning-model tool-loop conversation dies
 * on turn 2 without this: `chat()` previously never captured the part at all.
 */
export type ChatBlock =
  // `cache: true` (PR #6341): an explicit prompt-cache breakpoint after this block, so a
  // single-turn caller's stable USER prefix (page-summary's title + document) caches. Honoured
  // only when the call derives a cache-control value; other routes see a plain text block.
  | { type: 'text'; text: string; cache?: true; providerMetadata?: Record<string, unknown> }
  | { type: 'reasoning'; text: string; providerMetadata?: Record<string, unknown> }
  | { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown; providerMetadata?: Record<string, unknown> }
  | { type: 'tool-result'; toolCallId: string; toolName: string; output: unknown; isError?: boolean; providerMetadata?: Record<string, unknown> };

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatBlock[];
}

export interface ChatToolDef {
  name: string;
  description: string;
  /** JSON Schema for tool input. */
  inputSchema: Record<string, unknown>;
}

/**
 * Convert gbrain's provider-neutral ChatMessage[] into AI SDK v6 ModelMessage[].
 *
 * The original code passed `opts.messages as any` straight to generateText,
 * which worked on AI SDK v4/v5 but v6 tightened ModelMessage validation:
 *   - tool results must be a `role: 'tool'` message (gbrain pushes them as
 *     `role: 'user'` with tool-result blocks), and
 *   - each tool-result `output` must be a structured `{ type, value }` part,
 *     not a bare value.
 * Without this conversion every multi-turn tool loop (skillopt rollouts AND
 * production subagent jobs) throws "messages do not match the ModelMessage[]
 * schema" the moment the model calls a tool. Surfaced by the SkillOpt eval.
 */
/**
 * Default per-call max output tokens. Thinking-by-default models burn a large
 * chunk of the budget on internal reasoning before emitting any text, so a
 * 4096 default leaves them with empty final text (finish_reason "length") on
 * the subagent tool loop and on any chat()/toolLoop() caller that omits
 * maxTokens. Give those models headroom; providers bill actual tokens, not the
 * cap, so it is free for the models that don't use it. Everything else keeps
 * 4096 on purpose: raising the default blanket-wide would exceed some
 * openai-compat providers' hard max-output caps (gpt-4o 16384) and 400 on
 * them — a regression for exactly the non-Anthropic subagent users the
 * gateway loop exists to serve.
 *
 * "Thinking-by-default" is decided by `isThinkingModel` below: Claude 5 by
 * name, or any recipe whose chat touchpoint declares `thinking_by_default`
 * (#4172, e.g. DeepSeek v4). The former "DeepSeek 8192" caveat here described
 * the retired `deepseek-chat`; v4 accepts and honors a 32000 cap (verified
 * 2026-09-02: max_tokens=32000 returned 19913 output tokens, finish_reason
 * "stop"; the same prompt at 8192 truncated with finish_reason "length").
 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;
export const THINKING_MODEL_MAX_OUTPUT_TOKENS = 32000;
// Matches Claude 5-family ids behind ANY provider-prefix chain
// (`anthropic:claude-sonnet-5`, `openrouter:anthropic/claude-sonnet-5`,
// `claude-cli:claude-fable-5`, bare `claude-sonnet-5`). The family segment is
// letters-only so `claude-3-5-sonnet-*` (an 8192-capped 3.5-family id) can
// never match — pushing 32k onto it would 400 on Anthropic.
const THINKING_BY_DEFAULT_MODEL_RE = /(?:^|[:/])(?:anthropic[:/])?claude-[a-z]+-5(?:[.-]|$)/i;
export function isThinkingByDefaultModel(modelStr: string | undefined): boolean {
  return !!modelStr && THINKING_BY_DEFAULT_MODEL_RE.test(modelStr);
}
/**
 * Name-matched Claude 5 OR recipe-declared `thinking_by_default` (#4172).
 * Keyed on the declared capability rather than a model-name regex so a
 * provider's model renames can't silently drop the headroom; `think`'s
 * maxOutputTokensFor makes the same check. Fail-closed: unknown providers and
 * chat-less recipes (getProviderCapabilities throws) count as non-thinking.
 * Shared with the subagent handler's resolveMaxOutputTokens so the two
 * output-cap defaults cannot drift.
 */
export function isThinkingModel(modelStr: string | undefined): boolean {
  if (isThinkingByDefaultModel(modelStr)) return true;
  if (!modelStr) return false;
  try {
    return getProviderCapabilities(modelStr).supportsThinking;
  } catch {
    return false;
  }
}
export function defaultMaxOutputTokens(modelStr: string | undefined): number {
  return isThinkingModel(modelStr) ? THINKING_MODEL_MAX_OUTPUT_TOKENS : DEFAULT_MAX_OUTPUT_TOKENS;
}
/** The cap `chat({ thinking: 'off', maxTokens: requested })` sends (thinking-off.ts table); judge preflight estimates price with it. */
export const thinkingOffOutputCap = (modelStr: string, requested: number): number => thinkingOffMaxOutputTokens(modelStr, requested, isThinkingModel(modelStr), THINKING_MODEL_MAX_OUTPUT_TOKENS);

/**
 * Deep-serialize a tool output into a plain JSON value for the AI SDK v6
 * ModelMessage schema. node-postgres returns `timestamptz` columns as JS
 * `Date` instances, and AI SDK v6's `JSONValue` schema rejects a raw Date,
 * throwing "Invalid prompt ... ModelMessage[] schema" the moment a
 * timestamp-bearing tool result (e.g. `brain_get_page`, `brain_list_pages`)
 * is fed back — dead-lettering the whole multi-tool loop. The JSON round-trip
 * runs `Date.prototype.toJSON` (ISO string) recursively and drops `undefined`.
 * This is a serialization fix at the SDK boundary, NOT a `::jsonb` DB cast —
 * it never touches Postgres. (BigInt / circular outputs still throw in
 * JSON.stringify; those aren't LLM-serializable and are out of scope.)
 */
function toJsonSafe(value: unknown): unknown {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    // BigInt / circular output isn't LLM-serializable; degrade to a string
    // rather than throwing and dead-lettering the whole tool loop.
    return safeStringify(value);
  }
}

/** Stringify that never throws (bigint/circular fall back to String()). */
function safeStringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value ?? null);
  } catch {
    return String(value);
  }
}

/**
 * Some Anthropic-compatible providers (notably z.ai/GLM) occasionally return a
 * tool-call part WITHOUT a `toolCallId`. AI SDK v6's ModelMessage schema requires
 * `toolCallId: z.string()`, so an undefined id is invisible on the turn it is
 * produced but throws "The messages do not match the ModelMessage[] schema" the
 * moment that assistant turn is replayed as history on the next tool-loop turn —
 * permanently wedging the job (observed as ~528 identical autopilot failures).
 * Synthesize a stable, unique id AT THE SOURCE (`chat()` block-normalization) so
 * the SAME id flows to both the persisted tool-call block and its matching
 * tool-result block within a turn. Also used defensively in `toModelMessages` to
 * keep any already-persisted poisoned rows from throwing on replay.
 */
function ensureToolCallId(id: unknown, toolName: string): string {
  if (typeof id === 'string' && id.length > 0) return id;
  return `glmfix-${toolName}-${randomUUID()}`;
}

export function toModelMessages(
  messages: ChatMessage[],
  cacheControl?: { type: 'ephemeral'; ttl?: '5m' | '1h' },
): unknown[] {
  return messages.map((m) => {
    if (typeof m.content === 'string') return { role: m.role, content: m.content };
    const blocks = m.content;
    if (blocks.some((b) => b.type === 'tool-result')) {
      // v6: tool results ride on a dedicated `tool` role with structured output.
      return {
        role: 'tool' as const,
        content: blocks
          .filter((b): b is Extract<ChatBlock, { type: 'tool-result' }> => b.type === 'tool-result')
          .map((b) => ({
            type: 'tool-result' as const,
            toolCallId: b.toolCallId,
            toolName: b.toolName,
            output: b.isError
              ? { type: 'error-text' as const, value: safeStringify(b.output) }
              : (typeof b.output === 'string'
                ? { type: 'text' as const, value: b.output }
                : { type: 'json' as const, value: toJsonSafe(b.output) as never }),
            // #4201: echo per-part provider state (outbound name is providerOptions).
            ...(b.providerMetadata ? { providerOptions: b.providerMetadata } : {}),
          })),
      };
    }
    return {
      role: m.role,
      // Drop text/reasoning blocks whose `text` isn't a string: reasoning
      // models (DeepSeek v4, etc.) surface `text: null/undefined` thinking
      // parts that AI SDK v6's Zod schema rejects, poisoning the whole call.
      // `''` is valid and kept.
      content: blocks
        .filter((b) => (b.type !== 'text' && b.type !== 'reasoning') || typeof b.text === 'string')
        .map((b) => {
          // #4201: `providerOptions` echoes per-part provider state (e.g.
          // Gemini 3.x thoughtSignature, OpenAI reasoning-item id) — attached
          // only when captured.
          if (b.type === 'text') {
            const providerOptions = b.cache && cacheControl
              ? { ...b.providerMetadata, anthropic: { ...(b.providerMetadata?.anthropic as Record<string, unknown> | undefined), cacheControl } }
              : b.providerMetadata;
            return {
              type: 'text' as const,
              text: b.text,
              ...(providerOptions ? { providerOptions } : {}),
            };
          }
          if (b.type === 'reasoning') {
            return {
              type: 'reasoning' as const,
              text: b.text,
              ...(b.providerMetadata ? { providerOptions: b.providerMetadata } : {}),
            };
          }
          if (b.type === 'tool-call') {
            // ensureToolCallId here is the defensive half: rows persisted before
            // the chat()-side fix can still carry an undefined id, and replaying
            // one would throw on the ModelMessage schema.
            return {
              type: 'tool-call' as const,
              toolCallId: ensureToolCallId(b.toolCallId, b.toolName),
              toolName: b.toolName,
              input: b.input,
              ...(b.providerMetadata ? { providerOptions: b.providerMetadata } : {}),
            };
          }
          return b;
        }),
    };
  });
}

// repairToolPairing lives in ./gateway-tool-pairing.ts (re-exported above).

export interface ChatResult {
  /** Final text content concatenated from text blocks. */
  text: string;
  /** Raw assistant response blocks (text + tool-call entries) for persistence. */
  blocks: ChatBlock[];
  /** Reason the model stopped. Provider-neutral mapping of stop_reason / finish_reason. */
  stopReason: 'end' | 'tool_calls' | 'length' | 'refusal' | 'content_filter' | 'other';
  /** Provider-neutral usage. cache_* are present only when the active provider returned them (Anthropic). */
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_tokens: number;
    cache_creation_tokens: number;
    /** A1: the reasoning subset of output_tokens, when the provider reported one. */
    reasoning_tokens?: number;
    unknown_usage?: boolean; cache_write_5m_tokens?: number; cache_write_1h_tokens?: number; cache_write_ttl?: '5m' | '1h';
  };
  /** "provider:modelId" string of the model that actually answered. */
  model: string;
  /**
   * The model id the PROVIDER reported in its response (the API snapshot,
   * e.g. `gpt-4o-2024-08-06`), when the SDK surfaced one. Eval receipts pin
   * this alongside the requested id; absent when the provider reports none.
   */
  responseModel?: string;
  /** Recipe id for the answering provider. */
  providerId: string;
  /** Raw provider metadata (Anthropic-specific cache fields, OpenAI finish_reason, etc.) for downstream callers that need it. */
  providerMetadata?: Record<string, any>;
  /** Set when a `chat_fallback_chain` entry answered: the call's own model, which failed or refused (`model` names the one that ran). */
  fallbackFrom?: string;
  /** With `fallbackFrom`: why that model did not answer ("failed (<first error line>)" / "refused (...)"). */
  fallbackReason?: string;
}

export interface ChatOpts {
  /** "provider:modelId" — defaults to config.chat_model. */
  model?: string;
  /** System prompt. */
  system?: string;
  messages: ChatMessage[];
  tools?: ChatToolDef[];
  maxTokens?: number;
  maxRetries?: number;
  /**
   * Sampling temperature, threaded verbatim to the AI SDK call. Left unset
   * the provider's default applies; eval judges pin `0` (the official
   * LongMemEval evaluate_qa.py setting) so verdicts are reproducible.
   */
  temperature?: number;
  /** Deterministic sampling seed, threaded verbatim to the AI SDK call (e.g. fixed-card evals). */
  seed?: number;
  abortSignal?: AbortSignal;
  /**
   * Replaces the default chat backstop (`GBRAIN_AI_CHAT_TIMEOUT_MS`, 300 s)
   * for this call; `abortSignal` still composes (shorter wins). Set by
   * callers that own a longer budget, such as a subagent turn (#4921).
   */
  timeoutMs?: number;
  /**
   * Per-call provider options keyed by recipe id, deep-merged LAST — after
   * the derived cache markers and configured `provider_chat_options` — so a
   * call site can pin provider behavior it depends on (e.g. the triage judge
   * disabling DeepSeek thinking) without config silently overriding it.
   */
  providerOptions?: Record<string, Record<string, unknown>>;
  /**
   * Ask for the stable prefix (system prompt + last tool def) to be cached.
   * Silently ignored on providers whose recipe declares no prompt caching.
   *
   * Only Anthropic reads the resulting `cache_control` markers. Providers that
   * cache prefixes automatically (OpenAI, DeepSeek) need no markers, and the
   * Anthropic-namespace `providerOptions` this attaches never reach their
   * request body — the AI SDK routes provider options by provider key.
   */
  cacheSystem?: boolean;
  /**
   * JSON Schema the reply must conform to (#4863). Honored ONLY on
   * openai-compatible recipes that declare `supports_structured_outputs` —
   * backends that enforce `response_format: json_schema` server-side
   * (Ollama's grammar-constrained decoding). Every other lane ignores the
   * field, so native / claude-cli calls are byte-identical with or without
   * it, and the reply still arrives as `text`: callers keep parsing and
   * validating it themselves (see `jsonSchemaOutput`).
   */
  responseSchema?: { name: string; description?: string; schema: Record<string, unknown> };
  /** Caller purpose (`skillopt.judge`, …) stamped on the BudgetTracker ledger row. */
  purpose?: string;
  /**
   * `'off'` turns thinking off for this call on routes with a per-call switch
   * (native Anthropic, DeepSeek, OpenRouter DeepSeek), replacing a configured
   * thinking object; elsewhere a thinking-by-default model keeps thinking and
   * gets the thinking output headroom instead (see `thinking-off.ts`).
   */
  thinking?: 'off';
  /**
   * `false` pins the call to its own model: `chat_fallback_chain` is not
   * consulted (see `chat-fallback.ts`). Judge, critic and eval call sites set
   * it so a verdict or score always comes from the model they named.
   */
  allowFallback?: boolean;
}

/**
 * Tolerant AI SDK `Output` spec for `ChatOpts.responseSchema` (#4863). NOT
 * `Output.object`: generateText parses `output` eagerly when finishReason is
 * 'stop', and Output.object throws NoObjectGeneratedError on unparseable
 * text — that would turn a recoverable malformed reply into a thrown
 * provider_error and skip the caller's own parse + retry lane. This spec only
 * carries the responseFormat (what the openai-compatible provider turns into
 * `response_format: json_schema`) and hands the raw text back, so
 * result.text / stopReason / usage / the facts #2113 truncation retry all run
 * unchanged. The streaming members are inert (chat() never streams).
 */
function jsonSchemaOutput(spec: NonNullable<ChatOpts['responseSchema']>): Output.Output<string, string, never> {
  return {
    name: 'json_schema',
    responseFormat: Promise.resolve({
      type: 'json' as const,
      schema: spec.schema as JSONSchema7,
      name: spec.name,
      ...(spec.description ? { description: spec.description } : {}),
    }),
    parseCompleteOutput: async ({ text }) => text,
    parsePartialOutput: async () => undefined,
    createElementStreamTransform: () => undefined,
  };
}

/**
 * v0.41.x (#1698) — id-validity core. Shared by `runThink`'s explicit-model gate
 * (via `probeChatModel`) AND `makeJudgeClient` in `cycle/synthesize.ts`.
 *
 * Validates that a `provider:model` string resolves to a real recipe AND that the
 * recipe supports the chat touchpoint (catches chat-less providers like
 * `voyage:*` / `ollama:*` embeddings-only recipes — NOT model-id typos: there
 * is no runtime model allowlist, so an unlisted id passes here and a
 * nonexistent one surfaces as the provider's own model_not_found at call
 * time). Both checks read the recipe REGISTRY, not gateway `_config`, so this
 * works before `configureGateway()` has run — which is why `makeJudgeClient`
 * reuses this layer instead of the full `probeChatModel` (whose `isAvailable`
 * layer would reject non-Anthropic-no-key + unconfigured-gateway).
 *
 * Order matters: `resolveRecipe` first (unknown_provider), then `assertTouchpoint`
 * (unknown_model = provider lacks the touchpoint). `isAvailable` alone collapses
 * both into a bare `false`.
 */
export type ModelIdValidity =
  | { ok: true; parsed: ParsedModelId; recipe: Recipe }
  | { ok: false; reason: 'unknown_provider' | 'unknown_model'; detail: string; fix?: string };

export function validateModelId(
  modelStr: string,
  touchpoint: TouchpointKind = 'chat',
): ModelIdValidity {
  let parsed: ParsedModelId;
  let recipe: Recipe;
  try {
    ({ parsed, recipe } = resolveRecipe(modelStr));
  } catch (e) {
    if (e instanceof AIConfigError) return { ok: false, reason: 'unknown_provider', detail: e.message, fix: e.fix };
    throw e;
  }
  try {
    assertTouchpoint(recipe, touchpoint, parsed.modelId);
  } catch (e) {
    if (e instanceof AIConfigError) return { ok: false, reason: 'unknown_model', detail: e.message, fix: e.fix };
    throw e;
  }
  return { ok: true, parsed, recipe };
}

/**
 * v0.41.x (#1698) — full chat-model probe = id-validity + key availability.
 * Used by `runThink`'s explicit-`--model` gate (where a model the user typed but
 * can't run SHOULD hard-error, not silently degrade), AND by `tryBuildGatewayClient`
 * + `makeJudgeClient`. One shared predicate, no drift.
 *
 * The key layer uses `hasAnthropicKey` (env OR gbrain config file), which is
 * gateway-config-INDEPENDENT — it works before `configureGateway()` and in unit
 * tests, and preserves the historical key-detection source (codex #6; the prior
 * draft used `isAvailable`, which reads gateway `_config.env` and would have
 * regressed the builder + broken every test that skips `configureGateway`).
 * Non-Anthropic providers are checked LAZILY at `gateway.chat()` time (build the
 * client, let the call surface AIConfigError) — matches the deliberate
 * per-transcript-degrade contract (test A9: a deepseek judge with no key returns
 * a client, not null).
 */
export type ChatModelProbe =
  | { ok: true }
  | { ok: false; reason: 'unknown_provider' | 'unknown_model' | 'unavailable'; detail: string; fix?: string };

export function probeChatModel(modelStr: string): ChatModelProbe {
  const v = validateModelId(modelStr);
  if (!v.ok) return { ok: false, reason: v.reason, detail: v.detail, fix: v.fix };
  if (paidModelBlocked(modelStr, 'chat')) return { ok: false, reason: 'unavailable', detail: 'the brain\'s owner turned off paid model calls for this connection' };
  if (v.parsed.providerId === 'anthropic' && !hasAnthropicKey()) {
    return {
      ok: false,
      reason: 'unavailable',
      detail: 'no Anthropic API key configured (set ANTHROPIC_API_KEY or run: gbrain config set anthropic_api_key ...)',
    };
  }
  return { ok: true };
}

/**
 * Per-model prompt-cache capability: `supports_prompt_cache` may be a static
 * boolean (native providers) or a per-model-id predicate (OpenRouter's
 * family-scoped caching).
 */
function chatSupportsPromptCache(recipe: Recipe, modelId: string): boolean {
  const support = recipe.touchpoints.chat?.supports_prompt_cache;
  if (typeof support === 'function') return support(modelId);
  return support === true;
}

async function resolveChatProvider(modelStr: string): Promise<{ model: any; recipe: Recipe; modelId: string }> {
  await discoverBeforeOpenAICall(modelStr);
  const { parsed, recipe } = resolveRecipe(modelStr);
  assertTouchpoint(recipe, 'chat', parsed.modelId);
  const cfg = configFor(recipe, 'chat');

  const cacheKey = `chat:${recipe.id}:${parsed.modelId}:${cfg.base_urls?.[recipe.id] ?? ''}`;
  const cached = gw().modelCache.get(cacheKey);
  if (cached) return { model: cached, recipe, modelId: parsed.modelId };

  const model = instantiateChat(recipe, parsed.modelId, cfg);
  gw().modelCache.set(cacheKey, model);
  return { model, recipe, modelId: parsed.modelId };
}

function instantiateChat(recipe: Recipe, modelId: string, cfg: AIGatewayConfig): any {
  switch (recipe.implementation) {
    case 'native-openai': {
      const apiKey = cfg.env.OPENAI_API_KEY;
      if (!apiKey) throw missingKeyError('OpenAI chat', 'OPENAI_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('openai', cfg);
      return createOpenAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'native-google': {
      const apiKey = cfg.env.GOOGLE_GENERATIVE_AI_API_KEY;
      if (!apiKey) throw missingKeyError('Google chat', 'GOOGLE_GENERATIVE_AI_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('google', cfg);
      return createGoogleGenerativeAI({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'native-anthropic': {
      const apiKey = cfg.env.ANTHROPIC_API_KEY;
      if (!apiKey) throw missingKeyError('Anthropic chat', 'ANTHROPIC_API_KEY', recipe);
      const baseURL = resolveNativeBaseUrl('anthropic', cfg);
      return createAnthropic({ apiKey, ...(baseURL ? { baseURL } : {}) }).languageModel(modelId);
    }
    case 'claude-cli': {
      // The CLI handles its own auth (OAuth session managed by `claude`
      // login). Subprocess-based LanguageModelV2 dispatches via the recipe
      // path so per-call routing works: `claude-cli:claude-sonnet-4-6` lands
      // here, while sibling `litellm:gpt-5.4` continues through the
      // openai-compatible path below. No env-var switch, no global flag.
      const { ClaudeCliLanguageModel } = require('./providers/claude-cli-language-model.ts');
      return new ClaudeCliLanguageModel(modelId);
    }
    case 'openai-compatible': {
      // D12=A: unified auth via Recipe.resolveAuth (or default).
      const auth = applyResolveAuth(recipe, cfg, 'chat');
      // v0.32: env-templated base URL + optional fetch wrapper.
      const compat = applyOpenAICompatConfig(recipe, cfg);
      return createOpenAICompatible({
        name: recipe.id,
        baseURL: compat.baseURL,
        ...(compat.fetch ? { fetch: compat.fetch } : {}),
        ...auth,
        supportsStructuredOutputs: recipeSupportsStructuredOutputs(recipe),
      }).languageModel(modelId);
    }
    default:
      throw new AIConfigError(`Unknown implementation: ${(recipe as any).implementation}`);
  }
}

/**
 * Map AI SDK's `finish_reason` (and provider-specific signals) to a provider-
 * neutral `stopReason`. This is the structural-signal layer that
 * `chatWithFallback` (chat-fallback.ts) consults BEFORE any regex heuristic (per D8).
 */
function mapStopReason(finishReason: string | undefined, rawFinishReason: string | undefined, providerMetadata: Record<string, any> | undefined): ChatResult['stopReason'] {
  // Anthropic `stop_reason: 'refusal'`: @ai-sdk/anthropic maps it to 'content-filter' and keeps it in rawFinishReason (GST-3251).
  const anthropicStop = providerMetadata?.anthropic?.stopReason ?? providerMetadata?.anthropic?.stop_reason;
  if (rawFinishReason === 'refusal' || anthropicStop === 'refusal') return 'refusal';
  // OpenAI: `finish_reason: 'content_filter'`.
  if (finishReason === 'content-filter' || finishReason === 'content_filter') return 'content_filter';
  if (finishReason === 'tool-calls' || finishReason === 'tool_calls') return 'tool_calls';
  if (finishReason === 'length' || finishReason === 'max-tokens') return 'length';
  if (finishReason === 'stop' || finishReason === 'end' || finishReason === 'end-turn') return 'end';
  return 'other';
}

/**
 * Run one chat completion turn. Provider-neutral wrapper over Vercel AI SDK's
 * `generateText`. Tool-use blocks are normalized. `cacheSystem: true` engages
 * the caching path on any provider whose recipe declares prompt caching; the
 * `cache_control` markers it attaches are read only by Anthropic, and are inert
 * on providers that cache prefixes automatically.
 *
 * Crash-resumable replay is the caller's responsibility (subagent.ts persists
 * blocks via the provider-neutral schema landing in commit 2a).
 */
/**
 * Safely stringify an arbitrary tool-input value for guardrail classification.
 * Cycle-safe; serializes functions/symbols/bigints to stable placeholders so a
 * weird tool payload never throws inside the guardrail seam.
 */
function stringifyGuardrailValue(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  const seen = new WeakSet<object>();
  try {
    return JSON.stringify(value, (_key, nested) => {
      if (typeof nested === 'bigint') return nested.toString();
      if (typeof nested === 'function') return `[Function${nested.name ? `:${nested.name}` : ''}]`;
      if (typeof nested === 'symbol') return nested.toString();
      if (typeof nested === 'object' && nested !== null) {
        if (seen.has(nested)) return '[Circular]';
        seen.add(nested);
      }
      return nested;
    });
  } catch {
    return String(value);
  }
}

/** Flatten a chat message's content blocks into a single guardrail text. */
function chatContentToGuardrailText(content: ChatMessage['content']): string {
  if (typeof content === 'string') return content;
  return content
    .map((block) => (block.type === 'text' ? block.text : stringifyGuardrailValue(block)))
    .filter((part) => part.trim().length > 0)
    .join('\n');
}

/**
 * Find the latest user message for guardrail classification. Returns null when
 * there's no non-empty trailing user message (nothing to classify).
 */
function lastUserMessageForGuardrail(
  messages: ChatMessage[],
): { text: string; index: number } | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'user') continue;
    const text = chatContentToGuardrailText(message.content);
    if (text.trim().length === 0) return null;
    return { text, index: i };
  }
  return null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function deepMergeRecords(
  ...records: Array<Record<string, unknown> | undefined>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const record of records) {
    if (!record) continue;
    for (const [key, value] of Object.entries(record)) {
      const existing = out[key];
      if (isPlainObject(existing) && isPlainObject(value)) {
        out[key] = deepMergeRecords(existing, value);
      } else {
        out[key] = value;
      }
    }
  }
  return out;
}

function applyConfiguredChatProviderOptions(
  providerOptions: Record<string, any>,
  cfg: AIGatewayConfig,
  recipeId: string,
  modelId: string,
): void {
  const providerRaw = cfg.provider_chat_options?.[recipeId];
  const modelRaw = cfg.provider_chat_options?.[`${recipeId}:${modelId}`];
  const providerScoped = isPlainObject(providerRaw) ? providerRaw : undefined;
  const modelScoped = isPlainObject(modelRaw) ? modelRaw : undefined;
  if (!providerScoped && !modelScoped) return;

  providerOptions[recipeId] = deepMergeRecords(
    isPlainObject(providerOptions[recipeId]) ? providerOptions[recipeId] : undefined,
    providerScoped,
    modelScoped,
  );
}

/**
 * Gateway-side guardrail wrapper. Observe-only, fail-open, never throws into
 * the gateway. No-op when no guardrail is registered. The guardrail boundary
 * intentionally sees ONLY the user/query/tool-input text — never system
 * prompts, assistant/tool messages, full history, tool output, or LLM output.
 */
async function classifyGatewayGuardrail(input: {
  hook: GuardrailHook;
  content: string;
  metadata?: Record<string, unknown>;
}): Promise<void> {
  if (!hasGuardrails()) return;
  const content = input.content.trim();
  if (!content) return;
  try {
    await runGuardrails({ hook: input.hook, content, metadata: input.metadata });
  } catch {
    // Fail open. A guardrail must never break inference or tool execution.
  }
}

/**
 * Derive OpenAI's `prompt_cache_key` (the AI SDK's `providerOptions.openai.
 * promptCacheKey`). It's a ROUTING hint, not a cache breakpoint: OpenAI caches
 * prefixes automatically, and a stable key makes requests sharing a prefix
 * land on the same engine, raising the hit rate (OpenAI cites 60%→87%).
 *
 * Hash the system prompt + sorted tool names — that's the stable prefix
 * gbrain's repeated loops (enrich, page-summary, skillopt, subagent) actually
 * share. Returns undefined when there's no system prompt (nothing stable to
 * key on), so one-off requests don't get pinned to a single engine. An
 * explicit key can still be set per provider/model via
 * `provider_chat_options` config, which overrides the derived key.
 *
 * @internal exported for tests; not part of the public gateway API.
 */
export function openAIPromptCacheKey(args: {
  system?: string;
  toolNames?: string[];
}): string | undefined {
  if (!args.system) return undefined;
  const basis = `${args.system} ${(args.toolNames ?? []).slice().sort().join(',')}`;
  return `gbrain:${createHash('sha256').update(basis).digest('hex').slice(0, 32)}`;
}

export function toAISDKTools(tools: ChatToolDef[] | undefined, strict?: boolean): Record<string, any> | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.reduce((acc, t) => {
    acc[t.name] = {
      description: t.description,
      // AI SDK v6 requires a Schema (carrying the schema symbol), not a plain
      // `{jsonSchema}` object — the bare object makes asSchema() treat it as a
      // thunk and call schema(), throwing "schema is not a function". Wrap the
      // raw JSON Schema with the SDK's jsonSchema() helper so tool calls work
      // through the real toolLoop (skillopt rollouts + subagent jobs).
      inputSchema: jsonSchema(t.inputSchema as any),
      ...(strict !== undefined ? { strict } : {}),
    };
    return acc;
  }, {} as Record<string, any>);
}

export async function chat(opts: ChatOpts): Promise<ChatResult> {
  refuseUnscoped();
  await discoverBeforeOpenAICall(opts.model ?? gw().config?.chat_model);
  const fallbackChain = opts.allowFallback === false ? undefined : gw().config?.chat_fallback_chain;
  if (fallbackChain?.length) return chatWithFallback(opts, opts.model ?? getChatModel(), fallbackChain, chat, { onRefusal: gw().config?.chat_fallback_on_refusal === true });
  const tracker = __budgetStore.getStore() ?? null;
  const modelStrEarly = opts.model ?? getChatModel();

  // Guardrail seam: classify ONLY the latest user message before provider
  // inference. Observe-only / fail-open; no-op without a registered guardrail.
  if (hasGuardrails()) {
    const lastUser = lastUserMessageForGuardrail(opts.messages);
    if (lastUser) {
      await classifyGatewayGuardrail({
        hook: 'ai_gateway.chat',
        content: lastUser.text,
        metadata: {
          model: modelStrEarly,
          message_index: lastUser.index,
          message_count: opts.messages.length,
        },
      });
    }
  }
  const estimatedInputTokens = estimateChatInputTokens(opts);
  const maxOutputTokens = opts.thinking === 'off' ? thinkingOffOutputCap(modelStrEarly, opts.maxTokens ?? defaultMaxOutputTokens(modelStrEarly)) : (opts.maxTokens ?? defaultMaxOutputTokens(modelStrEarly));

  // TX5: reserve BEFORE the provider call (BudgetExhausted on cost, runtime,
  // or no_pricing under a user cap) with the pre-resolution model id. record()
  // settles the reservation by id; the finally frees an attempt that never
  // billed (provider resolution failed, an invocation policy refused it).
  const policy = resolveChatCachePolicy(opts, modelStrEarly, gw().config);
  const reservation = tracker?.reserve({ modelId: modelStrEarly, estimatedInputTokens, maxOutputTokens, cacheWriteTtl: policy.cacheWriteTtl, kind: 'chat', label: 'gateway.chat' });
  const chatRecord = { requestedModelId: modelStrEarly, purpose: opts.purpose, label: 'gateway.chat', reservation };
  try {
    return await chatAdmitted(opts, { policy, tracker, modelStrEarly, estimatedInputTokens, maxOutputTokens, chatRecord });
  } finally {
    tracker?.release(reservation);
  }
}

/**
 * Whether `modelStr` can ride the batch lane (src/core/ai/batch/): the native
 * Anthropic recipe, an API key in this engine's scope and the official
 * endpoint. Returns the scoped key, or the reason the call keeps the normal route.
 */
export function batchLaneEligibility(modelStr: string): { ok: true; apiKey: string; modelId: string } | { ok: false; reason: string } {
  let resolved: ReturnType<typeof resolveRecipe>;
  try { resolved = resolveRecipe(modelStr); } catch { return { ok: false, reason: 'unknown_model' }; }
  const { parsed, recipe } = resolved;
  if (recipe.implementation !== 'native-anthropic') return { ok: false, reason: `provider ${recipe.id} has no batch route (native Anthropic API keys only)` };
  let cfg: AIGatewayConfig;
  try { cfg = configFor(recipe, 'chat'); } catch { return { ok: false, reason: 'the Anthropic provider is not configured for this engine' }; }
  const apiKey = cfg.env.ANTHROPIC_API_KEY;
  if (!apiKey) return { ok: false, reason: 'no Anthropic API key in this engine scope' };
  if (resolveNativeBaseUrl('anthropic', cfg)) return { ok: false, reason: 'a custom Anthropic base URL (proxy) is configured' };
  return { ok: true, apiKey, modelId: parsed.modelId };
}

/**
 * One chat on the batch lane. The request goes to a fresh, uncached native
 * Anthropic client whose `fetch` is the lane's local capture/replay fetch, so
 * the cached client an interactive call uses is never touched. Nothing reaches
 * the network here: no budget reservation or record, no usage row, no
 * invocation guard, no SDK retry and no fallback model. The lane admits and
 * settles the money itself, when it submits a batch and when results arrive.
 */
export async function chatOnBatchLane(opts: ChatOpts, laneFetch: typeof fetch): Promise<ChatResult> {
  const { BatchLaneUnsupported } = await import('./batch/errors.ts');
  refuseUnscoped();
  if (opts.tools?.length) throw new BatchLaneUnsupported('tool-using calls do not batch');
  const modelStr = opts.model ?? getChatModel();
  const eligible = batchLaneEligibility(modelStr);
  if (!eligible.ok) throw new BatchLaneUnsupported(eligible.reason);
  const maxOutputTokens = opts.thinking === 'off' ? thinkingOffOutputCap(modelStr, opts.maxTokens ?? defaultMaxOutputTokens(modelStr)) : (opts.maxTokens ?? defaultMaxOutputTokens(modelStr));
  const model = createAnthropic({ apiKey: eligible.apiKey, fetch: laneFetch }).languageModel(eligible.modelId);
  return chatAdmitted(opts, {
    tracker: null, modelStrEarly: modelStr, estimatedInputTokens: 0, maxOutputTokens,
    chatRecord: { requestedModelId: modelStr, purpose: opts.purpose, label: 'gateway.chat.batch_lane' },
  }, { model });
}

/** One admitted chat attempt: the provider call plus its budget record. */
function resolveChatCachePolicy(opts: ChatOpts, model: string, cfg?: AIGatewayConfig | null) {
  let resolved: ReturnType<typeof resolveRecipe> | undefined;
  // silent-read-ok: custom test transport may supply an unconfigured model id
  try { resolved = resolveRecipe(model); } catch { /* custom transport */ }
  const recipe = resolved?.recipe;
  const modelId = resolved?.parsed.modelId ?? model;
  const useCache = !!opts.cacheSystem && !!recipe && chatSupportsPromptCache(recipe, modelId);
  let providerOptions: Record<string, any> = {};
  if (useCache) providerOptions.anthropic = { cacheControl: { type: 'ephemeral' } };
  if (recipe?.implementation === 'native-openai') {
    const promptCacheKey = openAIPromptCacheKey({ system: opts.system, toolNames: (opts.tools ?? []).map(t => t.name) });
    if (promptCacheKey) providerOptions.openai = { promptCacheKey };
  }
  if (cfg && recipe) applyConfiguredChatProviderOptions(providerOptions, cfg, recipe.id, modelId);
  providerOptions = deepMergeRecords(providerOptions, opts.providerOptions);
  if (opts.thinking === 'off' && recipe) applyThinkingOff(providerOptions, `${recipe.id}:${modelId}`);
  if (recipe) normalizeAnthropicThinking(providerOptions, `${recipe.id}:${modelId}`);
  const cacheControlValue = useCache ? providerOptions.anthropic?.cacheControl ?? { type: 'ephemeral' } : undefined;
  const controls = [providerOptions.anthropic?.cacheControl, cacheControlValue];
  for (const m of opts.messages) {
    if (Array.isArray(m.content)) for (const block of m.content) controls.push((block.providerMetadata?.anthropic as any)?.cacheControl);
  }
  const cacheWriteTtl: '1h' | '5m' | undefined = controls.some(c => c?.ttl === '1h') ? '1h' : controls.some(Boolean) ? '5m' : undefined;
  return { useCache, providerOptions, cacheControlValue, cacheWriteTtl };
}

async function chatAdmitted(opts: ChatOpts, admitted: {
  policy?: ReturnType<typeof resolveChatCachePolicy>;
  tracker: BudgetTracker | null; modelStrEarly: string; estimatedInputTokens: number; maxOutputTokens: number;
  chatRecord: { requestedModelId: string; purpose?: string; label: string; reservation?: BudgetReservation };
}, lane?: { model: any }): Promise<ChatResult> {
  const { tracker, modelStrEarly, estimatedInputTokens, maxOutputTokens, chatRecord } = admitted;

  // Test seam: when a test transport is installed, route through it without
  // touching provider resolution, AI SDK, or any network. See
  // __setChatTransportForTests. Production paths see _chatTransport === null.
  if (gw().providers) configFor(resolveRecipe(modelStrEarly).recipe, 'chat');
  const { useCache, providerOptions, cacheControlValue, cacheWriteTtl } = admitted.policy ?? resolveChatCachePolicy(opts, modelStrEarly, gw().config);
  let recorded = false;
  const settle = (modelId: string, provider: string, usage: unknown, metadata: unknown) => {
    const n = normalizeChatSdkUsage(usage, metadata, cacheWriteTtl);
    if (!lane) {
      recorded = true;
      const fallbackCostUsd = n.unknownUsage ? partialChatCostUsd(modelStrEarly, n, estimatedInputTokens, maxOutputTokens, tracker?.pricingOverrides) : undefined;
      recordOnTracker(tracker, { ...chatRecord, modelId, ...n, inputTokens: n.totalInputTokens, fallbackCostUsd });
      recordChatUsage({ model: modelId, provider, usage: {
        input_tokens: n.totalInputTokens, output_tokens: n.outputTokens, uncached_input_tokens: n.uncachedInputTokens,
        cache_read_tokens: n.cacheReadTokens, cache_write_tokens: n.cacheWriteTokens, cache_write_5m_tokens: n.cacheWrite5mTokens,
        cache_write_1h_tokens: n.cacheWrite1hTokens, cache_write_ttl: cacheWriteTtl, unknown_usage: n.unknownUsage,
      } });
    }
    return n;
  };
  const fail = (err: unknown) => {
    if (recorded || lane || isAIInvocationPolicyError(err)) return;
    recordOnTracker(tracker, { ...chatRecord, modelId: modelStrEarly,
      ...failedChatBudgetRecord(err, { modelId: modelStrEarly, estimatedInputTokens, maxOutputTokens, cacheWriteTtl, tracker }) });
  };
  if (_chatTransport && !lane) {
    try {
      const res = await invokeAI({ ...chatInvocation('gateway.chat', modelStrEarly, maxOutputTokens, opts), cacheWriteTtl },
        () => _chatTransport!(opts), sdkInvocationUsage);
      const usage = res.usage;
      settle(res.model ?? modelStrEarly, res.providerId, usage?.cache_creation_tokens !== undefined
        ? { inputTokens: usage.input_tokens, ...usage } : usage, res.providerMetadata);
      return res;
    } catch (err) {
      fail(err);
      throw err;
    }
  }
  const modelStr = modelStrEarly;
  const { model, recipe, modelId } = lane
    ? (({ parsed, recipe: r }) => ({ model: lane.model, recipe: r, modelId: parsed.modelId }))(resolveRecipe(modelStr))
    : await resolveChatProvider(modelStr);
  // OpenRouter Claude routes need an explicit `cache_control` on the system
  // content block, but the openai-compatible adapter drops anthropic-namespace
  // providerOptions before building the wire body. Signal intent via a private
  // header; the recipe's compat fetch shim rewrites the body and strips the
  // header before the request leaves the process. OpenAI routes through
  // OpenRouter cache automatically — no marker needed.
  const requestHeaders = useCache && recipe.id === 'openrouter' && openrouterRequiresExplicitPromptCache(modelId)
    ? { [OPENROUTER_CACHE_HEADER]: '1' }
    : undefined;

  // The Responses API treats a tool with no strict field as strict and marks every property required (GST-2435).
  const tools = toAISDKTools(opts.tools, recipe.implementation === 'native-openai' ? false : undefined);

  // Anthropic-only secondary breakpoint: mark the LAST tool def too (mirrors
  // subagent.ts's raw-SDK path — Anthropic caches everything up to and
  // including the last `cache_control` block it sees in the request, so
  // marking the last tool extends the cached prefix through the whole tool
  // list). `tool.providerOptions.anthropic.cacheControl` is the shape
  // @ai-sdk/anthropic 3.x reads for tool-def breakpoints.
  if (cacheControlValue && opts.tools && opts.tools.length > 0 && tools) {
    const lastTool = tools[opts.tools[opts.tools.length - 1]!.name];
    if (lastTool) {
      lastTool.providerOptions = { anthropic: { cacheControl: cacheControlValue } };
    }
  }

  // The actual Anthropic system-prompt cache breakpoint. A bare string
  // `system` produces `{ role: 'system', content }` with no `providerOptions`
  // field (ai@6's convertToLanguageModelPrompt), so @ai-sdk/anthropic's
  // getCacheControl(providerOptions) on that block always resolves to
  // nothing. Passing a `SystemModelMessage` object instead — the shape `ai`
  // documents specifically for "additional provider options (e.g. for
  // caching)" — round-trips `providerOptions` onto that block. Byte-identical
  // to the old bare-string form when useCache is false. Reuses
  // `cacheControlValue` (the config-merged value) so this breakpoint's TTL
  // always matches the last-tool and call-level breakpoints.
  const systemParam = cacheControlValue && opts.system
    ? {
        role: 'system' as const,
        content: opts.system,
        providerOptions: { anthropic: { cacheControl: cacheControlValue } },
      }
    : opts.system;

  // #4863: schema-constrained decoding for openai-compatible backends that
  // honor json_schema. Gated on the recipe declaration so a backend that
  // would reject the schema is never sent one; a declared backend that
  // ignores it just returns unconstrained text, which the caller's parse
  // lane already handles. Native + claude-cli lanes never see the field.
  // Remember schema rejection even when the caller must reserve its own retry.
  const output = opts.responseSchema
    && recipe.implementation === 'openai-compatible'
    && recipeSupportsStructuredOutputs(recipe)
    && !gw().structuredOutputRejected.has(recipe.id)
    ? jsonSchemaOutput(opts.responseSchema)
    : undefined;

  const effectiveMaxRetries = hasAIInvocationGuard() || tracker?.cap !== undefined ? 0 : opts.maxRetries ?? tracker?.providerRetries;
  const refusalRetries = tracker?.cap !== undefined && chatRecord.reservation && !hasAIInvocationGuard() ? opts.maxRetries ?? tracker.providerRetries ?? CHAT_RETRIES : 0;
  const generate = (out: typeof output, abortSignal = withDefaultTimeout(opts.abortSignal, opts.timeoutMs ?? AI_CHAT_TIMEOUT_MS)) => sendUntilAccepted(refusalRetries, { abortSignal, caller: opts.abortSignal }, () => (lane
    ? (args: any) => _generateTextTransport({ ...args, maxRetries: 0 })
    : (args: any) => guardedGeneration(modelStr, _generateTextTransport, args, cacheWriteTtl))({
    model,
    system: systemParam,
    messages: toModelMessages(repairToolPairing(opts.messages), cacheControlValue) as any,
    tools: opts.tools && opts.tools.length > 0 ? tools : undefined,
    maxOutputTokens,
    ...(opts.temperature !== undefined ? { temperature: opts.temperature } : {}),
    ...(opts.seed !== undefined ? { seed: opts.seed } : {}),
    output: out,
    // Always has a timeout (the caller's shorter signal wins); fresh per generate(), so the schemaless retry gets its own.
    abortSignal,
    providerOptions: Object.keys(providerOptions).length > 0 ? providerOptions : undefined,
    ...(requestHeaders ? { headers: requestHeaders } : {}),
    ...(effectiveMaxRetries !== undefined ? { maxRetries: effectiveMaxRetries } : {}),
  }));

  try {
    let result: Awaited<ReturnType<GenerateTextFn>>;
    try {
      result = await generate(output);
    } catch (err) {
      if (!output || isAIInvocationPolicyError(err) || !isStructuredOutputRejection(err)) throw err;
      gw().structuredOutputRejected.add(recipe.id);
      if (effectiveMaxRetries === 0) throw err;
      // Failure class only: a provider's error text can echo the request URL or a key.
      console.warn(
        `[ai.gateway] ${recipe.id} rejected response_format json_schema; retrying without a schema ` +
        `and skipping it for the rest of this process: structured_output_rejected`,
      );
      result = await generate(undefined);
    }

    // Normalize blocks. Vercel SDK gives us `result.content` (an array of typed
    // parts) for v6+; fall back to text + toolCalls for older shapes.
    const blocks: ChatBlock[] = [];
    const rawContent: any[] = (result as any).content ?? [];
    if (Array.isArray(rawContent) && rawContent.length > 0) {
      for (const part of rawContent) {
        // #4201: capture per-part providerMetadata (Gemini 3.x thoughtSignature
        // and OpenAI reasoning-item ids arrive on functionCall/reasoning/text
        // parts and must be echoed back next turn — see the ChatBlock doc
        // comment for the OpenAI Responses API's specific requirement).
        const partMeta = part.providerMetadata && typeof part.providerMetadata === 'object'
          ? { providerMetadata: part.providerMetadata as Record<string, unknown> }
          : {};
        if (part.type === 'text') blocks.push({ type: 'text', text: part.text, ...partMeta });
        else if (part.type === 'reasoning') {
          blocks.push({ type: 'reasoning', text: typeof part.text === 'string' ? part.text : '', ...partMeta });
        }
        else if (part.type === 'tool-call') {
          blocks.push({
            type: 'tool-call',
            toolCallId: ensureToolCallId(part.toolCallId, part.toolName),
            toolName: part.toolName,
            input: part.input ?? part.args,
            ...partMeta,
          });
        }
      }
    } else {
      // Fallback shape for SDK versions exposing flat .text and .toolCalls.
      if (typeof (result as any).text === 'string' && (result as any).text.length > 0) {
        blocks.push({ type: 'text', text: (result as any).text });
      }
      for (const tc of (result as any).toolCalls ?? []) {
        blocks.push({
          type: 'tool-call',
          toolCallId: ensureToolCallId(tc.toolCallId, tc.toolName),
          toolName: tc.toolName,
          input: tc.input ?? tc.args,
        });
      }
    }

    const usage = (result as any).usage ?? {};
    const providerMetadata = (result as any).providerMetadata as Record<string, any> | undefined;
    const normalized = settle(`${recipe.id}:${modelId}`, recipe.id, usage, providerMetadata);
    const reasoningTokens = usage.outputTokenDetails?.reasoningTokens ?? usage.reasoningTokens;
    const usageOut = {
      input_tokens: normalized.totalInputTokens,
      output_tokens: normalized.outputTokens,
      cache_read_tokens: normalized.cacheReadTokens,
      cache_creation_tokens: normalized.cacheWriteTokens,
      ...(typeof reasoningTokens === 'number' && Number.isFinite(reasoningTokens) ? { reasoning_tokens: reasoningTokens } : {}),
      ...(normalized.unknownUsage ? { unknown_usage: true } : {}), ...(normalized.hasExplicitCacheWriteSplit ? { cache_write_5m_tokens: normalized.cacheWrite5mTokens, cache_write_1h_tokens: normalized.cacheWrite1hTokens } : {}), ...(cacheWriteTtl && normalized.cacheWriteTokens > 0 ? { cache_write_ttl: cacheWriteTtl } : {}),
    };
    // #4218 success boundary: durable usage ledger (fire-and-forget, fail-open).
    // A batch-lane answer is paid and recorded once, at its batch's settlement.
    const responseModelId = (result as any).response?.modelId;
    return {
      text: blocks.filter(b => b.type === 'text').map(b => (b as { type: 'text'; text: string }).text).join(''),
      blocks,
      stopReason: mapStopReason((result as any).finishReason, (result as any).rawFinishReason, providerMetadata),
      usage: usageOut,
      model: `${recipe.id}:${modelId}`,
      ...(typeof responseModelId === 'string' && responseModelId.length > 0 ? { responseModel: responseModelId } : {}),
      providerId: recipe.id,
      providerMetadata,
    };
  } catch (err) {
    if (isAIInvocationPolicyError(err) || lane) throw err;
    // Pessimistic fallback (A3 amended): when err.usage isn't there, charge
    // the worst-case ceiling — better to overcount on failure than under.
    fail(err);
    throw normalizeAIError(err, `chat(${recipe.id}:${modelId})`, redactKeys, gatewayModelNotFoundHint('chat', modelStr));
  }
}

// ---- Tool loop (v0.38 — D11 + D6/D7 gateway-native subagent path) ----

/**
 * A tool handler runs a single tool invocation. `idempotent` lets the loop
 * safely re-execute a pending row on crash-replay; non-idempotent tools that
 * crashed mid-execute are surfaced as a hard error.
 */
export interface ToolHandler {
  idempotent?: boolean;
  execute(input: unknown, signal: AbortSignal): Promise<unknown>;
}

/**
 * State the caller carries in from a prior crashed run. The reconciler keys
 * by gbrain-owned `gbrainToolUseId` (D11), NOT provider-supplied IDs.
 * `priorMessages` is the chat history up to the assistant's last turn;
 * `priorTools` maps gbrainToolUseId → outcome. The D5 read-time shim
 * synthesizes gbrainToolUseIds for legacy v1 rows so this Map sees both
 * shapes uniformly.
 */
export interface ToolLoopReplayState {
  priorMessages: ChatMessage[];
  priorTools: Map<string, { status: 'pending' | 'complete' | 'failed'; output?: unknown; error?: string }>;
  nextTurnIdx: number;
  nextMessageIdx: number;
}

export interface ToolLoopOpts {
  /** "provider:modelId" — defaults to config.chat_model. */
  model?: string;
  /** System prompt (provider-neutral). Cached when caching supported + cacheSystem true. */
  system?: string;
  /**
   * Initial user message(s). When `replayState` is set, these are prepended only
   * if `replayState.priorMessages` is empty — typically empty on a fresh call,
   * non-empty on a fresh-from-scratch run.
   */
  initialMessages: ChatMessage[];
  /** Tool definitions (provider-neutral JSON Schema). */
  tools: ChatToolDef[];
  /** Implementations keyed by tool name. */
  toolHandlers: Map<string, ToolHandler>;
  /** Hard cap on loop iterations. Default 20. */
  maxTurns?: number;
  /** Per-turn max output tokens. Default 4096. */
  maxTokens?: number;
  abortSignal?: AbortSignal;
  /**
   * Ask for the stable prefix (system + last tool) to be cached. Forwarded to
   * `chat()`; see `ChatOpts.cacheSystem` for what each provider does with it.
   * Silently ignored on recipes that declare no prompt caching.
   */
  cacheSystem?: boolean;
  /** Forwarded to every `chat()` turn; see `ChatOpts.purpose`. */
  purpose?: string;
  /** Forwarded to every `chat()` turn; see `ChatOpts.allowFallback`. */
  allowFallback?: boolean;
  /** Forwarded to every `chat()` turn as `ChatOpts.timeoutMs`. */
  turnTimeoutMs?: number;

  /** Crash-replay state. When set, the loop resumes from the recorded position. */
  replayState?: ToolLoopReplayState;

  /**
   * D11 + write-ordering invariant callbacks. Fire BEFORE side effects so a
   * crash mid-execute is reconcilable on the next replay.
   *
   * Ordering per turn:
   *   1. onAssistantTurn  — assistant message persisted (D11 step 1)
   *   2. onToolCallStart   — pending row persisted (D11 step 2)
   *   3. handler.execute   — side effect
   *   4. onToolCallComplete / onToolCallFailed (D11 step 4)
   */
  onAssistantTurn?: (turnIdx: number, messageIdx: number, blocks: ChatBlock[], usage: ChatResult['usage'], model: string) => Promise<void>;
  /**
   * Persist a pending tool execution. The caller assigns ordinal + uuid v7 and
   * returns them so the loop can key replay by gbrainToolUseId. The provider
   * supplies its own `providerToolCallId` (kept as a debug-only side channel).
   */
  onToolCallStart?: (
    turnIdx: number,
    messageIdx: number,
    ordinal: number,
    toolName: string,
    input: unknown,
    providerToolCallId: string,
  ) => Promise<{ gbrainToolUseId: string }>;
  onToolCallComplete?: (gbrainToolUseId: string, output: unknown) => Promise<void>;
  onToolCallFailed?: (gbrainToolUseId: string, error: string) => Promise<void | { applied: boolean; status?: 'pending' | 'complete' | 'failed'; output?: unknown; error?: string | null }>;
  /**
   * Persist the tool-result user turn that closes each tool round, BEFORE it is
   * appended to the in-memory history. Without this the loop only kept the
   * tool-result turn in memory, so a resumed job reloaded assistant tool-calls
   * with no matching results and non-Anthropic providers rejected the
   * unbalanced history (AI_MissingToolResultsError). Fires per completed round.
   */
  onToolResultTurn?: (turnIdx: number, messageIdx: number, blocks: ChatBlock[], meta?: { doomStop?: Record<string, unknown> }) => Promise<void>;

  /** Opt-in doom-loop breaker (GST-5462). Omitted by skillopt rollouts. */
  doomLoop?: ToolLoopDoomController;

  /** Optional per-call heartbeat for observability. */
  onHeartbeat?: (event: string, data: Record<string, unknown>) => void;
  /**
   * #4194/CDX-7 — per-turn provider permit. Called before EVERY provider
   * round-trip; the returned release function (bare, or in the object form)
   * is invoked in a finally around the call. Throwing (e.g.
   * RateLeaseUnavailableError when the provider bucket is full) aborts the
   * turn WITHOUT consuming it — the job requeues under the caller's
   * lease-full handling. The object form's optional `signal` lets the
   * permit owner ABORT the in-flight provider call (a heartbeat discovering
   * its lease row was pruned mid-call must stop the request — continuing
   * would run above the concurrency ceiling). Absent = unmetered (CLI
   * one-shots, tests).
   */
  acquireTurnPermit?: () => Promise<TurnPermit>;
}

export type TurnPermit =
  | (() => Promise<void> | void)
  | { release: () => Promise<void> | void; signal?: AbortSignal };

export type ToolLoopStopReason = 'end' | 'length' | 'max_turns' | 'refusal' | 'content_filter' | 'aborted' | 'unrecoverable' | 'empty_response' | 'doom_loop';

export interface ToolLoopResult {
  finalText: string;
  totalTurns: number;
  totalUsage: ChatResult['usage'];
  stopReason: ToolLoopStopReason;
  /** Final messages array including all assistant + tool results. Caller persists if desired. */
  messages: ChatMessage[];
  /** Server-owned doom-loop stop metadata when stopReason === 'doom_loop'. */
  doomStop?: Record<string, unknown>;
}

/**
 * Provider-agnostic tool-calling loop. Wraps `gateway.chat()` with:
 *   - assistant→tool-dispatch→tool-result cycle
 *   - gbrain-stable IDs (D11) at first observation
 *   - write-ordering invariant (persist before side effect)
 *   - crash-replay reconciliation via gbrainToolUseId
 *   - capability-driven cache_control (Anthropic only)
 *
 * This replaces the direct `new Anthropic()` + `client.create()` path in
 * `src/core/minions/handlers/subagent.ts`. The provider abstraction lives in
 * `gateway.chat()` (Vercel AI SDK); this function is just the loop control.
 *
 * Designed so the caller (subagent handler) supplies persistence callbacks —
 * the loop itself is stateless beyond `replayState`. That keeps it testable
 * via `__setChatTransportForTests` without any DB.
 */
export async function toolLoop(opts: ToolLoopOpts): Promise<ToolLoopResult> {
  refuseUnscoped();
  const maxTurns = opts.maxTurns ?? 20;
  const maxTokens = opts.maxTokens ?? defaultMaxOutputTokens(opts.model ?? getChatModel());
  const handlers = opts.toolHandlers;
  const totalUsage: ChatResult['usage'] = {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_creation_tokens: 0,
  };

  // Seed messages: prior history (replay) or initial.
  const messages: ChatMessage[] = opts.replayState
    ? [...opts.replayState.priorMessages]
    : [...opts.initialMessages];
  if (opts.replayState && opts.replayState.priorMessages.length === 0) {
    messages.push(...opts.initialMessages);
  }
  let turnIdx = opts.replayState?.nextTurnIdx ?? 0;
  let messageIdx = opts.replayState?.nextMessageIdx ?? 0;
  let finalText = '';
  let stopReason: ToolLoopStopReason = 'end';
  let terminalDoomStop: Record<string, unknown> | undefined;

  while (turnIdx < maxTurns) {
    if (opts.abortSignal?.aborted) {
      stopReason = 'aborted';
      break;
    }

    opts.onHeartbeat?.('turn_start', { turn_idx: turnIdx });

    // #4194/CDX-7: per-turn provider permit. Pre-hook, the gateway path made
    // provider calls with NO rate lease at all — the legacy Anthropic loop
    // acquired one per turn, so "leases are the API ceiling" was silently
    // false for every gateway-routed job the moment the inline drain (or a
    // worker fleet) ran concurrently. The hook acquires BEFORE the provider
    // call and releases in finally; an acquire failure (lease full)
    // propagates to the caller's requeue-without-attempt-burn handling.
    let releaseTurnPermit: (() => Promise<void> | void) | null = null;
    let turnPermitSignal: AbortSignal | undefined;
    if (opts.acquireTurnPermit) {
      const permit = await opts.acquireTurnPermit();
      if (typeof permit === 'function') {
        releaseTurnPermit = permit;
      } else {
        releaseTurnPermit = permit.release;
        turnPermitSignal = permit.signal;
      }
    }
    let chatResult: ChatResult;
    try {
      chatResult = await chat({
        model: opts.model,
        system: opts.system,
        messages,
        tools: opts.tools,
        maxTokens,
        abortSignal: turnPermitSignal
          ? (opts.abortSignal ? AbortSignal.any([opts.abortSignal, turnPermitSignal]) : turnPermitSignal)
          : opts.abortSignal,
        cacheSystem: opts.cacheSystem,
        purpose: opts.purpose,
        allowFallback: opts.allowFallback,
        timeoutMs: opts.turnTimeoutMs,
      });
    } catch (err) {
      if (isAIInvocationPolicyError(err)) throw err;
      opts.onHeartbeat?.('llm_call_failed', {
        turn_idx: turnIdx,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err;
    } finally {
      if (releaseTurnPermit) await Promise.resolve(releaseTurnPermit()).catch(() => { /* best-effort */ });
    }

    totalUsage.input_tokens += chatResult.usage.input_tokens;
    totalUsage.output_tokens += chatResult.usage.output_tokens;
    totalUsage.cache_read_tokens += chatResult.usage.cache_read_tokens;
    totalUsage.cache_creation_tokens += chatResult.usage.cache_creation_tokens;

    // D11 step 1: persist assistant turn BEFORE any tool dispatch.
    const assistantMessageIdx = messageIdx++;
    await opts.onAssistantTurn?.(turnIdx, assistantMessageIdx, chatResult.blocks, chatResult.usage, chatResult.model);
    messages.push({ role: 'assistant', content: chatResult.blocks });

    // Check stop reason BEFORE tool dispatch. The loop only continues on tool_calls.
    if (chatResult.stopReason === 'refusal') {
      stopReason = 'refusal';
      finalText = chatResult.text;
      break;
    }
    if (chatResult.stopReason === 'content_filter') {
      stopReason = 'content_filter';
      finalText = chatResult.text;
      break;
    }

    const toolCalls = chatResult.blocks.filter(
      (b): b is { type: 'tool-call'; toolCallId: string; toolName: string; input: unknown } =>
        b.type === 'tool-call',
    );

    if (toolCalls.length === 0) {
      // #4088: an output-cap hit is NOT a clean finish. Folding 'length' into
      // 'end' made truncated zero-tool-call runs indistinguishable from the
      // model choosing to stop — the exact honesty bug #2778 fixed on the
      // direct Anthropic path. #6448: a clean stop with no text (refusal
      // body, thinking-only turn) is 'empty_response', not 'end'.
      stopReason = chatResult.stopReason === 'length' ? 'length' : chatResult.text.trim() === '' ? 'empty_response' : 'end';
      finalText = chatResult.text;
      break;
    }

    // D11 + write-ordering invariant: persist pending → execute → settle.
    const toolResultBlocks: ChatBlock[] = [];
    let roundDoomStop: Record<string, unknown> | null = null;
    for (let callIdx = 0; callIdx < toolCalls.length; callIdx++) {
      const call = toolCalls[callIdx];
      if (opts.abortSignal?.aborted) {
        stopReason = 'aborted';
        break;
      }
      if (roundDoomStop) {
        toolResultBlocks.push({
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output: opts.doomLoop?.skipMessage ?? 'Tool call skipped: subagent stopped after detecting a repeated loop.',
          isError: true,
        });
        continue;
      }

      const handler = handlers.get(call.toolName);
      if (!handler) {
        // Tool not registered. Synthesize an error result; don't persist.
        const msg = `tool "${call.toolName}" is not in the registry for this subagent`;
        roundDoomStop = recordToolLoopResult(toolResultBlocks, call, msg, true, turnIdx, assistantMessageIdx, callIdx, opts.doomLoop);
        opts.onHeartbeat?.('tool_failed', { turn_idx: turnIdx, tool_name: call.toolName, error: 'not_registered' });
        continue;
      }

      // Guardrail seam: classify tool input BEFORE pending-persist and BEFORE
      // tool execution. Observe-only / fail-open. Sends only the tool name +
      // input — never tool output, LLM output, or full conversation state.
      await classifyGatewayGuardrail({
        hook: 'ai_gateway.tool_input',
        content: stringifyGuardrailValue({ toolName: call.toolName, input: call.input }),
        metadata: {
          turn_idx: turnIdx,
          call_idx: callIdx,
          tool_name: call.toolName,
        },
      });

      // Step 2: persist pending row + claim gbrainToolUseId. The caller's
      // callback handles uniqueness contention via ON CONFLICT DO NOTHING +
      // re-read pattern (see persistToolExecPending in subagent.ts).
      const { gbrainToolUseId } = (await opts.onToolCallStart?.(
        turnIdx,
        assistantMessageIdx,
        callIdx,
        call.toolName,
        call.input,
        call.toolCallId,
      )) ?? { gbrainToolUseId: `inline-${turnIdx}-${callIdx}` };

      // Replay short-circuit: prior outcome wins, idempotent re-execute allowed.
      const prior = opts.replayState?.priorTools.get(gbrainToolUseId);
      if (prior?.status === 'complete') {
        roundDoomStop = recordToolLoopResult(toolResultBlocks, call, prior.output, false, turnIdx, assistantMessageIdx, callIdx, opts.doomLoop);
        opts.onHeartbeat?.('tool_replay_complete', { turn_idx: turnIdx, tool_name: call.toolName });
        continue;
      }
      if (prior?.status === 'failed') {
        roundDoomStop = recordToolLoopResult(toolResultBlocks, call, prior.error ?? 'tool failed', true, turnIdx, assistantMessageIdx, callIdx, opts.doomLoop);
        opts.onHeartbeat?.('tool_replay_failed', { turn_idx: turnIdx, tool_name: call.toolName });
        continue;
      }
      if (prior?.status === 'pending' && !handler.idempotent) {
        // Non-idempotent crash-mid-execute. Surface as unrecoverable.
        stopReason = 'unrecoverable';
        throw new Error(
          `non-idempotent tool "${call.toolName}" pending on resume; gbrainToolUseId=${gbrainToolUseId} — cannot safely re-run`,
        );
      }

      // Step 3: execute (side effect).
      opts.onHeartbeat?.('tool_called', { turn_idx: turnIdx, tool_name: call.toolName });
      let settledOutput: unknown;
      let settledIsError = false;
      try {
        settledOutput = await handler.execute(call.input, opts.abortSignal ?? new AbortController().signal);
        // Step 4: settle complete.
        await opts.onToolCallComplete?.(gbrainToolUseId, settledOutput);
        opts.onHeartbeat?.('tool_result', { turn_idx: turnIdx, tool_name: call.toolName });
      } catch (err) {
        if (isAIInvocationPolicyError(err)) throw err;
        settledOutput = err instanceof Error ? err.message : String(err);
        settledIsError = true;
        const failRes = await opts.onToolCallFailed?.(gbrainToolUseId, settledOutput as string);
        if (failRes && !failRes.applied && failRes.status === 'complete') { settledOutput = failRes.output ?? null; settledIsError = false; }
        opts.onHeartbeat?.(settledIsError ? 'tool_failed' : 'tool_replay_complete', { turn_idx: turnIdx, tool_name: call.toolName, ...(settledIsError ? { error: settledOutput } : {}) });
      }
      // Step 5: observe outside settlement error handling so tracker throws never overwrite status='complete'.
      roundDoomStop = recordToolLoopResult(toolResultBlocks, call, settledOutput, settledIsError, turnIdx, assistantMessageIdx, callIdx, opts.doomLoop);
    }

    if (stopReason === 'aborted') break;

    // Persist + feed all tool results back as a single user message. The
    // persist-before-push mirrors onAssistantTurn's write-ordering: a crash
    // after this leaves a balanced transcript for the next resume.
    const userMessageIdx = messageIdx++;
    await opts.onToolResultTurn?.(turnIdx, userMessageIdx, toolResultBlocks, roundDoomStop ? { doomStop: roundDoomStop } : undefined);
    messages.push({ role: 'user', content: toolResultBlocks });

    turnIdx++;
    if (roundDoomStop) {
      terminalDoomStop = roundDoomStop;
      stopReason = 'doom_loop';
      break;
    }
  }

  if (turnIdx >= maxTurns && stopReason === 'end') {
    stopReason = 'max_turns';
  }

  return {
    finalText,
    totalTurns: turnIdx,
    totalUsage,
    stopReason,
    messages,
    ...(terminalDoomStop ? { doomStop: terminalDoomStop } : {}),
  };
}

// ---- Reranker (v0.35.0.0+) ----

/** Tagged error class for gateway.rerank() failures. `reason` classifies into the
 * shape applyReranker uses to decide between fail-open (network/timeout) and
 * loud-fail (auth — should have been caught by doctor). Mirror of the
 * RemoteMcpError pattern in src/core/mcp-client.ts. */
export class RerankError extends Error {
  // One edit in rerank-audit.ts covers both unions; `budget` is classified by
  // applyReranker from BudgetExhausted, never thrown as a RerankError.
  reason: Exclude<RerankFailureReason, 'budget'>;
  status?: number;
  constructor(message: string, reason: RerankError['reason'], status?: number) {
    super(message);
    this.name = 'RerankError';
    this.reason = reason;
    this.status = status;
  }
}

export interface RerankInput {
  query: string;
  documents: string[];
  topN?: number;
  /** Override the gateway-configured reranker model for this single call. */
  model?: string;
  signal?: AbortSignal;
  /** Timeout in ms (default 5000). Search hot path; long stalls degrade UX. */
  timeoutMs?: number;
  /** Provider-reported call facts (resolved model, score semantics, usage); System One reranker only. */
  onMeta?: (meta: RerankMeta) => void;
}

export interface RerankMeta { model_resolved: string; score_semantics: 'rubric'; input_tokens: number; output_tokens: number; latency_ms: number; batches: number }

export interface RerankResult {
  index: number;
  relevanceScore: number;
}

/**
 * Test seam — same pattern as `_embedTransport` / `_chatTransport`. Tests
 * install a stub via `__setRerankTransportForTests` to exercise the call-site
 * pipeline without hitting the network. Production never reads the override.
 */
type RerankTransport = (
  url: string,
  init: RequestInit,
) => Promise<Response>;
let _rerankTransport: RerankTransport | null = null;
export function __setRerankTransportForTests(fn: RerankTransport | null): void {
  _rerankTransport = fn;
}

const DEFAULT_RERANK_TIMEOUT_MS = 5000;

export async function rerank(input: RerankInput): Promise<RerankResult[]> {
  refuseUnscoped();
  if (!input.query) {
    throw new RerankError('rerank: query is required', 'unknown');
  }
  if (!input.documents || input.documents.length === 0) {
    return [];
  }

  const modelStr =
    input.model ??
    getRerankerModel() ??
    DEFAULT_RERANKER_MODEL;

  const tracker = __budgetStore.getStore() ?? null;
  const { parsed, recipe } = resolveRecipe(modelStr);
  const tp = recipe.touchpoints.reranker;
  if (!tp) {
    throw new RerankError(
      `Provider "${recipe.id}" does not declare a reranker touchpoint.`,
      'unknown',
    );
  }
  if (tp.models.length > 0 && !tp.models.includes(parsed.modelId)) {
    throw new RerankError(
      `Model "${parsed.modelId}" is not listed for ${recipe.name} reranker. ` +
      `Known: ${tp.models.join(', ')}.`,
      'unknown',
    );
  }
  const cfg = configFor(recipe, 'reranker');
  if (tp.wire_format === 'typesafe-systemone') { // System One reranker: packed score questions via the decide core (#5178 contract)
    if (recipe.authPresent && !recipe.authPresent(cfg.env)) { noKeyOnce(modelStr, 'TYPESAFE_API_KEY', input.query, input.documents.length); throw new RerankError(`Reranker ${modelStr} needs TYPESAFE_API_KEY (not set) — rerank skipped, results pass through unreranked.`, 'no_key'); }
    return rerankViaDecide(input, { model: modelStr, modelId: parsed.modelId, maxPayloadBytes: tp.max_payload_bytes, defaultTimeoutMs: DEFAULT_RERANK_TIMEOUT_MS, tracker, transport: _rerankTransport ?? ((u, init) => fetch(u, init)),
      url: `${applyOpenAICompatConfig(recipe, cfg).baseURL.replace(/\/$/, '')}${tp.path ?? '/systemone'}`, headers: { ...authToHeaders(applyResolveAuth(recipe, cfg, 'reranker')), 'Content-Type': 'application/json' } });
  }
  // v0.48.2 `no_key` preflight — fail-open, audit-only, once per process per
  // model (see noKeyOnce). A recipe without a custom resolveAuth needs every
  // `auth_env.required` key in the gateway env snapshot; when one is missing
  // there is no point issuing the HTTP call, so throw the dedicated skip
  // reason and let applyReranker pass results through without a per-query
  // audit row. Sunset keeps precedence (checked above). HTTP 401/403 below
  // stays `auth` = "key present but rejected".
  if (!recipe.resolveAuth) {
    const missingKey = (recipe.auth_env?.required ?? []).find((k) => !cfg.env[k]);
    if (missingKey) {
      noKeyOnce(modelStr, missingKey, input.query, input.documents.length);
      throw new RerankError(
        `Reranker ${modelStr} needs ${missingKey} (not set) — rerank skipped, results pass ` +
          `through unreranked.${savedKeyNote(missingKey)} Fix: export ${missingKey}=… or gbrain config set search.reranker.enabled false`,
        'no_key',
      );
    }
  }
  const compat = applyOpenAICompatConfig(recipe, cfg);
  // legacy `/models/rerank`; openai-style providers like llama.cpp's
  // llama-server set `/v1/rerank`; Voyage sets `/rerank`. Response shape is
  // shared across all current dialects ({results: [{index, relevance_score}]});
  // the only request-side difference is the top-N key, declared per recipe via
  // `top_param` (v0.46.3).
  const url = `${compat.baseURL.replace(/\/$/, '')}${tp.path ?? '/rerank'}`;
  let auth: { apiKey?: string; headers?: Record<string, string> };
  try {
    auth = applyResolveAuth(recipe, cfg, 'reranker');
  } catch (err) {
    if (err instanceof AIConfigError) {
      throw new RerankError(err.message, 'auth');
    }
    throw err;
  }
  // applyResolveAuth returns { apiKey } for Bearer-style auth (SDK's native
  // path) or { headers } for custom-header providers (Azure). v0.37.6.0:
  // recipes can ALSO declare default_headers (attribution etc.) which flow
  // through `auth.headers` alongside Bearer-style apiKey. The merge below
  // materializes both shapes so static-default-headers ride on the reranker
  // wire path the same way they ride the SDK paths.
  const authHeaders = authToHeaders(auth);
  const body = JSON.stringify({
    model: parsed.modelId,
    query: input.query,
    documents: input.documents,
    ...(input.topN !== undefined ? { [tp.top_param ?? 'top_n']: input.topN } : {}),
  });

  // Pre-flight payload size guard (CDX1-F17 / plan Phase 3 cost guard). The
  // so applyReranker can fail-open without ever issuing the HTTP request.
  const bodyBytes = Buffer.byteLength(body, 'utf8');
  if (bodyBytes > tp.max_payload_bytes) {
    throw new RerankError(
      `Rerank payload ${bodyBytes} bytes exceeds ${tp.max_payload_bytes} ` +
      `byte cap for ${recipe.name}`,
      'payload_too_large',
    );
  }

  // Build headers from resolveAuth (default applies Bearer-style header).
  const headers = new Headers(authHeaders);
  headers.set('Content-Type', 'application/json');

  // Budget admission happens HERE — after every preflight that can skip the
  // call (no_key, unknown model, payload cap) and BEFORE
  // the abort timer is armed, so a BudgetExhausted throw leaves no live timer.
  // A reservation ahead of the preflights was never settled when they threw,
  // leaking one projection per search on a keyless brain under a cost cap.
  // Reranker pricing resolves through the embedding pricing table (the default
  // model is priced); an unpriced custom reranker still hits the warn-once
  // (no cap) / TX2 hard-fail (cap set) path. record() below settles it by
  // id; a policy refusal releases it in the finally. The estimate honors the
  // recipe's tokenizer density (Voyage declares ~1 char/token on dense
  // payloads) so a cap cannot be under-reserved ~4× by CJK/JSON docs.
  const rerankChars = input.query.length + input.documents.reduce((s, d) => s + d.length, 0);
  const reservation = tracker?.reserve({
    modelId: modelStr, estimatedInputTokens: Math.ceil(rerankChars / (recipe.touchpoints.embedding?.chars_per_token ?? 4)), maxOutputTokens: 0, kind: 'rerank', label: 'gateway.rerank',
  });

  // Timeout via AbortController; merges with caller-supplied signal.
  const ctrl = new AbortController();
  const timeoutMs = input.timeoutMs ?? DEFAULT_RERANK_TIMEOUT_MS;
  let timedOut = false;
  const t = setTimeout(() => { timedOut = true; ctrl.abort(new Error('rerank timed out')); }, timeoutMs);
  if (input.signal) {
    if (input.signal.aborted) ctrl.abort(input.signal.reason);
    else input.signal.addEventListener('abort', () => ctrl.abort(input.signal!.reason), { once: true });
  }

  let _rerankRecorded = false;
  const _rerankRecord = (failed: boolean): void => {
    if (_rerankRecorded) return;
    _rerankRecorded = true;
    const totalChars = input.query.length + input.documents.reduce((s, d) => s + d.length, 0);
    recordOnTracker(tracker, {
      modelId: modelStr,
      reservation,
      inputTokens: Math.ceil(totalChars / 4),
      outputTokens: 0,
      kind: 'rerank',
      label: 'gateway.rerank',
      estimated: true,
      failed,
    });
  };
  try {
    const transport: RerankTransport = _rerankTransport ?? ((u, init) => fetch(u, init));
    const maxInputTokens = rerankRequestMaxInputTokens(input.query, input.documents);
    const resp = await invokeAI({ operation: 'gateway.rerank', kind: 'rerank', model: modelStr, maxInputTokens, estimatedInputTokens: Math.ceil(rerankChars / (recipe.touchpoints.embedding?.chars_per_token ?? 4)) }, () => transport(url, {
      method: 'POST',
      headers,
      body,
      signal: ctrl.signal,
    }), responseInvocationUsage);
    if (!resp.ok) {
      let msg = `rerank HTTP ${resp.status}`;
      try {
        const txt = await resp.text();
        if (txt) msg = `${msg}: ${redactKeys(txt).slice(0, 500)}`;
      } catch {
        // Body read failed — preserve status-only message.
      }
      const reason: RerankError['reason'] =
        resp.status === 401 || resp.status === 403
          ? 'auth'
          : resp.status === 429
          ? 'rate_limit'
          : resp.status >= 500
          ? 'network'
          : 'unknown';
      throw new RerankError(msg, reason, resp.status);
    }
    const json: any = await resp.json().catch((err: unknown) => { throw timedOut ? err : new RerankError('rerank: malformed response (body is not JSON)', 'unknown'); });
    // v0.46.3: two response dialects share the item shape {index,
      // `results[]`, Voyage's REST returns `data[]` ({object: "list", data:
    // [...]}, live-wire verified 2026-08-15; Voyage's Python SDK renames it
    // `results`, which is why docs-level checks get this wrong). Accept both.
    const items: any[] | null = Array.isArray(json?.results)
      ? json.results
      : Array.isArray(json?.data)
        ? json.data
        : null;
    if (!items) {
      throw new RerankError('rerank: malformed response (no results/data array)', 'unknown');
    }
    const mapped = items.map((r: any) => ({
      index: typeof r.index === 'number' ? r.index : 0,
      relevanceScore: typeof r.relevance_score === 'number' ? r.relevance_score : 0,
    }));
    _rerankRecord(false);
    return mapped;
  } catch (err) {
    if (isAIInvocationPolicyError(err)) throw err;
    _rerankRecord(true);
    if (err instanceof RerankError) throw err;
    // fetch rejects with the abort reason itself (a plain Error, not an AbortError), so the flag is the tell.
    if (timedOut) throw new RerankError(`rerank timed out after ${timeoutMs}ms`, 'timeout');
    if (err && typeof err === 'object' && (err as any).name === 'AbortError') throw new RerankError((err as Error).message || 'rerank aborted', 'unknown');
    // No HTTP response at all (connection refused, DNS, reset) is `unreachable`; a provider 5xx is `network`.
    const msg = err instanceof Error ? err.message : String(err);
    throw new RerankError(`rerank: ${redactKeys(msg)}`, 'unreachable');
  } finally {
    clearTimeout(t);
    tracker?.release(reservation);
  }
}

// ---- Decide (System One; logic in src/core/ai/decide/) ----

let _decideTransport: RerankTransport | null = null;
/** Test seam for System One decide requests (same shape as the rerank seam). */
export function __setDecideTransportForTests(fn: RerankTransport | null): void { _decideTransport = fn; }
export function decideTransport(): RerankTransport { return _decideTransport ?? ((u, init) => fetch(u, init)); }
/** One logical typed decision; see src/core/ai/decide/index.ts and docs/architecture/decide.md. */
export function decide(req: DecideRequest, ctx: DecideContext): Promise<DecideResult> { return runDecide(req, ctx); }

// ---- Future touchpoint stubs ----

class NotMigratedYet extends AIConfigError {
  constructor(touchpoint: string) {
    super(`${touchpoint} has not been migrated to the gateway yet.`);
    this.name = 'NotMigratedYet';
  }
}

export async function chunk(): Promise<never> { throw new NotMigratedYet('chunking'); }
export async function transcribe(): Promise<never> { throw new NotMigratedYet('transcription'); }
export async function enrich(): Promise<never> { throw new NotMigratedYet('enrichment'); }
export async function improve(): Promise<never> { throw new NotMigratedYet('improve'); }
