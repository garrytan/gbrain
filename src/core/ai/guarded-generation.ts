import { invokeAI, sdkInvocationUsage, hasAIInvocationGuard, hasAIInvocationObservers, type AIInvocation } from './invocation-guard.ts';
import { resolveChatContextTokens, resolveRecipe } from './model-resolver.ts';

/** Tokens a provider adds around the request text: message framing and its own tool-use prompt. */
const REQUEST_FRAMING_TOKENS = 4_096;
/** Provider options that add no input and leave the output cap as declared, and whose rate the call states, by namespace. */
const NEUTRAL_OPTIONS: Record<string, readonly string[]> = {
  anthropic: ['cacheControl', 'effort', 'inferenceGeo', 'thinking'], openai: ['promptCacheKey', 'reasoningEffort'], google: ['thinkingConfig'],
};
/** Each native provider's base URL setting and its own endpoint. Any other base URL may be a proxy that adds input. */
const ENDPOINTS: Record<string, { env: string; host: string }> = {
  anthropic: { env: 'ANTHROPIC_BASE_URL', host: 'api.anthropic.com' },
  openai: { env: 'OPENAI_BASE_URL', host: 'api.openai.com' },
  google: { env: 'GOOGLE_GENERATIVE_AI_BASE_URL', host: 'generativelanguage.googleapis.com' },
};
/** Anthropic bills US-only inference at 1.1x every rate (platform.claude.com pricing page, checked 2026-12-22). */
const ANTHROPIC_US_ONLY_MULT = 1.1;
/** Models that read more than the request: hosted search and research models add what they find to the billed input. */
const RETRIEVING_MODEL = /search|research/i;

/** What one chat call sends, as the AI SDK, the gateway or the Anthropic SDK shapes it. */
export interface ChatRequest {
  system?: unknown; prompt?: unknown; messages?: unknown; tools?: unknown; output?: unknown; providerOptions?: unknown;
  /** Set when every earlier turn of the conversation ran under this output cap: it bounds the thinking each one replays. */
  turnOutputCap?: number;
}

/**
 * `ChatRequest.turnOutputCap` of a conversation resumed after `prior` turns. The cap may have been higher when one of them
 * ran, so what each reported bounds it too; undefined when a turn reported nothing.
 */
export function turnOutputCap(prior: readonly { role: string; tokens_out: number | null }[], maxOutputTokens: number): number | undefined {
  const outputs = prior.filter(turn => turn.role === 'assistant').map(turn => turn.tokens_out);
  return outputs.every(Boolean) ? Math.max(maxOutputTokens, ...outputs.map(Number)) : undefined;
}

const isRecord = (v: unknown): v is Record<string, any> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The most tokens a text can be: one per UTF-8 byte, also after the compatibility normalization some tokenizers apply. */
function textTokens(value: unknown): number {
  const text = JSON.stringify(value) ?? '';
  return Math.max(Buffer.byteLength(text), Buffer.byteLength(text.normalize('NFKC')));
}

function neutralOptions(options: unknown): boolean {
  return options === undefined || isRecord(options) && Object.entries(options).every(([namespace, set]) =>
    isRecord(set) && Object.keys(set).every(key => NEUTRAL_OPTIONS[namespace]?.includes(key))
    // The SDK sends an enabled thinking budget (1,024 when unset) on top of the output cap.
    && set.thinking?.type !== 'enabled' && set.thinking?.budgetTokens === undefined);
}

/** Billed input of message content that the request does not show in full, or null when it has no known maximum. */
function hiddenContentTokens(content: unknown, turnOutputCap: number | undefined): number | null {
  if (typeof content === 'string' || content === undefined) return 0;
  if (!Array.isArray(content)) return null;
  let thinks = false;
  for (const part of content) {
    if (!isRecord(part) || !neutralOptions(part.providerOptions) || !neutralOptions(part.providerMetadata)) return null;
    if (part.type === 'thinking' || part.type === 'redacted_thinking') { thinks = true; continue; }
    if (!['text', 'tool-call', 'tool_use', 'tool-result', 'tool_result'].includes(part.type)) return null;
    if (part.type === 'tool-result' && part.output?.type === 'content') return null;
    if (part.type === 'tool_result' && hiddenContentTokens(part.content, undefined) !== 0) return null;
  }
  return thinks ? turnOutputCap ?? null : 0;
}

/**
 * The most input tokens a request can bill, or undefined when the request does not show all of it: images and files,
 * replayed hidden reasoning, hosted tools, output schemas, and any provider option not known to be neutral.
 */
function requestInputCeiling(request: ChatRequest): number | undefined {
  const { system, prompt, messages, tools, output, providerOptions, turnOutputCap } = request;
  if (output !== undefined || !neutralOptions(providerOptions)) return undefined;
  if (prompt !== undefined && typeof prompt !== 'string' || messages !== undefined && !Array.isArray(messages)) return undefined;
  let hidden = 0;
  for (const message of [...(isRecord(system) ? [system] : [{ content: system }]), ...(messages ?? []) as unknown[]]) {
    const tokens = isRecord(message) && neutralOptions(message.providerOptions) ? hiddenContentTokens(message.content, turnOutputCap) : null;
    if (tokens === null) return undefined;
    hidden += tokens;
  }
  const definitions: unknown[] = [];
  for (const [name, tool] of Object.entries(tools ?? {}) as [string, any][]) {
    const schema = tool?.inputSchema?.jsonSchema ?? tool?.inputSchema ?? tool?.input_schema;
    if (!isRecord(schema) || typeof schema.then === 'function' || tool.type !== undefined || !neutralOptions(tool.providerOptions)) return undefined;
    definitions.push({ name: tool.name ?? name, description: tool.description, schema });
  }
  // Providers rewrite tool definitions into their own notation, so each one counts twice.
  return textTokens([system, prompt, messages]) + 2 * textTokens(definitions) + hidden + REQUEST_FRAMING_TOKENS;
}

/**
 * The input ceiling is the model's context window, or what `request` sends when the call goes to the provider's own
 * endpoint (`env` holds the base URL settings in force) and the request shows everything the provider bills.
 */
export function chatInvocation(operation: string, model: string, maxOutputTokens: number, request?: ChatRequest, env?: Record<string, string | undefined>): AIInvocation {
  let maxInputTokens: number | undefined;
  try {
    maxInputTokens = resolveChatContextTokens(model);
    const endpoint = ENDPOINTS[resolveRecipe(model).recipe.id];
    if (request && env && endpoint && maxInputTokens !== undefined && !RETRIEVING_MODEL.test(model)) {
      const url = env[endpoint.env]?.trim();
      if (!url || new URL(url).host === endpoint.host) maxInputTokens = Math.min(maxInputTokens, requestInputCeiling(request) ?? maxInputTokens);
    }
  } catch { /* finite admission refuses an unknown maximum */ }
  return { operation, kind: 'chat', model, maxInputTokens, maxOutputTokens };
}

/**
 * Provider options without what bills above the price table or sends the call to another model: fast modes, dearer service
 * tiers, 12-hour cache writes and server-side fallbacks. A capped call is held and settled at its own model's standard rate.
 */
function atStandardRate(options: unknown): unknown {
  if (!isRecord(options)) return options;
  return Object.fromEntries(Object.entries(options).map(([namespace, set]) => {
    if (!isRecord(set)) return [namespace, set];
    const { fallbacks: _sentElsewhere, speed, serviceTier, promptCacheOptions, ...rest } = set;
    if (speed === 'standard') rest.speed = speed;
    if (['auto', 'default', 'standard', 'flex'].includes(serviceTier)) rest.serviceTier = serviceTier;
    if (isRecord(promptCacheOptions)) {
      const { ttl, ...cache } = promptCacheOptions;
      rest.promptCacheOptions = ttl === '30m' ? promptCacheOptions : cache;
    }
    return [namespace, rest];
  }));
}

/** The AI SDK options `requestInputCeiling` reads, or that add nothing to the input. */
const KNOWN_REQUEST_KEYS = new Set(['system', 'prompt', 'messages', 'tools', 'output', 'providerOptions',
  'model', 'maxOutputTokens', 'temperature', 'seed', 'abortSignal', 'headers', 'maxRetries']);

/**
 * Each SDK attempt has its own durable hold; local calls keep SDK retries. `env` reads the base URL settings in force.
 */
export function createGuardedGeneration(defaultMaxOutputTokens: () => number, operation = 'gateway.generate', env: () => Record<string, string | undefined> | undefined = () => undefined) {
  return async function guardedGeneration<T>(model: string, transport: (opts: any) => Promise<T>, opts: any, ttl?: AIInvocation['cacheWriteTtl']): Promise<T> {
    if (!hasAIInvocationGuard()) {
      if (!hasAIInvocationObservers()) return transport(opts);
      // Observed but unguarded: the transport sees the caller's options unchanged (SDK retries, token defaults).
      return invokeAI({ ...chatInvocation(operation, model, opts.maxOutputTokens ?? defaultMaxOutputTokens()) },
        () => transport(opts), sdkInvocationUsage);
    }
    const maxOutputTokens = opts.maxOutputTokens ?? defaultMaxOutputTokens();
    if (opts.providerOptions !== undefined) opts = { ...opts, providerOptions: atStandardRate(opts.providerOptions) };
    let sent = false;
    const request = Object.keys(opts).every(key => opts[key] === undefined || KNOWN_REQUEST_KEYS.has(key)) ? opts as ChatRequest : undefined;
    return invokeAI({ ...chatInvocation(operation, model, maxOutputTokens, request, env()),
      cacheWriteTtl: ttl ?? opts.providerOptions?.anthropic?.cacheControl?.ttl ?? '5m',
      ...(opts.providerOptions?.anthropic?.inferenceGeo === 'us' ? { rateMultiplier: ANTHROPIC_US_ONLY_MULT } : {}) },
      () => {
        opts.abortSignal?.throwIfAborted();
        sent = true;
        return transport({ ...opts, maxOutputTokens, maxRetries: 0 });
      }, sdkInvocationUsage, () => sent ? null : { inputTokens: 0, outputTokens: 0 });
  };
}
