import { splitProviderModelId } from '../model-id.ts';
import { isSpendHookStop } from '../spend-hook/setting.ts';
/**
 * AI service error hierarchy. Three classes mapping to caller decisions:
 *
 *   AIConfigError     — user fixes: bad key, missing model, dim mismatch.
 *                       Abort + show recovery recipe.
 *   AITransientError  — retryable: SDK retries exhausted, rate limit sustained.
 *                       Propagate so job queue can retry later.
 *   AIServiceError    — base class for both.
 *
 * The `fix` field carries a human-readable recovery recipe agents and humans
 * can act on. The `cause` field preserves the underlying SDK error.
 */

export class AIServiceError extends Error {
  /**
   * HTTP status of the underlying API failure, carried through top-level by
   * `normalizeAIError` when the wrapped error exposes one (e.g. the claude-cli
   * provider's ClaudeCliProcessError.apiErrorStatus), so callers can branch on
   * it without digging into `cause`.
   */
  apiErrorStatus?: number;
  /** HTTP status carried through from a wrapped error's own `status` field. */
  status?: number;

  constructor(message: string, public readonly cause?: unknown) {
    super(message);
    this.name = 'AIServiceError';
  }
}

export class AIConfigError extends AIServiceError {
  constructor(
    message: string,
    public readonly fix?: string,
    cause?: unknown,
  ) {
    super(message, cause);
    this.name = 'AIConfigError';
  }
  /** True when the owner switched off or removed the saved key this call needs, so no other provider may take its work. */
  savedKeyStopped?: boolean;
}

export class AITransientError extends AIServiceError {
  constructor(message: string, cause?: unknown) {
    super(message, cause);
    this.name = 'AITransientError';
  }
}

/**
 * Normalize any thrown error into our hierarchy. AI SDK errors are inspected
 * by status code + name; unknown errors default to AITransientError so the
 * caller does not permanently abort on a transient network blip.
 */
/**
 * Copy status fields from the wrapped error onto the normalized error's top
 * level (same property names), so typed information like the claude-cli
 * provider's `apiErrorStatus` stays reachable without unwrapping `cause`.
 */
function carryStatusFields(from: unknown, to: AIServiceError): AIServiceError {
  const src = from as { apiErrorStatus?: unknown; status?: unknown } | null | undefined;
  if (src && typeof src === 'object') {
    if (typeof src.apiErrorStatus === 'number') to.apiErrorStatus = src.apiErrorStatus;
    if (typeof src.status === 'number') to.status = src.status;
  }
  return to;
}

/**
 * Scrub upstream text in place along a wrapped error's cause chain and the
 * attempts a retry error holds (message, stack, the request URL, the SDK's
 * responseBody and parsed data), keeping status, headers and
 * shape, so `.cause` walkers still classify it and nothing serialized or
 * printed later carries what `redact` removes.
 */
function scrubErrorChain(err: unknown, redact: (text: string) => string, depth = 0): void {
  if (depth >= 4 || !err || typeof err !== 'object') return;
  const node = err as Record<string, unknown>;
  for (const key of ['message', 'stack', 'responseBody', 'url']) {
    if (typeof node[key] === 'string') try { node[key] = redact(node[key] as string); } catch { /* read-only field */ }
  }
  if (node.data && typeof node.data === 'object') try { node.data = JSON.parse(redact(JSON.stringify(node.data))); } catch { /* not plain data */ }
  for (const inner of [node.cause, node.lastError, ...(Array.isArray(node.errors) ? node.errors : [])]) scrubErrorChain(inner, redact, depth + 1);
}

/** #9466: the registry code of a success response whose body the AI SDK could not parse as one JSON document. */
export const UNPARSEABLE_RESPONSE_CODE = 'provider_response_unparseable';

/**
 * #9466: the provider answered with a success status and a body that is not one JSON document. The AI SDK raises its
 * JSON parse error, wrapped in an API call error that carries the 2xx status when it read a response. The same request
 * gets the same body (the common case: a route that streams Server-Sent Events when `stream` is omitted), so retrying
 * cannot help. A body that parsed but failed the response schema, and an error status whose body did not parse, are not
 * this case.
 */
function unparseableSuccessResponse(err: unknown): boolean {
  const e = err as { name?: unknown; statusCode?: unknown; cause?: unknown } | null;
  if (e?.name === 'AI_JSONParseError') return true;
  return e?.name === 'AI_APICallError' && typeof e.statusCode === 'number' && e.statusCode >= 200 && e.statusCode < 300
    && (e.cause as { name?: unknown } | null)?.name === 'AI_JSONParseError';
}

/** Model ids a provider renamed, mapped to the current id (B-N7: suggested on a 404). */
const KNOWN_MODEL_RENAMES: Readonly<Record<string, string>> = {
  'deepseek:deepseek-v4-flash': 'deepseek:deepseek-flash',
};

/**
 * Recovery text for a provider 404 (`model_not_found`): the model id and
 * provider from the call context (`chat(provider:model)`), the command that
 * lists the configured routes, a known rename when there is one and, #5304,
 * `routeHint`: the sentence naming the config key that selected the model
 * (`model-not-found-hint.ts`), appended when the caller knows it.
 */
export function modelNotFoundFix(context: string | undefined, routeHint = ''): string {
  const model = context?.match(/\(([^()\s:/]+[:/][^()\s]+)\)\s*$/)?.[1];
  const provider = splitProviderModelId(model).provider;
  const rename = model ? KNOWN_MODEL_RENAMES[model] : undefined;
  return `Check the model id: ${model ? `the ${provider} provider does not serve ${model}` : 'the provider does not serve this model'}, or this key has no access to it. ` +
    'Run `gbrain models` to see the configured model routes, then set a model the provider lists.' +
    (rename ? ` ${model} was renamed: use ${rename}.` : '') +
    (routeHint ? ` ${routeHint}` : '');
}

/**
 * `redact` scrubs upstream text before it becomes the message, and in the
 * wrapped error (#5137: the gateway passes its provider-key redactor, since
 * auth errors echo keys). `routeHint` (#5304) is appended to a 404's fix only.
 */
export function normalizeAIError(err: unknown, context?: string, redact?: (text: string) => string, routeHint = ''): AIServiceError {
  if (redact) scrubErrorChain(err, redact);
  if (err instanceof AIServiceError) return err;

  const anyErr = err as {
    name?: string;
    status?: number;
    statusCode?: number;
    apiErrorStatus?: unknown;
    message?: string;
  };
  // apiErrorStatus is the claude-cli provider's typed HTTP status
  // (ClaudeCliProcessError); without it a claude-cli 401/403 fell through to
  // AITransientError and got retried forever instead of surfacing as a
  // config-level failure like every other provider's 4xx.
  const status =
    anyErr?.status ??
    anyErr?.statusCode ??
    (typeof anyErr?.apiErrorStatus === 'number' ? anyErr.apiErrorStatus : undefined);
  const name = anyErr?.name ?? '';
  const raw = anyErr?.message ?? String(err);
  const msg = redact ? redact(raw) : raw;
  const ctxPrefix = context ? `[${context}] ` : '';

  // 4xx (except 429) = config-level, non-retryable. A 403 whose body says the
  // project has no access to the model is a model problem, not a key problem.
  if (typeof status === 'number' && status >= 400 && status < 500 && status !== 429) {
    // #9696: Ollama answers 400 while the runner behind a model restarts; a refused connection to it is an outage.
    const body = (err as { responseBody?: unknown }).responseBody;
    if (/\bconnect: connection refused\b|"error"\s*:\s*"connection refused"/.test(`${raw}\n${typeof body === 'string' ? body : ''}`)) {
      return carryStatusFields(err, new AITransientError(`${ctxPrefix}${msg}`, err));
    }
    return carryStatusFields(err, new AIConfigError(
      `${ctxPrefix}${msg}`,
      status === 404 || MODEL_NOT_FOUND_MESSAGE_RE.test(msg) ? modelNotFoundFix(context, routeHint)
        : status === 401 || status === 403 ? 'Check your API key is valid and has access to this model.'
        : 'Check your model id + provider options match the provider API.',
      err,
    ));
  }

  // #9466: fixed text only; the SDK's parse error quotes the response body, which must not reach a log or a job row.
  if (unparseableSuccessResponse(err)) {
    return Object.assign(carryStatusFields(err, new AIConfigError(
      `${ctxPrefix}The provider answered with a success status, but the response body could not be parsed as one JSON document.`,
      'Check that this provider route returns one JSON body for a non-streaming request; a route that streams when `stream` is omitted is the common cause. '
        + 'Send the field the route needs for that model with gbrain config set provider_chat_options.<provider>:<model> \'{"stream": false}\', or fix the route.',
      err,
    )), { code: UNPARSEABLE_RESPONSE_CODE, retryable: false });
  }

  // AI SDK named errors
  if (name === 'LoadAPIKeyError' || name === 'InvalidArgumentError') {
    return carryStatusFields(err, new AIConfigError(`${ctxPrefix}${msg}`, undefined, err));
  }

  // Everything else (5xx, timeouts, network) = transient
  return carryStatusFields(err, new AITransientError(`${ctxPrefix}${msg}`, err));
}

/**
 * HTTP 400 bodies that are a content-policy refusal of the prompt rather than
 * a malformed request: OpenAI's `invalid_prompt` usage-policy flag, OpenAI and
 * Azure OpenAI `content_policy_violation` / `content_filter` (Azure's
 * `ResponsibleAIPolicyViolation`), and DeepSeek's "Content Exists Risk".
 */
const CONTENT_POLICY_400_CODES = new Set(['invalid_prompt', 'content_policy_violation', 'content_filter', 'ResponsibleAIPolicyViolation']);

function contentPolicy400Reason(responseBody: string): string | undefined {
  let error: { code?: unknown; message?: unknown; innererror?: { code?: unknown } } | undefined;
  try { error = JSON.parse(responseBody)?.error; } catch { return undefined; }
  for (const code of [error?.innererror?.code, error?.code]) {
    if (typeof code === 'string' && CONTENT_POLICY_400_CODES.has(code)) return code;
  }
  return error?.message === 'Content Exists Risk' ? 'content_exists_risk' : undefined;
}

/**
 * #6816: Claude Code reports a usage-policy refusal as an error envelope with no API status, which the claude-cli
 * adapter surfaces as `claude-cli reported error: API Error: ...`. The wordings it has used all link the policy:
 * "<model> can't help with this. Start a new session to continue. ... https://www.anthropic.com/legal/aup",
 * "<model>'s safeguards flagged this message (https://www.anthropic.com/legal/aup)" and, before 2.1.219,
 * "Claude Code is unable to respond to this request, which appears to violate our Usage Policy (https://www.anthropic.com/legal/aup)".
 * Only that adapter error counts: the anchored prefix, no API status, the policy link and one of the refusal phrases.
 */
const CLAUDE_CLI_REFUSAL_RE = /^claude-cli reported error: API Error: (?=[\s\S]*https:\/\/www\.anthropic\.com\/legal\/aup)[\s\S]*(?:can['\u2019]t help with this|violate our Usage Policy|safeguards flagged this)/;

function claudeCliRefusal(value: { name?: unknown; message?: unknown; apiErrorStatus?: unknown }): boolean {
  return value.name === 'ClaudeCliProcessError' && value.apiErrorStatus === undefined
    && typeof value.message === 'string' && CLAUDE_CLI_REFUSAL_RE.test(value.message);
}

/** A provider refusal tied to the prompt, even when the SDK wraps its response. */
export function providerContentBlockReason(err: unknown): string | undefined {
  for (let depth = 0; depth < 8 && err != null; depth++) {
    try {
      if (typeof err !== 'object') break;
      const value = err as { responseBody?: unknown; statusCode?: unknown; status?: unknown; cause?: unknown; name?: unknown; message?: unknown; apiErrorStatus?: unknown };
      if (claudeCliRefusal(value)) return 'claude_cli_usage_policy';
      if (typeof value.responseBody === 'string' && (value.statusCode === 400 || value.status === 400)) {
        const reason = contentPolicy400Reason(value.responseBody);
        if (reason) return reason;
      }
      if (typeof value.responseBody === 'string' &&
          (value.statusCode == null || value.statusCode === 200) &&
          (value.status == null || value.status === 200)) {
        const body = JSON.parse(value.responseBody);
        const reason = body?.promptFeedback?.blockReason;
        if (typeof reason === 'string' && reason.trim()) return reason;
        const candidate = body?.candidates?.[0];
        if (['PROHIBITED_CONTENT', 'SAFETY', 'BLOCKLIST', 'SPII'].includes(candidate?.finishReason) &&
            (!Array.isArray(candidate?.content?.parts) || candidate.content.parts.length === 0)) {
          return candidate.finishReason;
        }
      }
      err = value.cause;
    } catch {
      // Malformed provider bodies and hostile error objects are not content blocks.
      break;
    }
  }
  return undefined;
}

const CONTEXT_OVERFLOW_RE = /context[_ ]length|maximum context|prompt is too long|too many (?:input )?tokens|input (?:is )?too long|exceeds the available context size/i;

/**
 * GBRA-130: a provider refusal of one request's own input, which fails the same
 * way until that input changes: a content-policy block (`content_rejected`), or
 * a 413 / a context-length 400 (`request_too_large`). A 400 without a
 * context-length phrase can be a malformed request every call shares, so it
 * stays unclassified.
 */
export function providerItemRefusal(err: unknown): 'content_rejected' | 'request_too_large' | null {
  if (providerContentBlockReason(err)) return 'content_rejected';
  const { status } = readProviderFailureSignals(err);
  if (status === 413) return 'request_too_large';
  if (status !== 400) return null;
  for (const layer of wrappedErrorLayers(err)) {
    if (typeof layer.message === 'string' && CONTEXT_OVERFLOW_RE.test(layer.message)) return 'request_too_large';
  }
  return null;
}

/** Whole-run LLM failure classes — see classifyGlobalLlmError. */
/** `spend_hook`: the user's own spending hook said stop (../spend-hook/hook.ts), which ends the phase's paid work without any item having failed. */
export type GlobalLlmErrorClass = 'auth' | 'billing' | 'rate_limit' | 'model_not_found' | 'spend_hook';

/**
 * Consecutive rate_limit-classified failures a cycle phase tolerates before
 * halting. auth/billing halt on the FIRST hit — a revoked key or an exhausted
 * spend limit is deterministic — but a bare 429 can be a transient burst that
 * clears between calls, so phases only abort after this many in a row (the
 * same intuition as the #2894 transport streak, applied at this layer's
 * consumers). A successful LLM call resets the streak.
 */
export const RATE_LIMIT_HALT_STREAK = 3;

/**
 * Request-shaped 4xx statuses that stay PER-ITEM even when wrapped in
 * AIConfigError by normalizeAIError: context length (400), request timeout
 * (408), payload too large (413), validation (422) can genuinely differ from
 * one page/take to the next, so they never justify a whole-run halt.
 */
const PER_ITEM_HTTP_STATUSES = new Set([400, 408, 413, 422]);

// Billing phrases are deliberately TIGHTER than sync-failure-ledger's
// EMBEDDING_QUOTA regex (which matches bare /billing/): a global-error hit
// halts an entire cycle phase, so a stray word inside a raw-output slice
// must not trip it. Only specific provider phrasings qualify.
export const BILLING_MESSAGE_RE =
  /insufficient_quota|quota exceeded|exceeded your (?:current )?quota|credit balance is too low|no credits remaining|spend limit|billing_not_active|billing hard limit|payment required/i;
// #8385: the provider's structured error type or code, read from a parsed
// response body, so a 429 whose message names no billing phrase still halts.
const BILLING_ERROR_CODES = new Set(['insufficient_quota', 'credit_balance_exhausted', 'billing_not_active']);

function billingErrorBody(responseBody: unknown): boolean {
  if (typeof responseBody !== 'string') return false;
  try {
    const error = JSON.parse(responseBody)?.error;
    return [error?.type, error?.code].some(v => typeof v === 'string' && BILLING_ERROR_CODES.has(v));
  } catch {
    return false;
  }
}
/**
 * The provider refused the request because the account cannot pay for it: HTTP 402, or a response body whose error
 * type or code is one of BILLING_ERROR_CODES (OpenAI answers an exhausted quota with HTTP 429 `insufficient_quota`).
 * Waiting does not refill an account, so a caller that retries a rate limit must not retry this. Read from the status
 * and the parsed body only, never from the message: providers also word a per-minute rate limit as an exceeded quota,
 * and that one clears by waiting.
 */
export function isProviderCreditRefusal(err: unknown): boolean {
  try {
    for (const layer of wrappedErrorLayers(err)) {
      if (numericStatusOf(layer) === 402 || billingErrorBody(layer.responseBody)) return true;
    }
  } catch {
    // A throwing getter on a wrapped error ends the walk: what cannot be read is not a credit refusal.
  }
  return false;
}
const AUTH_MESSAGE_RE =
  /authentication_error|permission_error|invalid (?:x-)?api[-_ ]?key|api key (?:is )?(?:invalid|expired|missing)|unauthorized|failed to authenticate|oauth session expired/i;
export const RATE_MESSAGE_RE = /rate[-_ ]?limit(?:ed|_error)?\b|too many requests/i;
// Provider phrasings for an unknown or inaccessible model: OpenAI
// `model_not_found` / "does not exist or you do not have access" (404),
// Anthropic `not_found_error`, and the project-level access denial OpenAI
// returns as a 403 ("Project … does not have access to model …", #5394).
// Tested before the status map, so the denial is not reported as a bad key.
const MODEL_NOT_FOUND_MESSAGE_RE =
  /\bmodel_not_found\b|\bnot_found_error\b|does not exist or you do not have access|(?:does not|doesn't|do not|don't) have access to (?:the |this )?model/i;
// Structured status forms only; a bare number in prose ("processed 429
// pages") never matches either shape. The quoted-JSON form
// (`"api_error_status":429`, the claude-cli result blob) cannot occur as free
// prose, so it may scan the FULL message including any raw-output slice. The
// prose-shaped forms (`HTTP 429`, `status 429`, `status code: 401`) CAN occur
// inside model/page-derived text, so they only ever scan the pre-raw slice.
const STRUCTURED_JSON_STATUS_RE =
  /"(?:api_error_status|status|statusCode)"\s*:\s*(401|402|403|429)\b/i;
const STRUCTURED_PROSE_STATUS_RE =
  /(?:\bHTTP[ /]|\bstatus(?:\s+code)?\s*[:= ]\s*)(401|402|403|429)\b/i;

export function numericStatusOf(e: unknown): number | undefined {
  const anyErr = e as Record<string, unknown> | null | undefined;
  for (const key of ['status', 'statusCode', 'apiErrorStatus', 'api_error_status']) {
    const v = anyErr?.[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

/**
 * The layers of a thrown provider error, outermost first. chat() throws the
 * gateway's normalized error with the provider's own error on `cause`; the AI
 * SDK's RetryError keeps the final attempt on `lastError` instead. Objects
 * only, and the walk stops after `limit` layers or at a layer already seen,
 * so a self-referencing chain cannot loop.
 */
export function* wrappedErrorLayers(err: unknown, limit = 5): Generator<Record<string, unknown>> {
  const seen = new Set<object>();
  let layer = err;
  while (layer !== null && typeof layer === 'object' && seen.size < limit && !seen.has(layer)) {
    seen.add(layer);
    const fields = layer as Record<string, unknown>;
    yield fields;
    layer = fields.cause ?? fields.lastError;
  }
}

/** What a thrown provider error reports about itself once its wrappers are opened (#5964). */
export interface ProviderFailureSignals {
  /** The first finite numeric HTTP status on any layer (see numericStatusOf), outermost first. */
  status: number | undefined;
  /** String `name` values on the layers, outermost first (e.g. `TimeoutError`). */
  names: string[];
  /** String `code` values on the layers, outermost first (e.g. `ECONNRESET`). */
  codes: string[];
}

export function readProviderFailureSignals(err: unknown): ProviderFailureSignals {
  const signals: ProviderFailureSignals = { status: undefined, names: [], codes: [] };
  try {
    for (const layer of wrappedErrorLayers(err)) {
      signals.status ??= numericStatusOf(layer);
      if (typeof layer.name === 'string') signals.names.push(layer.name);
      if (typeof layer.code === 'string') signals.codes.push(layer.code);
    }
  } catch {
    // A throwing getter on a wrapped error ends the walk; what was read stands.
  }
  return signals;
}

/**
 * Did the provider refuse the request BECAUSE of its `response_format:
 * json_schema` (an Ollama build predating structured outputs, a strict proxy
 * rejecting the schema shape) — as opposed to failing for any other reason?
 * `chat()` retries such a call once without the schema and remembers the
 * recipe; every other error (a 500, a context-length 400, a policy error)
 * propagates untouched. Request-shaped only: a 5xx / 429 is never a
 * capability rejection, even when its body echoes the request. Walks the
 * SDK's wrapping chain (`cause`, RetryError's `lastError`) so the status and
 * the phrase can sit on different layers.
 */
const STRUCTURED_OUTPUT_REJECTION_RE = /response_format|json_schema|structured[ _-]?outputs?/i;

export function isStructuredOutputRejection(err: unknown): boolean {
  let status: number | undefined;
  let named = false;
  for (const layer of wrappedErrorLayers(err)) {
    status ??= numericStatusOf(layer);
    named ||= [layer.message, layer.responseBody].some(t => typeof t === 'string' && STRUCTURED_OUTPUT_REJECTION_RE.test(t));
  }
  if (status !== undefined && (status < 400 || status >= 500 || status === 429)) return false;
  return named;
}

function statusToClass(status: number): GlobalLlmErrorClass | null {
  if (status === 401 || status === 403) return 'auth';
  if (status === 402) return 'billing';
  if (status === 404) return 'model_not_found';
  if (status === 429) return 'rate_limit';
  return null;
}

/**
 * Detect whole-run LLM failure conditions — auth, billing, rate limit, an
 * unknown or inaccessible model (a 404, `model_not_found`, B-N7: labelled
 * apart from auth so an operator does not debug a valid key) — that
 * make retrying the SAME call on the next item pointless: every remaining
 * page/take in a cycle phase would fail identically (#3044). Callers halt
 * their per-item loop on 'auth'/'billing'/'model_not_found' immediately and on 'rate_limit'
 * after RATE_LIMIT_HALT_STREAK consecutive hits, surfacing a phase-level
 * halt instead of accumulating one swallowed warning per item.
 *
 * Matching is conservative by design: numeric status properties on the error
 * (or its `cause` chain, falling back to RetryError's `lastError`, where the
 * AI SDK keeps the final attempt's status once its retries are spent:
 * #5473), STRUCTURED status forms in the message, or specific
 * provider phrases. Plain 400s (context length, malformed request) stay
 * per-item — they can genuinely differ page to page. Billing phrases outrank
 * a 429 status because a monthly spend limit surfaces as 429 but is a billing
 * condition, not a transient rate limit.
 */
export function classifyGlobalLlmError(err: unknown): GlobalLlmErrorClass | null {
  if (isSpendHookStop(err)) return 'spend_hook';
  const messages: string[] = [];
  let status: number | undefined;
  let cur: unknown = err;
  for (let depth = 0; depth < 3 && cur != null; depth++) {
    if (status === undefined) status = numericStatusOf(cur);
    if (typeof cur === 'string') messages.push(cur);
    else if (typeof (cur as { message?: unknown }).message === 'string') {
      messages.push((cur as { message: string }).message);
    }
    const next = cur as { cause?: unknown; lastError?: unknown };
    cur = next.cause ?? next.lastError;
  }
  const message = messages.join('\n');
  // Phrase regexes (and the prose-shaped status forms) only see text BEFORE
  // any raw-output slice: adapter errors append model output after a
  // `--- raw ---` marker (see claude-cli-language-model.ts), and free prose
  // in that slice ("the provider rate limit should increase", "Request
  // failed: HTTP 429") must not trip a whole-run halt. Only the quoted
  // `"api_error_status":NNN` JSON form stays safe on the FULL text — that key
  // cannot occur as free prose, and the claude-cli error blob it targets can
  // land on either side of the marker.
  const rawIdx = message.indexOf('--- raw ---');
  const phraseText = rawIdx === -1 ? message : message.slice(0, rawIdx);

  if ([...wrappedErrorLayers(err)].some(layer => billingErrorBody(layer.responseBody)) || BILLING_MESSAGE_RE.test(phraseText)) return 'billing';
  if (MODEL_NOT_FOUND_MESSAGE_RE.test(phraseText)) return 'model_not_found';
  if (status !== undefined) {
    const byStatus = statusToClass(status);
    if (byStatus) return byStatus;
  }
  // Config-level errors are whole-run by construction — a missing/invalid
  // key or an unknown model id fails identically on every call. The gateway
  // throws AIConfigError directly for missing keys ("OpenAI chat requires
  // OPENAI_API_KEY.") with NO status and NO phrase the regexes below could
  // safely match, so classify structurally. Exception: normalizeAIError
  // wraps ALL non-429 4xx as AIConfigError, and the request-shaped ones
  // (PER_ITEM_HTTP_STATUSES) are genuinely per-item — they fall through.
  if (err instanceof AIConfigError && !(status !== undefined && PER_ITEM_HTTP_STATUSES.has(status))) {
    return 'auth';
  }
  const structured =
    STRUCTURED_JSON_STATUS_RE.exec(message) ?? STRUCTURED_PROSE_STATUS_RE.exec(phraseText);
  if (structured) {
    const byMessageStatus = statusToClass(Number(structured[1]));
    if (byMessageStatus) return byMessageStatus;
  }
  if (AUTH_MESSAGE_RE.test(phraseText)) return 'auth';
  if (RATE_MESSAGE_RE.test(phraseText)) return 'rate_limit';
  return null;
}

/** Per-error verdict from GlobalLlmHaltTracker.observe: halt the phase now, or keep going. */
export type GlobalLlmHaltDecision =
  | 'halt-auth'
  | 'halt-billing'
  | 'halt-rate_limit'
  | 'halt-model_not_found'
  | 'halt-spend_hook'
  | 'continue';

/** Map a halt decision back to its GlobalLlmErrorClass ('continue' → null). */
export function haltedClassOf(decision: GlobalLlmHaltDecision): GlobalLlmErrorClass | null {
  return decision === 'continue' ? null : (decision.slice('halt-'.length) as GlobalLlmErrorClass);
}

export interface GlobalLlmHaltTracker {
  /**
   * Classify one per-item LLM failure and fold it into the halt policy.
   * `countRateLimit: false` skips the streak increment (grade_takes counts a
   * rate-limited take at most once across its ensemble judges) but still
   * reports a halt when the streak already crossed the threshold.
   */
  observe(err: unknown, opts?: { countRateLimit?: boolean }): GlobalLlmHaltDecision;
  /** classifyGlobalLlmError result of the most recent observe() (null = not global). */
  lastClass(): GlobalLlmErrorClass | null;
  /** A successful LLM call breaks the consecutive rate-limit streak. */
  reset(): void;
  /** Abort-message fragment for the most recent halt decision (byte-stable — callers pin it). */
  note(): string;
}

/**
 * The one halt policy every cycle phase's per-item LLM loop applies (#3044):
 * auth/billing/model_not_found halt on the FIRST hit (a revoked key, a missing model or exhausted spend limit
 * is deterministic — every remaining item would fail identically); a bare
 * rate_limit halts only after RATE_LIMIT_HALT_STREAK consecutive hits (a
 * burst 429 can clear between items); everything else stays per-item.
 * One tracker per phase run — the streak is phase-scoped state.
 */
export function createGlobalLlmHaltTracker(): GlobalLlmHaltTracker {
  let rateLimitStreak = 0;
  let lastCls: GlobalLlmErrorClass | null = null;
  let lastNote = '';
  return {
    observe(err, opts) {
      const cls = classifyGlobalLlmError(err);
      lastCls = cls;
      if (cls === 'spend_hook') {
        lastNote = 'the spending hook said stop';
        return 'halt-spend_hook';
      }
      if (cls === 'auth' || cls === 'billing' || cls === 'model_not_found') {
        lastNote = `${cls} error is a whole-run condition`;
        return `halt-${cls}`;
      }
      if (cls === 'rate_limit') {
        if (opts?.countRateLimit !== false) rateLimitStreak += 1;
        if (rateLimitStreak >= RATE_LIMIT_HALT_STREAK) {
          lastNote = `${RATE_LIMIT_HALT_STREAK} consecutive rate_limit errors are a whole-run condition`;
          return 'halt-rate_limit';
        }
      }
      return 'continue';
    },
    lastClass: () => lastCls,
    reset() {
      rateLimitStreak = 0;
    },
    note: () => lastNote,
  };
}

/**
 * Embedding providers whose own documentation says a rejected request is not
 * billed. Only for these does a permanent request-shaped rejection (HTTP 400,
 * 413 or 422; never 401/403/429) release its invocation reservation instead of
 * keeping the maximum debit. Verified per provider:
 *   - google: "If your request fails with a 400 or 500 error, you won't be
 *     charged for the tokens used." (ai.google.dev/gemini-api/docs/billing,
 *     "Am I charged for failed requests?", checked 2026-10-01)
 * OpenAI, Voyage and the other embedding recipes publish no such statement, so
 * their rejections keep the debit (token-limit rejections are handled above).
 */
const UNBILLED_REJECTION_PROVIDERS: ReadonlySet<string> = new Set(['google']);

export function isUnbilledEmbeddingRejection(recipeId: string, err: unknown): boolean {
  if (!UNBILLED_REJECTION_PROVIDERS.has(recipeId)) return false;
  const e = err as { statusCode?: unknown; status?: unknown } | null;
  const status = typeof e?.statusCode === 'number' ? e.statusCode : typeof e?.status === 'number' ? e.status : undefined;
  return status === 400 || status === 413 || status === 422;
}
