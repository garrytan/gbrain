/**
 * Transport facts for OpenAI-compatible providers other than OpenAI itself: the first piece of one provider client
 * (audit R1, plan GST-605 Phase 1). Reader models live in COMPAT_PROVIDERS (today Particle's particle-1 and Google's
 * Gemini 4 Neon) and judge-only models in JUDGE_PROVIDERS (today Gemini 4 Argon and Gemini 3.8 Flash).
 *
 * The module builds a request (`compatRequest`), sends it exactly once (`compatSend`), parses the response
 * (`parseCompatResponse`) and classifies an error (`classifyCompatError`, `compatError`). It never retries and
 * writes no receipts: each runner keeps its own retry loop, agent loop and receipts and calls these pieces inside
 * them. Existing OpenAI and Anthropic transports do not use it, so their requests are unchanged.
 *
 * Particle (docs.particle.ai and its /v1/models listing, checked 2026-10-31): Chat Completions at
 * https://api.particle.ai/v1 (https://us.api.particle.ai/v1 serves the same API from US-only GPUs) with the bearer
 * key PARTICLE_API_KEY. Requests name `particle-1`; responses name `particle-ai/particle-1`. It reasons unless
 * told not to and bills reasoning as output, so every request sends `reasoning_effort` and an output limit with
 * room for reasoning. It is never sent `temperature` or `seed` (Particle then samples with top_p 0.85), except by
 * the weight canary's explicit `canary` sampling mode. Its `/v1/responses` route is WebSocket-only (HTTP answers
 * 405), so nothing here calls it.
 *
 * Gemini (ai.google.dev/gemini-api/docs/openai, checked 2026-11-04): Chat Completions at
 * https://generativelanguage.googleapis.com/v1beta/openai with the bearer key GEMINI_API_KEY. gemini-4-argon thinks
 * at the effort sent (`low`, `medium` or `high`), and its thinking shares the output limit, so every request sends an
 * output limit with room for thinking (the row's output floor). It is a judge only: GST-1365's third-family referee.
 * gemini-3.8-flash (aistudio.google.com/docs/models/gemini-3.8-flash and /docs/thinking, checked 2026-11-09: input
 * 1,048,576 tokens, output 65,536; thinking always on, Google's default medium, levels low, medium and high, `minimal`
 * an error) is BG1's canonical judge. Google's advice is to lower the thinking level rather than set a small output
 * limit, so it runs at low with a 2,048-token floor, the metering proxy's default judge route cap, and its calls pass
 * the proxy's judge route as they are. Whether low thinking leaves a verdict room in 2,048 tokens is unmeasured until
 * stage 1's smoke.
 *
 * Credit stop: Particle is prepaid, and an empty balance answers HTTP 402. Any 402 on a request here that carries
 * neither metering proxy's own marker is credit exhaustion and becomes `ParticleCreditExhausted`, which keeps
 * `BudgetExceededError`'s contract (its name, a message starting `budget:`, `status` 402), so every runner's
 * existing budget stop ends the run. The empty-balance body was never probed (that needs an empty account), so the
 * body is recorded, never required. A proxy's own 402 stays a plain budget stop.
 */
import { BudgetExceededError, priceRequest } from '../budget-ledger.ts';
import { responseMeta, type ReceiptRequest, type ResponseMeta } from '../usage-receipt.ts';

export interface CompatModel {
  /** The id a request sends. */
  request_id: string;
  /** The id responses report. */
  response_model: string;
  context_tokens: number;
  /** The largest output limit the provider accepts. */
  output_ceiling: number;
  /** The effort sent when the caller names none. */
  default_effort: string;
  /** The smallest output limit sent outside the canary, so reasoning cannot use up the answer's room. */
  output_floor: number;
  /** Every effort the provider lists, mapped to the level it runs at. */
  efforts: Readonly<Record<string, string>>;
}

export interface CompatProvider {
  /** The provider's name in messages. */
  label: string;
  base_url_env: string;
  base_url_default: string;
  /** Other documented base URLs for the same API. */
  base_url_alternates: readonly string[];
  key_env: string;
  output_limit_field: 'max_completion_tokens';
  /** Usage follows OpenAI Chat Completions (`openai-chat` in usage-receipt.ts). */
  usage: 'openai';
  /** Whether the endpoint accepts OpenAI's `prompt_cache_key` field; Google's /v1beta/openai endpoint rejects unknown fields with HTTP 400. */
  supports_prompt_cache_key: boolean;
  /** Whether the endpoint accepts an explicit `temperature` outside canary mode (Particle samples at its own default; Gemini accepts `temperature: 0` for calibrated judging). */
  supports_temperature: boolean;
  /** Where these facts come from, and when they were checked. */
  source: string;
  models: Readonly<Record<string, CompatModel>>;
}

export const COMPAT_PROVIDERS: Readonly<Record<string, CompatProvider>> = {
  particle: {
    label: 'Particle',
    base_url_env: 'PARTICLE_BASE_URL',
    base_url_default: 'https://api.particle.ai/v1',
    base_url_alternates: ['https://us.api.particle.ai/v1'],
    key_env: 'PARTICLE_API_KEY',
    output_limit_field: 'max_completion_tokens',
    usage: 'openai',
    supports_prompt_cache_key: true,
    supports_temperature: false,
    source: 'docs.particle.ai and GET /v1/models, checked 2026-10-31',
    models: {
      'particle-1': {
        request_id: 'particle-1',
        response_model: 'particle-ai/particle-1',
        context_tokens: 1_048_576,
        output_ceiling: 131_072,
        default_effort: 'high',
        output_floor: 16_000,
        efforts: { none: 'none', minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'high', max: 'max', ultra: 'max' },
      },
    },
  },
  gemini: {
    label: 'Gemini',
    base_url_env: 'GEMINI_OPENAI_BASE_URL',
    base_url_default: 'https://generativelanguage.googleapis.com/v1beta/openai',
    base_url_alternates: [],
    key_env: 'GEMINI_API_KEY',
    output_limit_field: 'max_completion_tokens',
    usage: 'openai',
    supports_prompt_cache_key: false,
    supports_temperature: true,
    source: 'ai.google.dev/gemini-api/docs/openai and aistudio.google.com/docs/long-context (gemini-4-neon: 1,048,576 context, 65,536 default output, thinking levels minimal->low/low/medium/high/xhigh), checked 2026-12-01',
    models: {
      'gemini-4-neon': {
        request_id: 'gemini-4-neon',
        response_model: 'gemini-4-neon',
        context_tokens: 1_048_576,
        output_ceiling: 65_536,
        default_effort: 'high',
        output_floor: 16_000,
        efforts: { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
      },
    },
  },
};

/**
 * OpenAI-compatible models that only judge: built and sent by the same pieces as COMPAT_PROVIDERS, but never a reader,
 * agent or answer model, so nothing that routes readers (qa-v2's hasChatRoute, the workload suites, baselines) sees them.
 * Today Gemini 4 Argon (GST-1365's third-family referee) and Gemini 3.8 Flash (BG1's canonical judge).
 */
export const JUDGE_PROVIDERS: Readonly<Record<string, CompatProvider>> = {
  gemini: {
    label: 'Gemini',
    base_url_env: 'GEMINI_OPENAI_BASE_URL',
    base_url_default: 'https://generativelanguage.googleapis.com/v1beta/openai',
    base_url_alternates: [],
    key_env: 'GEMINI_API_KEY',
    output_limit_field: 'max_completion_tokens',
    usage: 'openai',
    supports_prompt_cache_key: false,
    supports_temperature: true,
    source: 'ai.google.dev/gemini-api/docs/openai and GET /v1beta/models (gemini-4-argon listed), checked 2026-11-04; gemini-3.8-flash from aistudio.google.com/docs/models/gemini-3.8-flash and /docs/thinking, checked 2026-11-09',
    models: {
      'gemini-4-argon': {
        request_id: 'gemini-4-argon',
        response_model: 'gemini-4-argon',
        context_tokens: 1_048_576,
        output_ceiling: 65_536,
        default_effort: 'high',
        output_floor: 8_192,
        efforts: { low: 'low', medium: 'medium', high: 'high' },
      },
      'gemini-3.8-flash': {
        request_id: 'gemini-3.8-flash',
        response_model: 'gemini-3.8-flash',
        context_tokens: 1_048_576,
        output_ceiling: 65_536,
        default_effort: 'low',
        output_floor: 2_048,
        efforts: { low: 'low', medium: 'medium', high: 'high' },
      },
    },
  },
};

/** The row of an OpenAI-compatible provider, reader or judge-only. */
export const compatProviderRow = (provider: string): CompatProvider | undefined => own(COMPAT_PROVIDERS, provider) ?? own(JUDGE_PROVIDERS, provider);

/** One OpenAI-compatible model's provider and model rows, checking reader models first, then judge-only ones. */
export function compatModelRow(providerName: string, modelName: string): { provider: CompatProvider; row: CompatModel } | undefined {
  for (const table of [COMPAT_PROVIDERS, JUDGE_PROVIDERS]) {
    const provider = own(table, providerName);
    const row = provider ? own(provider.models, modelName) : undefined;
    if (provider && row) return { provider, row };
  }
  return undefined;
}

/** The models every model-comparison run includes (plan GST-605, decision B). A runner lists any it cannot route under `models_not_run`. */
export const PRIMARY_MODELS = ['anthropic:claude-opus-5-5', 'particle:particle-1'] as const;

export interface ModelNotRun { model: string; reason: string }

/** The primary models a lane has no route for, each with its reason, for that lane's manifest `models_not_run`. */
export function modelsNotRun(lane: string, hasRoute: (model: string) => boolean): ModelNotRun[] {
  return PRIMARY_MODELS.filter(model => !hasRoute(model)).map(model => ({ model, reason: `${lane} has no ${model.slice(0, model.indexOf(':'))}: route` }));
}

/** The value of `table[key]` when `key` is the table's own key; an inherited name such as `toString` is never a row. */
function own<T>(table: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** A provider's base URL, read from the passed environment when called (a metering proxy sets it per slot). */
export function compatBaseUrl(provider: string, env: Record<string, string | undefined> = process.env): string {
  const row = compatProviderRow(provider);
  if (!row) throw new Error(`no OpenAI-compatible provider ${JSON.stringify(provider)} in COMPAT_PROVIDERS or JUDGE_PROVIDERS (eval/runner/providers/openai-compatible.ts)`);
  return (env[row.base_url_env] || row.base_url_default).replace(/\/+$/, '');
}

export interface CompatToolCall { id: string; type: 'function'; function: { name: string; arguments: string }; extra_content?: Record<string, unknown> }
export interface CompatTool { type: 'function'; function: { name: string; description?: string; parameters: Record<string, unknown> } }
export interface CompatMessage { role: 'system' | 'user' | 'assistant' | 'tool'; content: string | null; tool_calls?: CompatToolCall[]; tool_call_id?: string }

/**
 * Sampling controls for scripts/particle-canary.ts only, which watches for silent weight changes. A counted caller
 * never sets them (test/eval/openai-compatible.test.ts checks every caller), and the mode refuses any effort but
 * `none` and any output limit above CANARY_MAX_OUTPUT_TOKENS, so a reader request cannot carry it.
 */
export interface CanarySampling { mode: 'canary'; temperature: number; seed: number; top_logprobs: number }
export const CANARY_MAX_OUTPUT_TOKENS = 64;

export interface CompatOptions {
  /** One of the model's listed efforts; the model's default (`high` for particle-1) when omitted. */
  effort?: string;
  /** Raised to the model's output floor outside the canary; refused above its output ceiling. */
  maxOutputTokens?: number;
  /** Calibrated judge override for the model's output floor (readers leave unset to keep the full model floor). */
  outputFloor?: number;
  tools?: CompatTool[];
  /** Sent with `tools` only; `auto` when omitted. */
  toolChoice?: 'auto' | 'none' | 'required' | { type: 'function'; function: { name: string } };
  promptCacheKey?: string;
  /** Sent only when the provider declares supports_temperature (e.g. Gemini calibrated judging at temperature 0). */
  temperature?: number | null;
  sampling?: CanarySampling;
}

export interface CompatRequest {
  /** The provider's key in COMPAT_PROVIDERS. */
  provider: string;
  /** `provider:model` as the caller named it. */
  model: string;
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  /** What the request sends, for the receipt's `request` field. */
  sent: ReceiptRequest;
}

/**
 * One Chat Completions request for `provider:model`. Pure: the base URL and key come from `env` at call time, never
 * from module load, so a proxy slot's environment applies. Refuses a provider or model not in the table, a missing
 * key, an effort the provider does not list and an output limit above the model's ceiling.
 */
export function compatRequest(model: string, messages: CompatMessage[], opts: CompatOptions = {}, env: Record<string, string | undefined> = process.env): CompatRequest {
  const at = model.indexOf(':');
  const providerName = at > 0 ? model.slice(0, at) : '';
  const providerMeta = compatProviderRow(providerName);
  if (!providerMeta) throw new Error(`${model}: no OpenAI-compatible provider ${JSON.stringify(providerName)} in COMPAT_PROVIDERS or JUDGE_PROVIDERS (eval/runner/providers/openai-compatible.ts)`);
  const found = compatModelRow(providerName, model.slice(at + 1));
  if (!found) throw new Error(`${model}: not a ${providerMeta.label} model in COMPAT_PROVIDERS; add its row (context, output ceiling, efforts) from the provider's model list first`);
  const { provider, row } = found;
  const key = env[provider.key_env];
  if (!key) throw new Error(`${model}: ${provider.key_env} is not set`);
  const effort = opts.effort ?? row.default_effort;
  const effective = own(row.efforts, effort);
  if (effective === undefined) throw new Error(`${model}: reasoning effort ${JSON.stringify(effort)} is not one ${provider.label} lists (${Object.keys(row.efforts).join(', ')})`);
  if (opts.sampling && opts.sampling.mode !== 'canary') throw new Error(`${model}: unknown sampling mode ${JSON.stringify(opts.sampling.mode)}`);
  const canary = opts.sampling ?? null;
  if (opts.outputFloor !== undefined && (!Number.isInteger(opts.outputFloor) || opts.outputFloor < 1 || opts.outputFloor > row.output_ceiling)) {
    throw new Error(`${model}: output floor ${opts.outputFloor} is outside 1 to ${row.output_ceiling}`);
  }
  const floor = opts.outputFloor ?? row.output_floor;
  const limit = canary ? opts.maxOutputTokens ?? CANARY_MAX_OUTPUT_TOKENS : Math.max(opts.maxOutputTokens ?? floor, floor);
  if (canary && (effort !== 'none' || limit > CANARY_MAX_OUTPUT_TOKENS)) throw new Error(`${model}: canary sampling runs only at effort none with at most ${CANARY_MAX_OUTPUT_TOKENS} output tokens`);
  if (!Number.isInteger(limit) || limit < 1 || limit > row.output_ceiling) throw new Error(`${model}: output limit ${limit} is outside 1 to ${row.output_ceiling}`);
  const temperature = !canary && provider.supports_temperature && opts.temperature !== undefined && opts.temperature !== null ? opts.temperature : null;
  if (temperature !== null && (typeof temperature !== 'number' || !Number.isFinite(temperature) || temperature < 0 || temperature > 2)) {
    throw new Error(`${model}: temperature ${JSON.stringify(temperature)} must be between 0 and 2`);
  }
  const body: Record<string, unknown> = {
    model: row.request_id, messages,
    ...(opts.tools ? { tools: opts.tools, tool_choice: opts.toolChoice ?? 'auto' } : {}),
    reasoning_effort: effort, [provider.output_limit_field]: limit,
    ...(opts.promptCacheKey !== undefined && provider.supports_prompt_cache_key ? { prompt_cache_key: opts.promptCacheKey } : {}),
    ...(temperature !== null ? { temperature } : {}),
    ...(canary ? { temperature: canary.temperature, seed: canary.seed, logprobs: true, top_logprobs: canary.top_logprobs } : {}),
  };
  return {
    provider: providerName, model, url: `${compatBaseUrl(providerName, env)}/chat/completions`,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` }, body,
    sent: { effort_sent: effort, effort_effective: effective, output_limit_field: provider.output_limit_field, output_limit: limit, temperature_sent: canary?.temperature ?? temperature, seed_sent: canary?.seed ?? null },
  };
}

export interface CompatLogprob { token: string; logprob: number; top: Array<{ token: string; logprob: number }> }

export interface CompatResponse {
  id: string | null;
  /** The message content only, possibly empty when the model stopped at its output limit; reasoning text never fills it. */
  text: string;
  /** The raw finish reason (`stop`, `length`, `tool_calls`). */
  finish: string | null;
  /** The raw usage object (OpenAI chat convention: reasoning inside completion_tokens, cached reads inside prompt_tokens). */
  usage: Record<string, unknown> | null;
  response_model: string | null;
  tool_calls: CompatToolCall[];
  /** Per output token, when the request asked for log probabilities (the canary). */
  logprobs: CompatLogprob[] | null;
  meta: ResponseMeta;
}

const isObject = (v: unknown): v is Record<string, any> => !!v && typeof v === 'object' && !Array.isArray(v);

/**
 * A response's fields, read defensively: a malformed part of a billed 2xx answer is dropped, never thrown, so the
 * answer and its usage reach the caller's receipt. A tool call that is not an object is dropped. Log probabilities are
 * kept only when every token entry is an object whose `top_logprobs` is absent or a list of objects; else they are null.
 */
export function parseCompatResponse(json: unknown): CompatResponse {
  const r = (json && typeof json === 'object' ? json : {}) as Record<string, any>;
  const choice = Array.isArray(r.choices) ? r.choices[0] ?? {} : {};
  const message = choice.message ?? {};
  const listed = choice.logprobs?.content;
  const content = Array.isArray(listed) && listed.every(t => isObject(t) && (t.top_logprobs == null || (Array.isArray(t.top_logprobs) && t.top_logprobs.every(isObject))))
    ? listed as Array<Record<string, any>> : null;
  return {
    id: typeof r.id === 'string' ? r.id : null,
    text: typeof message.content === 'string' ? message.content
      : Array.isArray(message.content) ? message.content.filter((p: any) => p?.type === 'text' && typeof p.text === 'string').map((p: any) => p.text).join('') : '',
    finish: typeof choice.finish_reason === 'string' ? choice.finish_reason : null,
    usage: r.usage && typeof r.usage === 'object' ? r.usage : null,
    response_model: typeof r.model === 'string' ? r.model : null,
    tool_calls: Array.isArray(message.tool_calls) ? message.tool_calls.filter(isObject) : [],
    logprobs: content ? content.map(t => ({ token: String(t.token), logprob: Number(t.logprob), top: (t.top_logprobs ?? []).map((x: Record<string, unknown>) => ({ token: String(x.token), logprob: Number(x.logprob) })) })) : null,
    meta: responseMeta(json),
  };
}

/** The longest Retry-After any runner waits; a longer one is cut to this and the wait is recorded. */
export const RETRY_AFTER_CAP_MS = 120_000;

/** The metering proxies' own refusals: the lease proxy's `metering proxy:` messages and the harness proxy's `mpw_budget_refused` type. */
export const PROXY_REFUSAL_MARKERS = ['metering proxy:', 'mpw_budget_refused'] as const;

export type CompatErrorKind = 'credit_exhausted' | 'proxy_budget' | 'context_overflow' | 'rate_limited' | 'server' | 'client';

export interface CompatErrorInfo {
  provider: string;
  status: number;
  kind: CompatErrorKind;
  /** 429 and 5xx: worth another attempt under the runner's own retry rules. */
  retryable: boolean;
  /** The provider's Retry-After as milliseconds, capped at RETRY_AFTER_CAP_MS; null when it sent none. */
  retryAfterMs: number | null;
  body: string;
}

function retryAfter(value: string | null | undefined): number | null {
  if (!value?.trim()) return null;
  const seconds = Number(value.trim());
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(0, Math.round(ms)), RETRY_AFTER_CAP_MS) : null;
}

/**
 * Classify a non-2xx answer to a request built here, from its status, body text and headers. A metering proxy's budget
 * refusal is a budget stop at any status: the lease proxy refuses with 402 when the lease cannot cover a request, 503
 * when it holds no key for the provider and 403 for a model off the cell's allowlist.
 */
export function classifyCompatError(provider: string, status: number, body: string, headers?: Headers | Record<string, string | undefined>): CompatErrorInfo {
  const header = headers instanceof Headers ? headers.get('retry-after') : Object.entries(headers ?? {}).find(([k]) => k.toLowerCase() === 'retry-after')?.[1];
  const proxy = PROXY_REFUSAL_MARKERS.some(m => body.includes(m));
  const kind: CompatErrorKind = proxy && (status === 402 || /"type":"budget"/.test(body)) ? 'proxy_budget'
    : status === 402 ? 'credit_exhausted'
    : status === 429 ? 'rate_limited'
    : status >= 500 ? 'server'
    : status === 400 && /context[_ ]length|context window|prompt is too long|too many tokens|maximum context|input is too long|exceeds the context/i.test(body) ? 'context_overflow'
    : 'client';
  return { provider, status, kind, retryable: kind === 'rate_limited' || kind === 'server', retryAfterMs: retryAfter(header), body };
}

/** A non-2xx answer that is not a budget stop, or a 2xx answer without a usable `choices[0].message` (`compatSend`). */
export class CompatHttpError extends Error {
  readonly status: number;
  readonly kind: CompatErrorKind;
  readonly retryable: boolean;
  readonly retryAfterMs: number | null;
  readonly body: string;
  /** The usage a 2xx answer without `choices[0].message` still reported (the provider may have billed it), for the attempt's receipt. */
  readonly usage: Record<string, unknown> | null;
  constructor(info: CompatErrorInfo, usage: Record<string, unknown> | null = null) {
    super(`${info.provider} ${info.status}: ${info.body.slice(0, 300)}`);
    this.name = 'CompatHttpError';
    this.status = info.status;
    this.kind = info.kind;
    this.retryable = info.retryable;
    this.retryAfterMs = info.retryAfterMs;
    this.body = info.body;
    this.usage = usage;
  }
}

/**
 * A request that timed out at the client (TimeoutError or AbortError) or at a gateway in front of the provider (a 504,
 * which the lease proxy answers when its own upstream deadline passes). The provider may have billed it, so a caller
 * never sends it again.
 */
export function compatTimedOut(e: unknown): boolean {
  const err = e as { name?: string; status?: number } | null;
  return err?.name === 'TimeoutError' || err?.name === 'AbortError' || err?.status === 504;
}

/**
 * The error codes Bun's fetch gives a request that failed before any byte of it was sent, so the provider never saw it
 * (issue #288). Each was provoked on Bun 1.4.4: a refused connection (ECONNREFUSED), a host name that did not resolve
 * (ENOTFOUND, or EAI_AGAIN with no reachable resolver), a connect with no route or no source address (ENETUNREACH,
 * EADDRNOTAVAIL), a URL fetch refused (ERR_INVALID_URL), and a server certificate the client rejected in the TLS
 * handshake, where the server read no byte of the request. test/eval/openai-compatible.test.ts provokes each one it
 * can on loopback. EPROTO and ECONNRESET stay off the list although Bun can give them before sending (a server that does
 * not speak TLS, or closes on the TLS hello), because it gives the same codes after a request went out (a TLS record
 * corrupted after the request arrived, a connection closed after the request was read).
 */
export const COMPAT_PRE_SEND_CODES: ReadonlySet<string> = new Set([
  'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EADDRNOTAVAIL', 'ERR_INVALID_URL',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_SIGNATURE_FAILURE',
]);

/** A request that failed before any byte of it was sent (`COMPAT_PRE_SEND_CODES`): the only transport failure a client or a metering proxy sends again. */
export function compatNeverSent(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === 'string' && COMPAT_PRE_SEND_CODES.has(code);
}

/**
 * A transport failure after which the provider may hold the request: an error with no HTTP status that is not a budget
 * stop (`BudgetExceededError`, which `assertMetered`, a ledger guard and a credit stop throw), not a timeout
 * (`compatTimedOut`) and not a failure proven to happen before any byte was sent (`compatNeverSent`). A reset or closed
 * connection, a malformed status line or header, a bad Content-Length, a bad chunk, a body that fails to decompress and
 * any failure Bun names otherwise are all lost (issue #288). A received HTTP status is an answer, so it is never one.
 */
export function compatConnectionLost(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const { name, status } = e as { name?: unknown; status?: unknown };
  return typeof status !== 'number' && name !== 'BudgetExceededError' && !compatTimedOut(e) && !compatNeverSent(e);
}

/**
 * A request the provider may have billed: it timed out (`compatTimedOut`), its transport failed other than before any
 * byte was sent (`compatConnectionLost`), or it was answered 2xx without a usable `choices[0].message` (an error carrying
 * that 2xx status, issue #280). A caller never sends it again, with or without a metering proxy in front, and both
 * metering proxies answer a particle request that failed this way 504, never the 502 a client sends again.
 */
export function compatMayHaveBilled(e: unknown): boolean {
  const err = e as { status?: unknown; usage?: unknown } | null;
  const status = err?.status;
  const hasBilledUsage = isObject(err?.usage) && Object.values(err.usage).some(v => typeof v === 'number' && Number.isFinite(v) && v > 0);
  return compatTimedOut(e) || compatConnectionLost(e) || (typeof status === 'number' && status >= 200 && status < 300) || hasBilledUsage;
}

/**
 * A provider answered 402 without a proxy's marker: Particle's prepaid balance is empty, or another provider's billing
 * refused the request. The message names the provider the request went to. Throw it after the failing attempt's receipt is written.
 */
export class ParticleCreditExhausted extends BudgetExceededError {
  readonly status = 402;
  constructor(readonly body: string, readonly provider = 'particle') {
    super(provider === 'particle'
      ? `budget: Particle credit exhausted (HTTP 402); top up the balance at platform.particle.ai before rerunning. Body: ${body.slice(0, 300)}`
      : `budget: ${provider} answered HTTP 402, so its billing refused the request; check that provider's account before rerunning. Body: ${body.slice(0, 300)}`);
  }
}

/** The error to throw for a classified answer: the credit stop, a proxy's budget stop, or a CompatHttpError. */
export function compatError(info: CompatErrorInfo, usage: Record<string, unknown> | null = null): Error {
  if (info.kind === 'credit_exhausted') return new ParticleCreditExhausted(info.body, info.provider);
  if (info.kind === 'proxy_budget') return Object.assign(new BudgetExceededError(`budget: the metering proxy refused the ${info.provider} request (HTTP ${info.status}): ${info.body.slice(0, 300)}`), { status: info.status, body: info.body });
  return new CompatHttpError(info, usage);
}

/** A loopback host: a metering proxy slot or the keyless fake. */
export function isLoopbackUrl(url: string): boolean {
  return /^(localhost|127(\.\d{1,3}){3}|\[::1\])$/.test(new URL(url).hostname);
}

/** A URL a provider's bearer key must never be sent to: a host that is not loopback, reached without https (issue #277). */
export function carriesKeyInCleartext(url: string): boolean {
  return !isLoopbackUrl(url) && new URL(url).protocol !== 'https:';
}

/**
 * Refuse a request the budget ledger cannot price, unless it goes to a loopback host (a metering proxy slot, which
 * meters itself, or the keyless fake): the ledger's guard forwards a host it cannot price unmetered. A host that is not
 * loopback must also be reached over https, because the request carries the provider's bearer key (issue #277).
 */
export function assertMetered(req: CompatRequest): void {
  if (isLoopbackUrl(req.url)) return;
  const { protocol, hostname } = new URL(req.url);
  const label = compatProviderRow(req.provider)?.label ?? req.provider;
  if (!priceRequest(req.url, req.body)) throw new BudgetExceededError(`budget: the ledger cannot price ${hostname.replace(/\.$/, '')}, so this ${label} request would spend unmetered; register the host and the model's price in eval/runner/budget-ledger.ts first`);
  if (carriesKeyInCleartext(req.url)) throw new BudgetExceededError(`budget: ${protocol}//${hostname} would carry the ${label} key in cleartext; a host that is not loopback is reached only over https`);
}

/**
 * Send one request, once, after `assertMetered`. A non-2xx answer throws `compatError`'s error; the caller's own loop
 * decides any retry. A 2xx answer without `choices[0].message`, or whose body is not JSON, is an error carrying its 2xx
 * status and the usage it reported, never an empty answer, and it is not retryable: the provider answered, so it may
 * have billed it (`compatMayHaveBilled`, issue #280). `timeoutMs` (300 s unless given) is the only deadline: Bun's own
 * 300-second fetch timeout is off, so a longer deadline holds.
 */
export async function compatSend(req: CompatRequest, opts: { fetchImpl?: typeof fetch; timeoutMs?: number } = {}): Promise<CompatResponse> {
  assertMetered(req);
  const res = await (opts.fetchImpl ?? fetch)(req.url, { method: 'POST', headers: req.headers, body: JSON.stringify(req.body), signal: AbortSignal.timeout(opts.timeoutMs ?? 300_000), timeout: false } as RequestInit);
  const text = await res.text();
  if (!res.ok) {
    let errUsage: Record<string, unknown> | null = null;
    try {
      const errJson: unknown = JSON.parse(text);
      if (isObject(errJson) && isObject(errJson.usage)) errUsage = errJson.usage;
    } catch {
      errUsage = null;
    }
    throw compatError(classifyCompatError(req.provider, res.status, text, res.headers), errUsage);
  }
  let json: unknown;
  try { json = JSON.parse(text); }
  catch { throw new CompatHttpError({ provider: req.provider, status: res.status, kind: 'server', retryable: false, retryAfterMs: null, body: `response body is not JSON: ${text.slice(0, 200)}` }); }
  const parsed = parseCompatResponse(json);
  const choices = (json as { choices?: Array<{ message?: unknown }> } | null)?.choices;
  if (!Array.isArray(choices) || !choices[0]?.message) throw new CompatHttpError({ provider: req.provider, status: res.status, kind: 'server', retryable: false, retryAfterMs: null, body: `response has no choices[0].message: ${text.slice(0, 200)}` }, parsed.usage);
  return parsed;
}
