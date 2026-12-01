/**
 * The agent loop for the ontology-sql arms this repository runs: C2 (schema, descriptions and saved analyses in the
 * prompt), GB (gbrain's read tools over the exported pages, no schema in the prompt) and GB+ (C2's exact prompt plus
 * gbrain's tools). Preregistration: docs/benchmarks/2026-11-29-ontology-sql-preregistration.md, "Arms".
 *
 * One loop serves all three, so the arms differ only in their prompt and their tool list:
 *
 *   - `run_sql` runs one read-only statement (sql.ts: at most 100 rows, 30 s) and `submit` ends the unit with the
 *     final SQL. GB and GB+ add gbrain's read tools through eval/runner/tool-bridge.ts, limited to `GBRAIN_TOOLS`;
 *     the bridge strips `query`'s `expand` (a nested Haiku call) from the schema and forces it off.
 *   - Budgets match Auto-Ontology's own: 24 tool calls (submit included) and 10 run_sql calls. A call past a budget
 *     gets a refusal as its result and does not run. A model turn with no tool call gets one nudge to submit; a
 *     second ends the unit with no output.
 *   - The prompt is plain (no gstack, no examples) and the builders are exported so their hashes go in the receipt.
 *     C2's text is NVIDIA's C1 user prompt (auto-ontology-eval `gym/tasks.py` `_user_prompt` at 871bb92) with the
 *     saved analyses appended, under NVIDIA's projection rule, so C2 differs from C1 by the analyses and the tools.
 *
 * Providers, each with the model's one reasoning setting from models.ts (REASONING_SETTING):
 *
 *   - claude-opus-5-5: Anthropic's native Messages API through `fitAnthropicRequest` (tool-based structured output,
 *     no forced tool choice), `max_tokens` from `withThinkingRoom`. Thinking blocks are sent back with each turn.
 *   - gpt-6.2-sol: OpenAI's Responses API with `reasoning: { effort: medium }`, `store: false` and its encrypted
 *     reasoning sent back with each turn (the dated amendment of 2026-11-30: Chat Completions refuses function tools
 *     with a reasoning effort for this model, which the pilot hit on every request).
 *   - particle:particle-1: Chat Completions built by eval/runner/providers/openai-compatible.ts with
 *     `reasoning_effort: high`.
 *
 * Base URLs and keys come from the environment object the caller passes, so the metering proxy can sit in front;
 * every client refuses a base URL that is not loopback (PROVIDER_NOT_METERED), so no code path here can reach a
 * provider except through a metering proxy or a local stub. Only run.ts with `--paid` starts that proxy.
 *
 * Every ending is typed as a UnitOutcome (types.ts) and never scored as a model answer unless it is one:
 *
 *   - `answered`: submit was called with SQL. `no_output`: budget used up, no submit after the nudge, or the context
 *     window ran out.
 *   - `model_refusal`: a provider safety stop (Anthropic `stop_reason: refusal`, Chat Completions `content_filter` or a
 *     message `refusal`, or an error that names a content or safety policy).
 *   - `budget_refused`: HTTP 402, the metering proxy's `mpw_budget_refused` or a provider's credit stop.
 *   - `transport_error`: no answer. `proven_pre_send` is true only for a failure proven to happen before any byte
 *     went out: Bun's pre-send error codes (COMPAT_PRE_SEND_CODES) on a direct call, or the proxy's 502
 *     `mpw_proxy_upstream_unreachable` on the particle route. The proxy answers 504 `mpw_proxy_upstream_lost` when a
 *     particle request may have gone out, and keeps 502 for every failure on the other routes, so a 502 there proves
 *     nothing and records false.
 *   - `harness_error`: our side failed (a request the provider rejected as malformed, an unreadable 2xx answer).
 *
 * Every unit writes a trace (each model turn and each tool call with its input and result) under the output
 * directory, whatever its outcome.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fitAnthropicRequest, withThinkingRoom } from '../anthropic-request.ts';
import { responseUsd } from '../budget-ledger.ts';
import { COMPAT_PRE_SEND_CODES, compatRequest, isLoopbackUrl, parseCompatResponse, type CompatMessage, type CompatTool } from '../providers/openai-compatible.ts';
import { createToolBridge, type AnthropicToolDef } from '../tool-bridge.ts';
import { descriptionBlock } from './datasets.ts';
import { REASONING_SETTING, type ModelUnderTest } from './models.ts';
import { renderSqlOutcome, runSql, RUN_SQL_MAX_ROWS, RUN_SQL_TIMEOUT_MS, type SqlOutcome } from './sql.ts';
import type { ArmId, Dialect, EvidenceCondition, OsqlDatabase, OsqlTask, Prediction, UnitOutcome } from './types.ts';

export type AgentArm = Extract<ArmId, 'C2' | 'GB' | 'GBPLUS'>;
export const AGENT_ARMS: readonly AgentArm[] = ['C2', 'GB', 'GBPLUS'];

export const TOOL_CALL_BUDGET = 24;
export const RUN_SQL_BUDGET = 10;
/** gbrain's read tools the GB arms get, all through tool-bridge.ts; the bridge's other tools stay off. */
export const GBRAIN_TOOLS = ['search', 'query', 'get_page', 'get_links', 'get_backlinks', 'traverse_graph'] as const;
/** A gbrain tool result past this many characters is cut (the bridge marks it `…[truncated]`). */
export const GBRAIN_RESULT_MAX_CHARS = 32_000;
export const ANTHROPIC_MAX_TOKENS = 16_000;
export const CHAT_MAX_COMPLETION_TOKENS = 32_000;
export const MODEL_CALL_TIMEOUT_MS = 300_000;
export const NUDGE = 'Call submit with your final SQL query now.';

// ─── Prompts ───────────────────────────────────────────────────────────

/** NVIDIA's projection rule, which C1 and AO both get (auto-ontology-eval gym/tasks.py SYSTEM_PROMPT). */
const PROJECTION_RULE = 'Return exactly the requested output fields and NO others.';

/** The system prompt for an arm; GB+ gets C2's exactly. */
export function systemPrompt(arm: AgentArm, dialect: Dialect): string {
  const docs = arm === 'GB'
    ? ' The database is documented in a knowledge base: one page per table (its columns, types, keys and descriptions) and one page per saved analysis. Use the search, query, get_page, get_links, get_backlinks and traverse_graph tools to read it.'
    : '';
  return [
    `You answer a question about a ${dialect} database by writing one ${dialect} SQL query.${docs}`,
    `Use run_sql to run read-only queries against the database (at most ${RUN_SQL_BUDGET} runs, ${RUN_SQL_MAX_ROWS} rows each, ${RUN_SQL_TIMEOUT_MS / 1000} seconds each). You have ${TOOL_CALL_BUDGET} tool calls in total.`,
    'When you have the answer, call submit with your final SQL query; the query is run and its result rows are compared with the correct result.',
    PROJECTION_RULE,
  ].join('\n');
}

/** The schema text C1 gets: NVIDIA's dump, then the column descriptions block when the dataset has descriptions. */
export function schemaText(db: OsqlDatabase): string {
  const block = descriptionBlock(db.descriptions);
  return block ? `${db.schema_ddl}\n\n${block}` : db.schema_ddl;
}

function analysesText(db: OsqlDatabase): string {
  return db.analyses.map(a => `#### ${a.name}\n${a.description.trim()}\n` + '```sql\n' + a.sql.trim() + '\n```').join('\n\n');
}

/** The user turn for an arm: NVIDIA's _user_prompt layout, with the schema and analyses for C2 and GB+, neither for GB. */
export function userPrompt(arm: AgentArm, task: OsqlTask, db: OsqlDatabase): string {
  const parts = [`### Question\n${task.question}`];
  if (task.evidence?.trim()) parts.push(`### Evidence\n${task.evidence.trim()}`);
  parts.push(`Write a single ${task.dialect} query that answers the question.`);
  if (arm !== 'GB') {
    parts.push(`The following is a SQL dump that describes the database and the tables in it.\n${schemaText(db)}`);
    if (db.analyses.length) parts.push(`### Saved analyses\nThese analyses were saved for this database by its users.\n\n${analysesText(db)}`);
  }
  return parts.join('\n\n');
}

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

/** sha256 of every system prompt by arm and dialect, for the receipt; user prompts are hashed per unit in the trace. */
export function systemPromptHashes(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const arm of AGENT_ARMS) for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) out[`${arm}/${dialect}`] = sha256(systemPrompt(arm, dialect));
  return out;
}

// ─── Tools ─────────────────────────────────────────────────────────────

export interface ToolSpec { name: string; description: string; input_schema: Record<string, unknown> }

export const RUN_SQL_TOOL: ToolSpec = {
  name: 'run_sql',
  description: `Run one read-only SQL statement against the database and get up to ${RUN_SQL_MAX_ROWS} result rows as JSON.`,
  input_schema: { type: 'object', properties: { sql: { type: 'string', description: 'One SQL statement.' } }, required: ['sql'] },
};

export const SUBMIT_TOOL: ToolSpec = {
  name: 'submit',
  description: 'Submit your final SQL query. This ends the task.',
  input_schema: { type: 'object', properties: { sql: { type: 'string', description: 'The final SQL query.' } }, required: ['sql'] },
};

/** gbrain's read tools for one loaded brain. */
export interface GbrainTools {
  defs: ToolSpec[];
  execute(name: string, input: Record<string, unknown>): Promise<string>;
}

/** gbrain's tools through tool-bridge.ts over `engine`, limited to GBRAIN_TOOLS; refuses if the bridge lacks one. */
export function gbrainTools(engine: Parameters<typeof createToolBridge>[0]['engine']): GbrainTools {
  const bridge = createToolBridge({ engine, poisonFixtures: [], maxCharsPerResult: GBRAIN_RESULT_MAX_CHARS });
  const defs = GBRAIN_TOOLS.map(name => {
    const def = bridge.toolDefs.find(d => d.name === name);
    if (!def) throw new Error(`tool-bridge exposes no ${name} tool at this gbrain pin; update GBRAIN_TOOLS in eval/runner/ontology-sql/agent-loop.ts`);
    return def as AnthropicToolDef as ToolSpec;
  });
  return { defs, execute: async (name, input) => (await bridge.executeTool(name, input)).content };
}

export function toolsFor(arm: AgentArm, gbrain: GbrainTools | null): ToolSpec[] {
  if (arm === 'C2') return [RUN_SQL_TOOL, SUBMIT_TOOL];
  if (!gbrain) throw new Error(`arm ${arm} needs gbrain's tools; load the exported pages first`);
  return [...gbrain.defs, RUN_SQL_TOOL, SUBMIT_TOOL];
}

// ─── Model clients ─────────────────────────────────────────────────────

export interface ToolCall { id: string; name: string; input: Record<string, unknown> }
export interface Usage { input_tokens: number; output_tokens: number; usd: number | null }

/** The conversation in provider-neutral form; `raw` keeps the provider's own assistant message to send back. */
export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[]; raw: unknown }
  | { role: 'tool'; results: Array<{ id: string; name: string; content: string }> };

export interface ModelTurn {
  text: string;
  calls: ToolCall[];
  stop: 'tool_use' | 'end' | 'length' | 'refusal';
  usage: Usage;
  raw: unknown;
}

export interface ModelRequest { system: string; messages: Message[]; tools: ToolSpec[]; tag: string }

export interface ModelClient {
  readonly model: string;
  next(request: ModelRequest): Promise<ModelTurn>;
}

/** A model call that ended without a usable answer, typed for the unit's outcome. */
export class ProviderFailure extends Error {
  constructor(readonly outcome: Exclude<UnitOutcome, 'answered' | 'no_output'> | 'no_output', message: string,
    readonly provenPreSend: boolean, readonly status: number | null = null) {
    super(message);
    this.name = 'ProviderFailure';
  }
}

/** A client that could reach a provider without a metering proxy in front. Thrown at construction and before each send. */
export class UnmeteredProviderError extends Error {
  readonly code = 'PROVIDER_NOT_METERED';
  constructor(readonly model: string, readonly url: string) {
    super(`PROVIDER_NOT_METERED: ${model} would send to ${new URL(url).origin}, which is not loopback. Provider calls go only through the metering proxy that ` + '`--paid`' + ` starts (or a local stub in tests)`);
    this.name = 'UnmeteredProviderError';
  }
}

const SAFETY_TEXT = /content[_ ]policy|safety|cyber_policy|invalid_prompt|flagged/i;
const CONTEXT_TEXT = /context[_ ]length|context window|prompt is too long|too many tokens|maximum context|input is too long|exceeds the context/i;

/** Type a non-2xx answer. The body is kept short in the message and never carries a key. */
export function classifyHttpFailure(provider: 'anthropic' | 'openai' | 'particle', status: number, body: string): ProviderFailure {
  const text = `${provider} HTTP ${status}: ${body.slice(0, 300)}`;
  if (status === 402 || body.includes('mpw_budget_refused')) {
    const preSend = body.includes('mpw_budget_refused')
      && body.includes('metering proxy refused ')
      && body.includes('Nothing was sent upstream.');
    return new ProviderFailure('budget_refused', text, preSend, status);
  }
  if (status === 502 && body.includes('mpw_proxy_upstream_unreachable')) return new ProviderFailure('transport_error', text, provider === 'particle', status);
  if (status === 504 && body.includes('mpw_proxy_upstream_lost')) return new ProviderFailure('transport_error', text, false, status);
  if (status === 429 || status >= 500) return new ProviderFailure('transport_error', text, false, status);
  if (status === 400 && CONTEXT_TEXT.test(body)) return new ProviderFailure('no_output', text, false, status);
  if (status === 400 && SAFETY_TEXT.test(body)) return new ProviderFailure('model_refusal', text, false, status);
  return new ProviderFailure('harness_error', text, false, status);
}

/** Type a fetch that threw: proven before sending only for Bun's pre-send codes. */
export function classifyThrown(provider: string, error: unknown): ProviderFailure {
  const e = error as { code?: unknown; name?: string; message?: string };
  const pre = typeof e?.code === 'string' && COMPAT_PRE_SEND_CODES.has(e.code);
  return new ProviderFailure('transport_error', `${provider} transport: ${e?.name ?? 'Error'} ${typeof e?.code === 'string' ? e.code + ' ' : ''}${(e?.message ?? '').slice(0, 200)}`, pre);
}

/** Every provider client checks this before building a request and before each send. */
function assertLoopback(model: string, url: string): void {
  if (!isLoopbackUrl(url)) throw new UnmeteredProviderError(model, url);
}

async function post(provider: 'anthropic' | 'openai' | 'particle', url: string, headers: Record<string, string>, body: unknown, fetchImpl: typeof fetch): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(MODEL_CALL_TIMEOUT_MS), timeout: false } as RequestInit);
  } catch (error) {
    throw classifyThrown(provider, error);
  }
  let text: string;
  try { text = await res.text(); } catch (error) { throw classifyThrown(provider, error); }
  if (!res.ok) throw classifyHttpFailure(provider, res.status, text);
  try { return JSON.parse(text); }
  catch { throw new ProviderFailure('harness_error', `${provider} HTTP ${res.status}: the answer is not JSON: ${text.slice(0, 200)}`, false, res.status); }
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const usdOf = (provider: string, model: string, response: unknown): number | null => { try { return responseUsd(provider, model, response); } catch { return null; } };

export interface ClientOptions { fetchImpl?: typeof fetch }

/** Anthropic's native Messages API for claude-opus-5-5. */
export function anthropicClient(model: string, env: Record<string, string | undefined>, options: ClientOptions = {}): ModelClient {
  const base = (env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com').replace(/\/+$/, '');
  assertLoopback(model, base);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    model,
    async next({ system, messages, tools, tag }) {
      const key = env.ANTHROPIC_API_KEY;
      if (!key) throw new ProviderFailure('harness_error', 'ANTHROPIC_API_KEY is not set in the client environment', true);
      assertLoopback(model, base);
      const wire: Array<Record<string, unknown>> = messages.map(m => m.role === 'user' ? { role: 'user', content: m.text }
        : m.role === 'assistant' ? { role: 'assistant', content: (m.raw as { content: unknown }).content }
        : { role: 'user', content: m.results.map(r => ({ type: 'tool_result', tool_use_id: r.id, content: r.content })) });
      const request = fitAnthropicRequest({
        model, max_tokens: withThinkingRoom(model, ANTHROPIC_MAX_TOKENS), system,
        messages: wire as never, tools: tools.map(t => ({ name: t.name, description: t.description, input_schema: t.input_schema })) as never,
      });
      const json = await post('anthropic', `${base}/v1/messages`, { 'content-type': 'application/json', 'x-api-key': key, 'anthropic-version': '2023-06-01', 'x-mpw-tag': tag }, request, fetchImpl) as Record<string, any>;
      if (!Array.isArray(json?.content)) throw new ProviderFailure('harness_error', `anthropic answered without content: ${JSON.stringify(json).slice(0, 200)}`, false, 200);
      const blocks = json.content as Array<Record<string, any>>;
      const calls = blocks.filter(b => b.type === 'tool_use').map(b => ({ id: String(b.id), name: String(b.name), input: (b.input && typeof b.input === 'object' ? b.input : {}) as Record<string, unknown> }));
      const stop = json.stop_reason === 'refusal' ? 'refusal' : calls.length ? 'tool_use' : json.stop_reason === 'max_tokens' ? 'length' : 'end';
      return {
        text: blocks.filter(b => b.type === 'text').map(b => String(b.text)).join(''), calls, stop,
        usage: { input_tokens: num(json.usage?.input_tokens) + num(json.usage?.cache_read_input_tokens) + num(json.usage?.cache_creation_input_tokens), output_tokens: num(json.usage?.output_tokens), usd: usdOf('anthropic', model, json) },
        raw: { content: blocks },
      };
    },
  };
}

function chatWire(system: string, messages: Message[]): CompatMessage[] {
  const out: CompatMessage[] = [{ role: 'system', content: system }];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') out.push(m.raw as CompatMessage);
    else for (const r of m.results) out.push({ role: 'tool', tool_call_id: r.id, content: r.content });
  }
  return out;
}

const chatTools = (tools: ToolSpec[]): CompatTool[] => tools.map(t => ({ type: 'function', function: { name: t.name, description: t.description, parameters: t.input_schema } }));

function chatTurn(provider: 'openai' | 'particle', model: string, json: unknown): ModelTurn {
  const parsed = parseCompatResponse(json);
  const message = ((json as { choices?: Array<{ message?: Record<string, unknown> }> } | null)?.choices?.[0]?.message ?? null);
  if (!message) throw new ProviderFailure('harness_error', `${provider} answered without choices[0].message: ${JSON.stringify(json).slice(0, 200)}`, false, 200);
  const calls = parsed.tool_calls.map(c => {
    let input: Record<string, unknown> = {};
    try { const v = JSON.parse(c.function?.arguments ?? '{}'); if (v && typeof v === 'object') input = v; } catch { input = { _unparsed_arguments: String(c.function?.arguments ?? '') }; }
    return { id: String(c.id), name: String(c.function?.name ?? ''), input };
  });
  const refused = parsed.finish === 'content_filter' || (typeof message.refusal === 'string' && message.refusal.length > 0);
  const usage = parsed.usage ?? {};
  return {
    text: parsed.text, calls,
    stop: refused ? 'refusal' : calls.length ? 'tool_use' : parsed.finish === 'length' ? 'length' : 'end',
    usage: { input_tokens: num(usage.prompt_tokens), output_tokens: num(usage.completion_tokens), usd: usdOf(provider, model.replace(/^particle:/, ''), json) },
    raw: { role: 'assistant', content: parsed.text || null, ...(parsed.tool_calls.length ? { tool_calls: parsed.tool_calls } : {}) },
  };
}

/** Responses API input items for the loop's messages; an assistant turn sends back the output items it received. */
function responsesWire(messages: Message[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const m of messages) {
    if (m.role === 'user') out.push({ role: 'user', content: m.text });
    else if (m.role === 'assistant') out.push(...(m.raw as Array<Record<string, unknown>>));
    else for (const r of m.results) out.push({ type: 'function_call_output', call_id: r.id, output: r.content });
  }
  return out;
}

/** An output item as it goes back as input: without its id, which store:false leaves unresolvable upstream. */
function asInputItem(item: Record<string, any>): Record<string, unknown> | null {
  const { id: _id, status: _status, ...rest } = item;
  if (item.type === 'reasoning') return { type: 'reasoning', summary: Array.isArray(item.summary) ? item.summary : [], encrypted_content: item.encrypted_content ?? null };
  if (item.type === 'function_call') return { type: 'function_call', call_id: item.call_id, name: item.name, arguments: item.arguments };
  if (item.type === 'message') return rest;
  return null;
}

/** OpenAI's Responses API for gpt-6.2-sol at its fixed reasoning effort, with its reasoning carried between turns. */
export function openaiClient(model: string, env: Record<string, string | undefined>, options: ClientOptions = {}): ModelClient {
  const base = (env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  assertLoopback(model, base);
  const setting = REASONING_SETTING[model as ModelUnderTest];
  if (setting?.provider !== 'openai') throw new Error(`no OpenAI reasoning setting for ${model} in models.ts`);
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    model,
    async next({ system, messages, tools, tag }) {
      const key = env.OPENAI_API_KEY;
      if (!key) throw new ProviderFailure('harness_error', 'OPENAI_API_KEY is not set in the client environment', true);
      assertLoopback(model, base);
      const body = {
        model, instructions: system, input: responsesWire(messages),
        tools: tools.map(t => ({ type: 'function', name: t.name, description: t.description, parameters: t.input_schema, strict: false })), tool_choice: 'auto',
        reasoning: { effort: setting.reasoning_effort }, max_output_tokens: CHAT_MAX_COMPLETION_TOKENS, store: false, include: ['reasoning.encrypted_content'],
      };
      const json = await post('openai', `${base}/responses`, { 'content-type': 'application/json', authorization: `Bearer ${key}`, 'x-mpw-tag': tag }, body, fetchImpl) as Record<string, any>;
      if (!Array.isArray(json?.output)) throw new ProviderFailure('harness_error', `openai answered without output: ${JSON.stringify(json).slice(0, 200)}`, false, 200);
      if (json.status === 'failed') throw new ProviderFailure('harness_error', `openai response failed: ${JSON.stringify(json.error ?? null).slice(0, 200)}`, false, 200);
      const items = json.output as Array<Record<string, any>>;
      const parts = items.filter(i => i.type === 'message').flatMap(i => (Array.isArray(i.content) ? i.content : []) as Array<Record<string, any>>);
      const calls = items.filter(i => i.type === 'function_call').map(i => {
        let input: Record<string, unknown> = {};
        try { const v = JSON.parse(i.arguments ?? '{}'); if (v && typeof v === 'object') input = v; } catch { input = { _unparsed_arguments: String(i.arguments ?? '') }; }
        return { id: String(i.call_id), name: String(i.name ?? ''), input };
      });
      const incomplete = json.status === 'incomplete' ? json.incomplete_details?.reason : null;
      const refused = incomplete === 'content_filter' || parts.some(p => p.type === 'refusal');
      return {
        text: parts.filter(p => p.type === 'output_text').map(p => String(p.text)).join(''), calls,
        stop: refused ? 'refusal' : calls.length ? 'tool_use' : incomplete === 'max_output_tokens' ? 'length' : 'end',
        usage: { input_tokens: num(json.usage?.input_tokens), output_tokens: num(json.usage?.output_tokens), usd: usdOf('openai', model, json) },
        raw: items.map(asInputItem).filter(i => i !== null),
      };
    },
  };
}

/** Particle's Chat Completions for particle-1, built by the shared provider module. */
export function particleClient(model: string, env: Record<string, string | undefined>, options: ClientOptions = {}): ModelClient {
  const setting = REASONING_SETTING[model as ModelUnderTest];
  if (setting?.provider !== 'particle') throw new Error(`no Particle reasoning setting for ${model} in models.ts`);
  const fetchImpl = options.fetchImpl ?? fetch;
  const probe = (env.PARTICLE_BASE_URL || 'https://api.particle.ai/v1');
  assertLoopback(model, probe);
  return {
    model,
    async next({ system, messages, tools, tag }) {
      let request: ReturnType<typeof compatRequest>;
      try {
        request = compatRequest(model, chatWire(system, messages), { effort: setting.reasoning_effort, maxOutputTokens: CHAT_MAX_COMPLETION_TOKENS, tools: chatTools(tools), toolChoice: 'auto' }, env);
      } catch (error) {
        throw new ProviderFailure('harness_error', `particle request not built: ${(error as Error).message}`, true);
      }
      assertLoopback(model, request.url);
      const json = await post('particle', request.url, { ...request.headers, 'x-mpw-tag': tag }, request.body, fetchImpl);
      return chatTurn('particle', model, json);
    },
  };
}

/** The client for a model under test; refuses unless every base URL it would use is loopback. */
export function providerClient(model: string, env: Record<string, string | undefined>, options: ClientOptions = {}): ModelClient {
  const setting = REASONING_SETTING[model as ModelUnderTest];
  if (!setting) throw new Error(`${model} is not a model under test (models.ts MODELS_UNDER_TEST)`);
  return setting.provider === 'anthropic' ? anthropicClient(model, env, options)
    : setting.provider === 'openai' ? openaiClient(model, env, options)
    : particleClient(model, env, options);
}

/** One scripted step: tool calls, plain text, a safety stop, or a thrown provider failure. */
export type ScriptStep =
  | { calls: Array<{ name: string; input: Record<string, unknown> }> }
  | { text: string }
  | { refuse: true }
  | { fail: ProviderFailure };

/** A keyless fake model for the CI slice and tests: each turn asks `script` for its next step. Spends nothing. */
export function scriptedClient(model: string, script: (request: ModelRequest, turn: number) => ScriptStep): ModelClient {
  let turn = 0;
  return {
    model,
    async next(request) {
      const step = script(request, turn++);
      const usage = { input_tokens: 0, output_tokens: 0, usd: 0 };
      if ('fail' in step) throw step.fail;
      if ('refuse' in step) return { text: '', calls: [], stop: 'refusal', usage, raw: null };
      if ('text' in step) return { text: step.text, calls: [], stop: 'end', usage, raw: { role: 'assistant', content: step.text } };
      const calls = step.calls.map((c, i) => ({ id: `call-${turn}-${i}`, name: c.name, input: c.input }));
      return { text: '', calls, stop: 'tool_use', usage, raw: { content: calls } };
    },
  };
}

// ─── The loop ──────────────────────────────────────────────────────────

export interface TraceEvent { index: number; turn: number; tool: string; input: Record<string, unknown>; result: string; ms: number; counted: boolean }
export interface UnitTrace {
  task_id: string;
  dataset: string;
  arm: AgentArm;
  model: string;
  attempt: number;
  outcome: UnitOutcome;
  error: string | null;
  proven_pre_send: boolean | null;
  sql: string | null;
  tool_calls: number;
  sql_runs: number;
  usage: Usage;
  prompt: { system_sha256: string; user_sha256: string };
  turns: Array<{ turn: number; stop: string; text: string; calls: number; usage: Usage }>;
  events: TraceEvent[];
}

export interface UnitInput {
  arm: AgentArm;
  task: OsqlTask;
  db: OsqlDatabase;
  client: ModelClient;
  gbrain: GbrainTools | null;
  evidence: EvidenceCondition;
  attempt: number;
  /** Traces go to `<traceDir>/<arm>/<model>/<task>.attempt-<n>.json`; null writes none (tests). */
  traceDir: string | null;
  /** Tests swap the database read. */
  runSql?: (db: OsqlDatabase, sql: string) => Promise<SqlOutcome>;
}

export const safeName = (text: string) => text.replace(/[^A-Za-z0-9._-]+/g, '_');

export function tracePath(traceDir: string, arm: AgentArm, model: string, taskId: string, attempt: number): string {
  return join(traceDir, arm, safeName(model), `${safeName(taskId)}.attempt-${attempt}.json`);
}

/** Run one unit (one task, arm, model and attempt) to its typed outcome; never throws for a model or provider failure. */
export async function runUnit(input: UnitInput): Promise<{ prediction: Prediction; trace: UnitTrace }> {
  const { arm, task, db, client, gbrain } = input;
  const read = input.runSql ?? runSql;
  const system = systemPrompt(arm, task.dialect);
  const user = userPrompt(arm, task, db);
  const tools = toolsFor(arm, gbrain);
  const gbrainNames = new Set<string>(arm === 'C2' ? [] : GBRAIN_TOOLS);
  const messages: Message[] = [{ role: 'user', text: user }];
  const trace: UnitTrace = {
    task_id: task.id, dataset: task.dataset, arm, model: client.model, attempt: input.attempt, outcome: 'no_output', error: null, proven_pre_send: null,
    sql: null, tool_calls: 0, sql_runs: 0, usage: { input_tokens: 0, output_tokens: 0, usd: 0 },
    prompt: { system_sha256: sha256(system), user_sha256: sha256(user) }, turns: [], events: [],
  };
  const finish = (outcome: UnitOutcome, error: string | null = null, provenPreSend: boolean | null = null) => {
    trace.outcome = outcome; trace.error = error; trace.proven_pre_send = provenPreSend;
    return outcome;
  };
  let nudged = false;
  try {
    for (let turn = 0; ; turn++) {
      const reply = await client.next({ system, messages, tools, tag: `${arm}/${task.id}/a${input.attempt}/t${turn}` });
      trace.usage.input_tokens += reply.usage.input_tokens;
      trace.usage.output_tokens += reply.usage.output_tokens;
      trace.usage.usd = trace.usage.usd === null || reply.usage.usd === null ? null : trace.usage.usd + reply.usage.usd;
      trace.turns.push({ turn, stop: reply.stop, text: reply.text.slice(0, 4_000), calls: reply.calls.length, usage: reply.usage });
      if (reply.stop === 'refusal') { finish('model_refusal', 'the provider stopped the answer for safety'); break; }
      messages.push({ role: 'assistant', text: reply.text, calls: reply.calls, raw: reply.raw });
      if (!reply.calls.length) {
        if (nudged) { finish('no_output', 'the model stopped twice without calling submit'); break; }
        nudged = true;
        messages.push({ role: 'user', text: NUDGE });
        continue;
      }
      const results: Array<{ id: string; name: string; content: string }> = [];
      let submitted: string | null = null;
      for (const call of reply.calls) {
        const started = performance.now();
        let content: string;
        let counted = true;
        if (trace.tool_calls >= TOOL_CALL_BUDGET) {
          counted = false;
          content = JSON.stringify({ error: `tool budget used up (${TOOL_CALL_BUDGET} of ${TOOL_CALL_BUDGET}); this call did not run` });
        } else {
          trace.tool_calls++;
          if (call.name === 'submit') {
            const sql = typeof call.input.sql === 'string' ? call.input.sql.trim() : '';
            if (sql) { submitted = sql; content = JSON.stringify({ submitted: true }); }
            else content = JSON.stringify({ error: 'submit needs a non-empty sql string' });
          } else if (call.name === 'run_sql') {
            if (trace.sql_runs >= RUN_SQL_BUDGET) content = JSON.stringify({ error: `run_sql budget used up (${RUN_SQL_BUDGET} of ${RUN_SQL_BUDGET}); call submit` });
            else {
              trace.sql_runs++;
              content = renderSqlOutcome(await read(db, typeof call.input.sql === 'string' ? call.input.sql : ''));
            }
          } else if (gbrainNames.has(call.name) && gbrain) {
            try { content = await gbrain.execute(call.name, call.input); }
            catch (error) { content = JSON.stringify({ error: (error as Error).message.slice(0, 500) }); }
          } else {
            content = JSON.stringify({ error: `unknown tool ${call.name}; the tools are ${tools.map(t => t.name).join(', ')}` });
          }
        }
        trace.events.push({ index: trace.events.length, turn, tool: call.name, input: call.input, result: content, ms: Math.round(performance.now() - started), counted });
        results.push({ id: call.id, name: call.name, content });
        if (submitted !== null) break;
      }
      if (submitted !== null) { trace.sql = submitted; finish('answered'); break; }
      if (trace.tool_calls >= TOOL_CALL_BUDGET) { finish('no_output', `tool budget of ${TOOL_CALL_BUDGET} calls used up without submit`); break; }
      messages.push({ role: 'tool', results });
    }
  } catch (error) {
    if (error instanceof ProviderFailure) {
      const preSend = error.outcome === 'transport_error' || error.outcome === 'harness_error'
        || (error.outcome === 'budget_refused' && client.model.startsWith('particle:'))
        ? error.provenPreSend : null;
      finish(error.outcome, error.message, preSend);
    }
    else if (error instanceof UnmeteredProviderError) finish('harness_error', error.message, true);
    else finish('harness_error', (error as Error)?.stack?.slice(0, 1_000) ?? String(error), false);
  }
  const prediction: Prediction = {
    task_id: task.id, dataset: task.dataset, arm, model: client.model, evidence_condition: input.evidence,
    sql: trace.outcome === 'answered' ? trace.sql : null, outcome: trace.outcome,
    ...(trace.error ? { error: trace.error } : {}),
    ...(trace.proven_pre_send !== null ? { proven_pre_send: trace.proven_pre_send } : {}),
    attempt: input.attempt, model_turns: trace.turns.length, tool_calls: trace.tool_calls, sql_runs: trace.sql_runs, usage: trace.usage,
  };
  if (input.traceDir) {
    const path = tracePath(input.traceDir, arm, client.model, task.id, input.attempt);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(trace, null, 2) + '\n');
    prediction.trace_path = path;
  }
  return { prediction, trace };
}
