/**
 * Auto-Ontology route profile for the harness metering proxy (plan finding F8: the existing proxy, extended, never a
 * second one). NVIDIA's own harness (auto-ontology-eval, Auto-Ontology and NeMo Gym at the pins in ao-arm.sh) speaks
 * OpenAI-compatible HTTP to whatever its `<ROLE>_ENDPOINT` variables name. ao-env.ts points every one of them at
 * `<proxy>/ao/v1`, and this module turns each request that arrives there into a request to a real provider route the
 * proxy already meters (`/anthropic`, `/openai`, `/particle`, `/voyage`). The proxy then runs its usual token
 * check, body storage, pricing, reservation, settlement, request log and refusal text on the translated request, so
 * the AO child processes hold only `mpwp-` proxy tokens and every paid byte goes through the ledger.
 *
 * Routes (relative to AO_ROUTE_PREFIX):
 *
 *   POST /chat/completions  The request's model must be an alias in AO_ALIASES; anything else is refused with
 *                           AO_UNKNOWN_ALIAS before a byte is sent. Particle aliases pass through as OpenAI chat
 *                           with the real model id; the OpenAI alias (gpt-6.2-sol) becomes an OpenAI Responses
 *                           request and its reply a chat completion (toOpenAiResponses). Anthropic aliases become native Messages requests
 *                           (plan F9: Anthropic's OpenAI-compatible endpoint ignores `response_format` and `strict`),
 *                           tools and tool calls translated both ways, a `json_schema` response format turned into a
 *                           forced tool, every request through fitAnthropicRequest and withThinkingRoom, and the reply
 *                           turned back into a chat completion whose usage is OpenAI-shaped (prompt_tokens counts cache
 *                           reads and writes, with no top-level Anthropic cache fields, which NeMo Gym would add twice;
 *                           auto-ontology-eval ontology_sql_eval/gym/model_routing.py `_input_tokens`).
 *   POST /embeddings        Auto-Ontology's embedder (AO utils/embedding.py:95-199) sends NVIDIA's `input_type`
 *                           (passage or query), `truncate` and `modality`. Forwarded to Voyage as AO_EMBED_MODEL at
 *                           AO_EMBED_DIMENSIONS, passage as `document`; `truncate`, `modality` and `encoding_format:
 *                           float` are dropped (Voyage truncates and returns floats by default).
 *   POST /rerank            Auto-Ontology's `/rerank` branch (AO utils/rerank.py:48-94) sends {query, documents, top_n}
 *                           and reads results[].relevance_score. Forwarded to Voyage /v1/rerank as AO_RERANK_MODEL with
 *                           top_k; Voyage's data[] comes back as results[].
 *
 * Fields NVIDIA's stack can send that no provider here takes are stripped from chat requests (AO_STRIPPED_FIELDS):
 * NeMo Gym's chat schema accepts `chat_template_kwargs`, `thinking` and `output_config` as provider extensions and
 * drops `aws_region_name` (Gym nemo_gym/core/responses_api_types.py CHAT_REQUEST_PROVIDER_EXTENSION_FIELDS), Gym's
 * Dynamo capture adds `nvext`, and the caller's own `reasoning_effort` or `reasoning` gives way to the fixed
 * REASONING_SETTING from models.ts (plan F10), which this module injects. Auto-Ontology's chat clients send no
 * extra_body at the AO pin.
 *
 * Streaming: NeMo Gym's chat schema types `stream` as false only and Auto-Ontology's clients do not stream, so an
 * Anthropic or OpenAI alias asked to stream is refused with AO_STREAM_UNSUPPORTED rather than translated. Particle
 * aliases pass a stream through unchanged, metered by the proxy's existing server-sent-events path.
 *
 * Thinking in tool loops: Claude 5 thinks by default, and REASONING_SETTING keeps it that way. Anthropic's rule
 * (platform.claude.com/docs/en/build-with-claude/thinking-tool-workflows, "Pass thinking blocks back complete and
 * unmodified", checked 2026-11-29) is that when a request returns a tool result, the thinking blocks of the assistant
 * message that made the call must come back with it, signatures and redacted_thinking included, exactly as received.
 * Chat Completions has no field for them, so Auto-Ontology's clients drop them. createThinkingCache keeps, per proxy
 * instance, the thinking blocks that preceded each tool_use in every translated response, keyed by the tool_use id,
 * and the Anthropic translation puts them back in front of the matching tool_use blocks when a later request replays
 * those tool_call ids. A replayed id the cache does not hold (evicted, or never seen) is sent without thinking and
 * noted as AO_THINKING_MISSING in the request log, so Anthropic's own answer is what surfaces.
 *
 * Concurrency: createProviderGate queues requests per real provider (AO_DEFAULT_CONCURRENCY each unless configured)
 * before pricing, so a queued request holds no reservation. The proxy never retries; an upstream 429 or 529 and its
 * Retry-After reach the client unchanged, and Particle's may-have-billed rule in the proxy header keeps holding.
 *
 * Every refusal here is an AoProfileError with a code, an HTTP status and a fix line, thrown before anything is sent.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { acceptsForcedToolChoice, fitAnthropicRequest, withThinkingRoom } from '../anthropic-request.ts';
import { COMPAT_PROVIDERS } from '../providers/openai-compatible.ts';
import { AO_AS_SHIPPED_HELPER_MODEL, AO_EMBED_DIMENSIONS, AO_EMBED_MODEL, AO_RERANK_MODEL, REASONING_SETTING, type ModelUnderTest } from './models.ts';

export const AO_ROUTE_PREFIX = '/ao/v1';

export type AoProvider = 'anthropic' | 'openai' | 'particle' | 'voyage';
export const AO_PROVIDERS: readonly AoProvider[] = ['anthropic', 'openai', 'particle', 'voyage'];

export interface AoAlias {
  provider: AoProvider;
  /** The model id the provider takes. */
  model: string;
  kind: 'chat' | 'embedding' | 'rerank';
  /** The models.ts row whose REASONING_SETTING is injected; null for the as-shipped helper, embedder and reranker. */
  reasoning: ModelUnderTest | null;
}

/**
 * Auto-Ontology's model ids, as ao-env.ts writes them into `<ROLE>_MODEL`. Chat aliases keep the `azure/` or `openai/`
 * prefix Auto-Ontology needs to pick ChatOpenAI (AO llm_invoke.py:214-254), and Anthropic aliases keep "claude" in the
 * name, which switches its structured output to function calling (llm_invoke.py:418-477).
 */
export const AO_ALIASES: Readonly<Record<string, AoAlias>> = {
  'azure/anthropic/claude-opus-5-5': { provider: 'anthropic', model: 'claude-opus-5-5', kind: 'chat', reasoning: 'claude-opus-5-5' },
  /** The as-shipped sensitivity row's helper only (system-internal); never a model under test. */
  [`azure/anthropic/${AO_AS_SHIPPED_HELPER_MODEL}`]: { provider: 'anthropic', model: AO_AS_SHIPPED_HELPER_MODEL, kind: 'chat', reasoning: null },
  'openai/gpt-6.2-sol': { provider: 'openai', model: 'gpt-6.2-sol', kind: 'chat', reasoning: 'gpt-6.2-sol' },
  'openai/particle-1': { provider: 'particle', model: 'particle-1', kind: 'chat', reasoning: 'particle:particle-1' },
  [`voyage/${AO_EMBED_MODEL}`]: { provider: 'voyage', model: AO_EMBED_MODEL, kind: 'embedding', reasoning: null },
  [`voyage/${AO_RERANK_MODEL}`]: { provider: 'voyage', model: AO_RERANK_MODEL, kind: 'rerank', reasoning: null },
};

/** The alias ao-env.ts writes for a model under test, and for the as-shipped helper. */
export const AO_ALIAS_FOR: Readonly<Record<string, string>> = {
  'claude-opus-5-5': 'azure/anthropic/claude-opus-5-5',
  [AO_AS_SHIPPED_HELPER_MODEL]: `azure/anthropic/${AO_AS_SHIPPED_HELPER_MODEL}`,
  'gpt-6.2-sol': 'openai/gpt-6.2-sol',
  'particle:particle-1': 'openai/particle-1',
};
export const AO_EMBED_ALIAS = `voyage/${AO_EMBED_MODEL}`;
export const AO_RERANK_ALIAS = `voyage/${AO_RERANK_MODEL}`;

/** Chat request fields stripped before any provider sees them (see the module header for where each comes from). */
export const AO_STRIPPED_FIELDS = ['chat_template_kwargs', 'nvext', 'thinking', 'output_config', 'aws_region_name', 'reasoning_effort', 'reasoning'] as const;

/** Auto-Ontology's own output limit (get_llm_client's max_tokens default), used when a request names none. */
export const AO_DEFAULT_MAX_TOKENS = 8192;
export const AO_DEFAULT_CONCURRENCY = 8;

export type AoErrorCode = 'AO_UNKNOWN_ALIAS' | 'AO_NO_ROUTE' | 'AO_STREAM_UNSUPPORTED' | 'AO_BAD_REQUEST';

export class AoProfileError extends Error {
  constructor(readonly code: AoErrorCode, readonly status: number, readonly detail: string, readonly fix: string) {
    super(`${code}: ${detail}. Nothing was sent upstream. Fix: ${fix}`);
    this.name = 'AoProfileError';
  }
}

/** A translated request: the proxy route it goes to, the body it sends, and how its answer goes back to the client. */
export interface AoTranslation {
  alias: string;
  provider: AoProvider;
  /** Path under the provider's proxy prefix, for example `/v1/messages`. */
  path: string;
  body: Record<string, unknown>;
  stream: boolean;
  /** The client's body from the provider's 2xx JSON answer; absent when the answer passes through unchanged. */
  respond?: (native: unknown) => unknown;
  /** The client's body from the provider's error answer; absent when it passes through unchanged. */
  error?: (native: unknown) => unknown;
  /** Typed notes for the request log, for example AO_THINKING_MISSING. */
  notes: string[];
}

/** State one proxy instance keeps across translated requests. */
export interface AoContext { thinking?: ThinkingCache }

const KNOWN = () => Object.keys(AO_ALIASES).join(', ');
const FIX_ALIAS = 'write the AO environment with `bun eval/runner/ontology-sql/ao-env.ts write`, which sets every role\'s _MODEL to a known alias';
const obj = (v: unknown): Record<string, any> => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : {});
const bad = (detail: string, fix = 'send the request the way Auto-Ontology and NeMo Gym do at the pins in ao-arm.sh') => new AoProfileError('AO_BAD_REQUEST', 400, detail, fix);

function aliasFor(model: unknown, kind: AoAlias['kind']): [string, AoAlias] {
  const name = typeof model === 'string' ? model : '';
  const alias = Object.hasOwn(AO_ALIASES, name) ? AO_ALIASES[name] : undefined;
  if (!alias) throw new AoProfileError('AO_UNKNOWN_ALIAS', 400, `the AO route has no model alias ${JSON.stringify(name)}; known aliases: ${KNOWN()}`, FIX_ALIAS);
  if (alias.kind !== kind) throw new AoProfileError('AO_UNKNOWN_ALIAS', 400, `${name} is a ${alias.kind} alias, not a ${kind} one; known aliases: ${KNOWN()}`, FIX_ALIAS);
  return [name, alias];
}

/**
 * Translate a request that arrived at `AO_ROUTE_PREFIX + route`. Pure: it reads only its arguments and throws
 * AoProfileError for anything it will not send.
 */
export function translateAoRequest(route: string, body: unknown, context: AoContext = {}): AoTranslation {
  const b = obj(body);
  if (route === '/chat/completions') {
    const [name, alias] = aliasFor(b.model, 'chat');
    return alias.provider === 'anthropic' ? toAnthropic(name, alias, b, context)
      : alias.provider === 'openai' ? toOpenAiResponses(name, alias, b)
      : toOpenAiCompatible(name, alias, b);
  }
  if (route === '/embeddings') return toVoyageEmbeddings(aliasFor(b.model, 'embedding')[0], b);
  if (route === '/rerank') return toVoyageRerank(aliasFor(b.model, 'rerank')[0], b);
  throw new AoProfileError('AO_NO_ROUTE', 404, `the AO route serves ${AO_ROUTE_PREFIX}/chat/completions, /embeddings and /rerank, not ${AO_ROUTE_PREFIX}${route}`,
    'point RERANK_ENDPOINT at <proxy>/ao/v1/rerank (Auto-Ontology then uses its /rerank schema) and every other endpoint at <proxy>/ao/v1');
}

function stripped(b: Record<string, any>): Record<string, any> {
  const out = { ...b };
  for (const field of AO_STRIPPED_FIELDS) delete out[field];
  return out;
}

// ─── OpenAI and Particle ────────────────────────────────────────────────

function toOpenAiCompatible(name: string, alias: AoAlias, b: Record<string, any>): AoTranslation {
  const out = stripped(b);
  out.model = alias.model;
  const setting = alias.reasoning ? REASONING_SETTING[alias.reasoning] : null;
  if (setting && 'reasoning_effort' in setting) out.reasoning_effort = setting.reasoning_effort;
  if (typeof out.max_tokens === 'number' && out.max_completion_tokens === undefined) out.max_completion_tokens = out.max_tokens;
  delete out.max_tokens;
  if (alias.provider === 'particle' && typeof out.max_completion_tokens === 'number') {
    out.max_completion_tokens = Math.max(out.max_completion_tokens, COMPAT_PROVIDERS.particle.models[alias.model].output_floor);
  }
  return { alias: name, provider: alias.provider, path: '/v1/chat/completions', body: out, stream: out.stream === true, notes: [] };
}

function responsesInput(messages: unknown): { instructions: string[]; input: Block[] } {
  if (!Array.isArray(messages)) throw bad('the request has no messages list');
  const instructions: string[] = [];
  const input: Block[] = [];
  for (const raw of messages) {
    const m = obj(raw);
    if (m.role === 'system' || m.role === 'developer') { const text = partsText(m.content, `a ${m.role} message's`); if (text) instructions.push(text); continue; }
    if (m.role === 'user') { input.push({ role: 'user', content: partsText(m.content, 'a user message\'s') }); continue; }
    if (m.role === 'assistant') {
      const text = partsText(m.content, 'an assistant message\'s');
      if (text) input.push({ role: 'assistant', content: text });
      for (const call of Array.isArray(m.tool_calls) ? m.tool_calls.map(obj) : []) {
        if (call.type !== undefined && call.type !== 'function') throw bad(`an assistant message carries a ${JSON.stringify(call.type)} tool call`);
        const fn = obj(call.function);
        input.push({ type: 'function_call', call_id: String(call.id), name: String(fn.name), arguments: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}) });
      }
      continue;
    }
    if (m.role === 'tool') { input.push({ type: 'function_call_output', call_id: String(m.tool_call_id), output: partsText(m.content, 'a tool message\'s') }); continue; }
    throw bad(`a message has role ${JSON.stringify(m.role)}; the AO route translates system, developer, user, assistant and tool`);
  }
  return { instructions, input };
}

/**
 * gpt-6.2-sol goes to OpenAI's Responses API (dated amendment of 2026-11-30: Chat Completions refuses function tools
 * with a reasoning effort for this model). Messages, tools, tool choice and a json_schema or json_object response
 * format are translated to their Responses forms, the fixed effort is injected, and sampling and stop fields, which a
 * reasoning request does not take, are dropped with a note. The reply comes back as a chat completion.
 */
function toOpenAiResponses(name: string, alias: AoAlias, b: Record<string, any>): AoTranslation {
  if (b.stream === true) {
    throw new AoProfileError('AO_STREAM_UNSUPPORTED', 400, `${name} is served by translating to OpenAI's Responses API, and the AO route does not translate streams`, 'send the request with stream false, as NeMo Gym and Auto-Ontology do');
  }
  if (typeof b.n === 'number' && b.n !== 1) throw bad(`n is ${b.n}; the Responses API answers one output per request`);
  if (b.logprobs === true) throw bad('logprobs is true; the AO route does not translate log probabilities to the Responses API');
  const setting = alias.reasoning ? REASONING_SETTING[alias.reasoning] : null;
  if (!setting || !('reasoning_effort' in setting)) throw new Error(`no reasoning setting for ${name} in models.ts`);
  const notes: string[] = [];
  const dropped = ['temperature', 'top_p', 'stop', 'presence_penalty', 'frequency_penalty', 'seed'].filter(f => b[f] !== undefined && b[f] !== null);
  if (dropped.length) notes.push(`AO_SAMPLING_DROPPED: ${dropped.join(', ')} (a reasoning request on the Responses API takes none of them)`);
  const { instructions, input } = responsesInput(b.messages);
  const tools = (b.tools === undefined || b.tools === null ? [] : Array.isArray(b.tools) ? b.tools : (() => { throw bad('tools is not a list'); })()).map((raw: unknown) => {
    const t = obj(raw);
    if (t.type !== 'function') throw bad(`a tool has type ${JSON.stringify(t.type)}; the AO route translates function tools only`);
    const fn = obj(t.function);
    return { type: 'function', name: String(fn.name), ...(typeof fn.description === 'string' ? { description: fn.description } : {}), parameters: fn.parameters ?? { type: 'object', properties: {} }, ...(typeof fn.strict === 'boolean' ? { strict: fn.strict } : {}) };
  });
  const choice = b.tool_choice;
  const toolChoice = choice === 'auto' || choice === 'none' || choice === 'required' ? choice
    : obj(choice).type === 'function' ? { type: 'function', name: String(obj(obj(choice).function).name) } : undefined;
  const format = obj(b.response_format);
  const spec = obj(format.json_schema);
  const text = format.type === 'json_schema'
    ? { format: { type: 'json_schema', name: typeof spec.name === 'string' && spec.name ? spec.name : 'structured_response', schema: spec.schema ?? { type: 'object', properties: {} }, ...(typeof spec.strict === 'boolean' ? { strict: spec.strict } : {}), ...(typeof spec.description === 'string' ? { description: spec.description } : {}) } }
    : format.type === 'json_object' ? { format: { type: 'json_object' } } : undefined;
  const limit = [b.max_completion_tokens, b.max_tokens].find(v => typeof v === 'number') as number | undefined;
  const body: Record<string, unknown> = {
    model: alias.model,
    ...(instructions.length ? { instructions: instructions.join('\n\n') } : {}),
    input,
    ...(tools.length ? { tools } : {}),
    ...(toolChoice !== undefined ? { tool_choice: toolChoice } : {}),
    ...(typeof b.parallel_tool_calls === 'boolean' ? { parallel_tool_calls: b.parallel_tool_calls } : {}),
    ...(text ? { text } : {}),
    reasoning: { effort: setting.reasoning_effort },
    ...(limit !== undefined ? { max_output_tokens: limit } : {}),
    store: false,
  };
  return { alias: name, provider: 'openai', path: '/v1/responses', body, stream: false, notes, respond: responsesToChatCompletion };
}

/** A Responses API answer as a chat completion, with OpenAI chat usage. */
export function responsesToChatCompletion(native: unknown): Record<string, unknown> {
  const r = obj(native);
  const items = Array.isArray(r.output) ? r.output.map(obj) : [];
  const parts = items.filter(i => i.type === 'message').flatMap(i => (Array.isArray(i.content) ? i.content.map(obj) : []));
  const text = parts.filter(p => p.type === 'output_text').map(p => String(p.text)).join('');
  const refusal = parts.filter(p => p.type === 'refusal').map(p => String(p.refusal)).join('');
  const calls = items.filter(i => i.type === 'function_call').map(i => ({ id: String(i.call_id), type: 'function', function: { name: String(i.name), arguments: typeof i.arguments === 'string' ? i.arguments : JSON.stringify(i.arguments ?? {}) } }));
  const incomplete = r.status === 'incomplete' ? obj(r.incomplete_details).reason : null;
  const finish = incomplete === 'content_filter' || refusal ? 'content_filter' : calls.length ? 'tool_calls' : incomplete === 'max_output_tokens' ? 'length' : 'stop';
  const u = obj(r.usage);
  const n = (v: unknown) => (typeof v === 'number' ? v : 0);
  return {
    id: typeof r.id === 'string' ? r.id : 'ao-openai-responses', object: 'chat.completion', created: typeof r.created_at === 'number' ? r.created_at : Math.floor(Date.now() / 1000),
    model: typeof r.model === 'string' ? r.model : '',
    choices: [{ index: 0, finish_reason: finish, message: { role: 'assistant', content: text || null, ...(refusal ? { refusal } : {}), ...(calls.length ? { tool_calls: calls } : {}) } }],
    usage: {
      prompt_tokens: n(u.input_tokens), completion_tokens: n(u.output_tokens), total_tokens: n(u.input_tokens) + n(u.output_tokens),
      prompt_tokens_details: { cached_tokens: n(obj(u.input_tokens_details).cached_tokens) },
      completion_tokens_details: { reasoning_tokens: n(obj(u.output_tokens_details).reasoning_tokens) },
    },
  };
}

// ─── Anthropic ─────────────────────────────────────────────────────────

type Block = Record<string, any>;

function partsText(content: unknown, where: string): string {
  if (content === null || content === undefined) return '';
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) throw bad(`${where} content is neither a string nor a list of parts`);
  return content.map(part => {
    const p = obj(part);
    if (p.type !== 'text' || typeof p.text !== 'string') throw bad(`${where} carries a ${JSON.stringify(p.type)} part; the AO route translates text parts only`);
    return p.text;
  }).join('');
}

function toolInput(args: unknown, name: string): unknown {
  if (args === undefined || args === null || args === '') return {};
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { throw bad(`the arguments of the earlier ${name} tool call are not JSON`); }
}

function anthropicMessages(messages: unknown, thinking: ThinkingCache | undefined, notes: string[]): { system: string[]; turns: Array<{ role: 'user' | 'assistant'; content: Block[] }> } {
  if (!Array.isArray(messages)) throw bad('the request has no messages list');
  const system: string[] = [];
  const turns: Array<{ role: 'user' | 'assistant'; content: Block[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: Block[]) => {
    if (!blocks.length) return;
    const last = turns.at(-1);
    if (last?.role === role) last.content.push(...blocks);
    else turns.push({ role, content: blocks });
  };
  for (const raw of messages) {
    const m = obj(raw);
    if (m.role === 'system' || m.role === 'developer') { const text = partsText(m.content, `a ${m.role} message's`); if (text) system.push(text); continue; }
    if (m.role === 'user') { const text = partsText(m.content, 'a user message\'s'); push('user', text ? [{ type: 'text', text }] : []); continue; }
    if (m.role === 'assistant') {
      const text = partsText(m.content, 'an assistant message\'s');
      const calls = Array.isArray(m.tool_calls) ? m.tool_calls.map(obj) : [];
      const uses = calls.map(call => {
        if (call.type !== undefined && call.type !== 'function') throw bad(`an assistant message carries a ${JSON.stringify(call.type)} tool call`);
        const fn = obj(call.function);
        return { type: 'tool_use', id: String(call.id), name: String(fn.name), input: toolInput(fn.arguments, String(fn.name)) };
      });
      const before = uses.map(use => {
        const kept = thinking?.get(use.id);
        if (thinking && !kept) notes.push(`AO_THINKING_MISSING: tool call ${use.id} has no cached thinking blocks; sent without them`);
        return kept ?? [];
      });
      push('assistant', [
        ...(before[0] ?? []),
        ...(text ? [{ type: 'text', text }] : []),
        ...uses.flatMap((use, i) => [...(i > 0 ? before[i] : []), use]),
      ]);
      continue;
    }
    if (m.role === 'tool') { push('user', [{ type: 'tool_result', tool_use_id: String(m.tool_call_id), content: partsText(m.content, 'a tool message\'s') }]); continue; }
    throw bad(`a message has role ${JSON.stringify(m.role)}; the AO route translates system, developer, user, assistant and tool`);
  }
  return { system, turns };
}

function anthropicTools(tools: unknown): Block[] {
  if (tools === undefined || tools === null) return [];
  if (!Array.isArray(tools)) throw bad('tools is not a list');
  return tools.map(raw => {
    const t = obj(raw);
    if (t.type !== 'function') throw bad(`a tool has type ${JSON.stringify(t.type)}; the AO route translates function tools only`);
    const fn = obj(t.function);
    return { name: String(fn.name), ...(typeof fn.description === 'string' ? { description: fn.description } : {}), input_schema: fn.parameters ?? { type: 'object', properties: {} } };
  });
}

/** The JSON-schema response format as a tool the model is told to call; its input becomes the answer's content. */
function schemaTool(format: unknown, taken: Set<string>): Block | null {
  const f = obj(format);
  if (f.type !== 'json_schema') return null;
  const spec = obj(f.json_schema);
  let name = typeof spec.name === 'string' && spec.name ? spec.name : 'structured_response';
  while (taken.has(name)) name = `${name}_response`;
  return { name, description: typeof spec.description === 'string' ? spec.description : 'Give the final answer as this tool\'s input.', input_schema: spec.schema ?? { type: 'object', properties: {} } };
}

function toAnthropic(name: string, alias: AoAlias, b: Record<string, any>, context: AoContext): AoTranslation {
  if (b.stream === true) {
    throw new AoProfileError('AO_STREAM_UNSUPPORTED', 400, `${name} is served by translating to Anthropic Messages, and the AO route does not translate streams`, 'send the request with stream false, as NeMo Gym and Auto-Ontology do');
  }
  if (typeof b.n === 'number' && b.n !== 1) throw bad(`n is ${b.n}; Anthropic answers one choice per request`);
  if (b.logprobs === true) throw bad('logprobs is true; Anthropic returns no log probabilities');
  const notes: string[] = [];
  const { system, turns } = anthropicMessages(b.messages, context.thinking, notes);
  const tools = anthropicTools(b.tools);
  const format = obj(b.response_format);
  const schema = schemaTool(format, new Set(tools.map(t => t.name)));
  if (format.type === 'json_object') system.push('Respond with a single JSON object and nothing else.');
  if (schema) tools.push(schema);

  const choice = b.tool_choice;
  const fn = obj(obj(choice).function);
  let toolChoice: Block | undefined = schema ? { type: 'tool', name: schema.name }
    : choice === 'auto' ? { type: 'auto' }
    : choice === 'none' ? { type: 'none' }
    : choice === 'required' ? { type: 'any' }
    : obj(choice).type === 'function' ? { type: 'tool', name: String(fn.name) }
    : undefined;
  const messages = [...turns] as Anthropic.MessageParam[];
  if (toolChoice?.type === 'any' && !acceptsForcedToolChoice(alias.model)) {
    toolChoice = { type: 'auto' };
    messages.push({ role: 'user', content: 'Respond by calling one of the tools.' });
  }
  const limit = [b.max_completion_tokens, b.max_tokens].find(v => typeof v === 'number') as number | undefined;
  const stops = typeof b.stop === 'string' ? [b.stop] : Array.isArray(b.stop) ? b.stop.map(String) : [];
  const params = {
    model: alias.model,
    max_tokens: withThinkingRoom(alias.model, limit ?? AO_DEFAULT_MAX_TOKENS),
    ...(system.length ? { system: system.join('\n\n') } : {}),
    messages,
    ...(tools.length ? { tools } : {}),
    ...(toolChoice ? { tool_choice: toolChoice } : {}),
    ...(typeof b.temperature === 'number' ? { temperature: b.temperature } : {}),
    ...(typeof b.top_p === 'number' ? { top_p: b.top_p } : {}),
    ...(stops.length ? { stop_sequences: stops } : {}),
  } as Anthropic.MessageCreateParamsNonStreaming;
  const fitted = fitAnthropicRequest(params) as Anthropic.MessageCreateParamsNonStreaming & { tool_choice?: Block };
  if (b.parallel_tool_calls === false && tools.length && fitted.tool_choice?.type !== 'none') {
    fitted.tool_choice = { ...(fitted.tool_choice ?? { type: 'auto' }), disable_parallel_tool_use: true } as Anthropic.ToolChoice;
  }
  const answerTool = schema?.name ?? null;
  return {
    alias: name, provider: 'anthropic', path: '/v1/messages', body: fitted as unknown as Record<string, unknown>, stream: false, notes,
    respond: native => {
      context.thinking?.remember(native);
      return anthropicToChatCompletion(native, answerTool);
    },
    error: native => {
      const e = obj(obj(native).error);
      return { error: { message: typeof e.message === 'string' ? e.message : JSON.stringify(native), type: typeof e.type === 'string' ? e.type : 'upstream_error', param: null, code: null } };
    },
  };
}

const FINISH: Record<string, string> = { end_turn: 'stop', stop_sequence: 'stop', pause_turn: 'stop', max_tokens: 'length', tool_use: 'tool_calls', refusal: 'content_filter', model_context_window_exceeded: 'length' };

/** An Anthropic message as a chat completion. `answerTool` is the tool a json_schema response format became. */
export function anthropicToChatCompletion(native: unknown, answerTool: string | null): Record<string, unknown> {
  const msg = obj(native);
  const blocks = Array.isArray(msg.content) ? msg.content.map(obj) : [];
  const uses = blocks.filter(blk => blk.type === 'tool_use');
  const answer = answerTool ? uses.find(u => u.name === answerTool) : undefined;
  const calls = uses.filter(u => u !== answer).map(u => ({ id: String(u.id), type: 'function', function: { name: String(u.name), arguments: JSON.stringify(u.input ?? {}) } }));
  const text = blocks.filter(blk => blk.type === 'text').map(blk => String(blk.text ?? '')).join('');
  const content = answer ? JSON.stringify(answer.input ?? {}) : text || null;
  const finish = answer && !calls.length ? 'stop' : calls.length ? 'tool_calls' : FINISH[String(msg.stop_reason)] ?? 'stop';
  const u = obj(msg.usage);
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
  const cacheRead = n(u.cache_read_input_tokens);
  const prompt = n(u.input_tokens) + cacheRead + n(u.cache_creation_input_tokens);
  const completion = n(u.output_tokens);
  return {
    id: typeof msg.id === 'string' ? msg.id : 'ao-anthropic',
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: typeof msg.model === 'string' ? msg.model : null,
    choices: [{ index: 0, message: { role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}), refusal: null }, finish_reason: finish, logprobs: null }],
    usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion, prompt_tokens_details: { cached_tokens: cacheRead } },
  };
}

// ─── Voyage ────────────────────────────────────────────────────────────

const INPUT_TYPE: Record<string, string> = { passage: 'document', query: 'query' };

function toVoyageEmbeddings(name: string, b: Record<string, any>): AoTranslation {
  const input = typeof b.input === 'string' ? [b.input] : b.input;
  if (!Array.isArray(input) || !input.every(t => typeof t === 'string')) throw bad('embedding input is not a string or a list of strings');
  const inputType = Object.hasOwn(INPUT_TYPE, String(b.input_type)) ? INPUT_TYPE[String(b.input_type)] : undefined;
  if (!inputType) throw bad(`input_type is ${JSON.stringify(b.input_type)}; Auto-Ontology sends passage or query`);
  if (b.encoding_format !== undefined && b.encoding_format !== 'float') throw bad(`encoding_format is ${JSON.stringify(b.encoding_format)}; the AO route returns float vectors only`);
  const body = { model: AO_EMBED_MODEL, input, input_type: inputType, output_dimension: AO_EMBED_DIMENSIONS };
  return {
    alias: name, provider: 'voyage', path: '/v1/embeddings', body, stream: false, notes: [],
    respond: native => {
      const r = obj(native);
      const total = typeof obj(r.usage).total_tokens === 'number' ? obj(r.usage).total_tokens as number : 0;
      const data = (Array.isArray(r.data) ? r.data.map(obj) : []).map(d => ({ object: 'embedding', index: d.index, embedding: d.embedding }));
      return { object: 'list', data, model: r.model ?? AO_EMBED_MODEL, usage: { prompt_tokens: total, total_tokens: total } };
    },
  };
}

function toVoyageRerank(name: string, b: Record<string, any>): AoTranslation {
  if (typeof b.query !== 'string') throw bad('the rerank query is not a string');
  if (!Array.isArray(b.documents) || !b.documents.every((d: unknown) => typeof d === 'string')) throw bad('rerank documents are not a list of strings');
  const body = { model: AO_RERANK_MODEL, query: b.query, documents: b.documents, ...(typeof b.top_n === 'number' ? { top_k: b.top_n } : {}) };
  return {
    alias: name, provider: 'voyage', path: '/v1/rerank', body, stream: false, notes: [],
    respond: native => {
      const r = obj(native);
      const results = (Array.isArray(r.data) ? r.data.map(obj) : []).map(d => ({ index: d.index, relevance_score: d.relevance_score }));
      return { results, model: r.model ?? AO_RERANK_MODEL, usage: obj(r.usage) };
    },
  };
}

// ─── Thinking blocks across a tool loop ────────────────────────────────

export const AO_THINKING_CACHE_MAX_ENTRIES = 20_000;
export const AO_THINKING_CACHE_MAX_BYTES = 64 * 1024 * 1024;

export interface ThinkingCache {
  /** Keep, for each tool_use in an Anthropic message, the thinking and redacted_thinking blocks just before it (since the previous tool_use). */
  remember(native: unknown): void;
  /** The blocks kept for a tool_use id, unchanged; an empty list when the model did not think before it; undefined when the cache does not hold it. */
  get(toolUseId: string): Block[] | undefined;
  size(): { entries: number; bytes: number };
}

/** A bounded cache, oldest entry evicted first once either bound is passed. */
export function createThinkingCache(limits: { maxEntries?: number; maxBytes?: number } = {}): ThinkingCache {
  const maxEntries = limits.maxEntries ?? AO_THINKING_CACHE_MAX_ENTRIES;
  const maxBytes = limits.maxBytes ?? AO_THINKING_CACHE_MAX_BYTES;
  const entries = new Map<string, { blocks: Block[]; bytes: number }>();
  let bytes = 0;
  const drop = (id: string) => { bytes -= entries.get(id)?.bytes ?? 0; entries.delete(id); };
  return {
    remember(native) {
      const content = Array.isArray(obj(native).content) ? (obj(native).content as unknown[]).map(obj) : [];
      let pending: Block[] = [];
      for (const block of content) {
        if (block.type === 'thinking' || block.type === 'redacted_thinking') { pending.push(structuredClone(block)); continue; }
        if (block.type !== 'tool_use' || typeof block.id !== 'string') continue;
        drop(block.id);
        const size = Buffer.byteLength(JSON.stringify(pending)) + block.id.length;
        entries.set(block.id, { blocks: pending, bytes: size });
        bytes += size;
        pending = [];
      }
      for (const id of entries.keys()) {
        if (entries.size <= maxEntries && bytes <= maxBytes) break;
        drop(id);
      }
    },
    get(toolUseId) {
      const entry = entries.get(toolUseId);
      return entry ? structuredClone(entry.blocks) : undefined;
    },
    size: () => ({ entries: entries.size, bytes }),
  };
}

// ─── Concurrency ───────────────────────────────────────────────────────

export interface ProviderGate {
  /** Wait for a slot on `provider`; resolves to its release, or rejects when `signal` aborts first. */
  acquire(provider: AoProvider, signal?: AbortSignal): Promise<() => void>;
  /** Requests running and waiting per provider. */
  load(): Record<AoProvider, { running: number; waiting: number }>;
}

/** A FIFO queue per provider with `limits[provider] ?? AO_DEFAULT_CONCURRENCY` requests in flight. */
export function createProviderGate(limits: Partial<Record<AoProvider, number>> = {}): ProviderGate {
  const state = Object.fromEntries(AO_PROVIDERS.map(p => [p, { running: 0, queue: [] as Array<() => void> }])) as Record<AoProvider, { running: number; queue: Array<() => void> }>;
  for (const [p, n] of Object.entries(limits)) {
    if (!AO_PROVIDERS.includes(p as AoProvider) || !Number.isInteger(n) || (n as number) < 1) throw new Error(`AO concurrency ${p}=${n}: name one of ${AO_PROVIDERS.join(', ')} with a whole number of at least 1`);
  }
  const limit = (p: AoProvider) => limits[p] ?? AO_DEFAULT_CONCURRENCY;
  const releaser = (p: AoProvider) => {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = state[p].queue.shift();
      if (next) next();
      else state[p].running--;
    };
  };
  return {
    acquire(provider, signal) {
      const s = state[provider];
      if (signal?.aborted) return Promise.reject(new Error('the client gave up before the request was sent'));
      if (s.running < limit(provider)) { s.running++; return Promise.resolve(releaser(provider)); }
      return new Promise((resolve, reject) => {
        const start = () => { signal?.removeEventListener('abort', abort); resolve(releaser(provider)); };
        const abort = () => { const i = s.queue.indexOf(start); if (i >= 0) s.queue.splice(i, 1); reject(new Error('the client gave up while the request waited for a provider slot')); };
        s.queue.push(start);
        signal?.addEventListener('abort', abort, { once: true });
      });
    },
    load() {
      return Object.fromEntries(AO_PROVIDERS.map(p => [p, { running: state[p].running, waiting: state[p].queue.length }])) as Record<AoProvider, { running: number; waiting: number }>;
    },
  };
}

/** Parses `anthropic=4,openai=8` (the proxy CLI's --ao-concurrency). */
export function parseAoConcurrency(value: string | undefined): Partial<Record<AoProvider, number>> {
  if (!value) return {};
  return Object.fromEntries(value.split(',').map(s => s.trim()).filter(Boolean).map(pair => {
    const [p, n] = pair.split('=');
    return [p, Number(n)];
  }));
}
