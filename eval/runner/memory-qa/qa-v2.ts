/**
 * The reading lane of memory-qa: turn retrieved evidence into an answer and
 * judge it against the reference.
 *
 * Two answer paths:
 *   reader  a fixed reader model reads the top distinct sessions gbrain
 *           retrieved (LongMemEval's step-by-step reading prompt, sessions in
 *           date order) — measures what the retrieved evidence supports;
 *   think   gbrain's own `think` synthesis on the same brain — measures the
 *           product's answer path end to end.
 *
 * Judging, per benchmark:
 *   lme-s   LongMemEval's official per-type prompts (abstention items use the
 *           unanswerable prompt);
 *   locomo  the same strict base prompt (temporal questions use the
 *           off-by-one temporal prompt); adversarial questions use the
 *           unanswerable prompt, and the row also records whether the answer
 *           repeats the planted misleading answer (`qa_trap`);
 *   beam    each rubric item judged yes/no; the score is the fraction met.
 *
 * qa.ts's `judgeResponse` is the decision kit's frozen judging path; this
 * module's sends the same prompts, records an OpenAI-compatible judge's
 * receipts as it records a reader's, and reads each reply with
 * `judgeVerdict`, so a reply that holds no yes or no is a judge error, never
 * a "no". Q1 judges
 * through `judgeAnswer`: the benchmark's registered instrument
 * (instruments.ts), with a malformed or empty judgment retried as a fresh
 * call and finally recorded as a judge failure, never as a "no".
 *
 * Reasoning effort (`effort`) is part of the request and of the cache key,
 * so answers at one effort never reuse another's cache.
 *
 * Replicates: `replicate` enters every cache key, so ten replicates are ten
 * provider calls, never ten copies of one cached response. Answers and
 * rubrics stay on the evaluator side; the system under test only sees the
 * question.
 *
 * Provider endpoints honor OPENAI_BASE_URL and ANTHROPIC_BASE_URL, so a
 * shootout cell's reader and judge calls go through its metering proxy.
 *
 * OpenAI-compatible providers (COMPAT_PROVIDERS in
 * eval/runner/providers/openai-compatible.ts, today `particle:particle-1`)
 * are built and sent by that module, once per attempt of the same 5-attempt
 * loop, and never sent a temperature. A Retry-After they send replaces the
 * backoff before the next attempt (capped at 120 seconds) and is recorded on
 * that attempt's receipt; Particle's credit 402 is a budget stop that ends
 * the loop at once. Each attempt's deadline is the metering proxies'
 * 900-second upstream deadline, or on a loopback proxy slot that deadline
 * plus the proxy's longest admission wait (`compatDeadlineMs`, issue #271),
 * unless the client is built with `compatTimeoutMs` (the particle replay
 * sets its own). An attempt that times
 * out (locally, or a 504 from a gateway such as the lease proxy) or fails in
 * transport other than before any byte was sent (`compatConnectionLost`)
 * ends the loop, because Particle may have billed it. Their receipts also record what
 * the request sent and the response's identity fields; their cache key adds
 * the effort and output limit sent. Anthropic and OpenAI requests, receipts
 * and cache keys are unchanged.
 *
 * This module is the Q1 chat client (reasoning effort, system messages,
 * judgment retries) and instrument judging. Every export it does not redefine
 * is qa.ts's, re-exported unchanged: qa.ts keeps the bytes the budgeted
 * delivery H1 decision recorded.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MemoryQuestion } from './corpus.ts';
import {
  CALIBRATED_JUDGE_CALIBRATION_DOC,
  CALIBRATED_JUDGE_FOR_GOOGLE,
  CALIBRATED_JUDGE_PRIMARY,
  CALIBRATED_JUDGE_SETTINGS,
  crossFamilyJudgeProblem,
  defaultJudgeForReader,
  modelFamilyOf,
  retiringJudgeProblem,
  type Instrument,
  type JudgeCall,
} from './instruments.ts';
import { rawSha256, type JudgmentRecord } from './records.ts';
import { normalizeUsage, responseMeta, usageSourceOf, type ReceiptRequest, type ResponseMeta, type UsageReceipt } from '../usage-receipt.ts';
import { COMPAT_PROVIDERS, compatMayHaveBilled, compatModelRow, compatProviderRow, compatRequest, compatSend, type CompatRequest } from '../providers/openai-compatible.ts';
import { compatDeadlineMs } from '../metering-proxy.ts';
import { chatPrice, paidProvider } from '../budget-ledger.ts';
import { suspendedCallProblem } from '../suspended-models.ts';
import { ChatClient as BaseChatClient, sendsTemperature as baseSendsTemperature, chatReceipts, judgePromptsFor, judgeYes, type ChatResult } from './qa.ts';

type ProviderReply = Omit<ChatResultV2, 'cached' | 'attempt_errors' | 'compat_attempts'>;
interface ReceiptContext { role: UsageReceipt['role']; question_id: string; replicate: number; model: string; delivered: UsageReceipt['delivered'] }

export * from './qa.ts';
export {
  CALIBRATED_JUDGE_CALIBRATION_DOC,
  CALIBRATED_JUDGE_FOR_GOOGLE,
  CALIBRATED_JUDGE_PRIMARY,
  CALIBRATED_JUDGE_SETTINGS,
  crossFamilyJudgeProblem,
  defaultJudgeForReader,
  modelFamilyOf,
} from './instruments.ts';

/**
 * Live benchmark judge defaults for non-Google readers, calibrated against 419 human LongMemEval labels and
 * 180 human changing-facts labels (docs/benchmarks/2026-11-29-human-labelled-judge-check.md). Shadows frozen
 * qa.ts's retiring gpt-4o / gpt-4.1-mini defaults ahead of OpenAI's 2027-01-14 retirement without changing
 * qa.ts's pinned bytes. Callers with a known reader use `defaultJudgeFor(benchmark, reader)` so Google/Gemini
 * readers get `anthropic:claude-opus-5-5`. Explicit `--judge openai:gpt-4.1-mini` stays supported for BEAM bridge
 * recounts.
 */
export const DEFAULT_JUDGE: Record<string, string> = {
  'lme-s': CALIBRATED_JUDGE_PRIMARY,
  custody: CALIBRATED_JUDGE_PRIMARY,
  locomo: CALIBRATED_JUDGE_PRIMARY,
  'beam-100k': CALIBRATED_JUDGE_PRIMARY,
  'beam-500k': CALIBRATED_JUDGE_PRIMARY,
  'beam-1m': CALIBRATED_JUDGE_PRIMARY,
  fixture: CALIBRATED_JUDGE_PRIMARY,
};

/**
 * Live default judge for a benchmark and optional reader: undefined for benchmarks without a default (so callers
 * still require --judge), `anthropic:claude-opus-5-5` for Google/Gemini readers, and `gemini:gemini-4-neon`
 * otherwise.
 */
export function defaultJudgeFor(benchmark: string, reader?: string): string | undefined {
  if (!Object.hasOwn(DEFAULT_JUDGE, benchmark)) return undefined;
  return reader ? defaultJudgeForReader(reader) : DEFAULT_JUDGE[benchmark];
}

/**
 * Normalize a bare OpenAI model id (`gpt-6.2-sol`, `o3-mini`) to `openai:<id>` to match ChatClient and
 * chatCacheKey's default-OpenAI rule, while leaving mistyped or bare non-OpenAI ids (`particle-1`,
 * `gemini-4-neon`, `claude-opus-5-5`, `particle:typo`) unprefixed so preflight rejects them.
 */
export function normalizeChatModel(model: string): string {
  const trimmed = model.trim();
  if (!trimmed || trimmed.includes(':')) return trimmed;
  return modelFamilyOf(trimmed) === 'openai' ? `openai:${trimmed}` : trimmed;
}


/** Chat options. `effort`, `system` and `attempt` enter the cache key only when set, so earlier caches stay valid. */
export interface ChatOptions {
  maxTokens: number;
  replicate: number;
  /** 0 by default; null sends no temperature (a judge that accepts only its default). */
  temperature?: number | null;
  /** Reasoning effort, sent as OpenAI `reasoning_effort` or Anthropic `output_config.effort`. */
  effort?: string;
  /** A system message (BEAM's equivalence judge sends one). */
  system?: string;
  /** Retry of a malformed judgment: a fresh call, never the cached malformed reply. */
  attempt?: number;
  /** Calibrated judge override for an OpenAI-compatible model's output floor; readers leave unset. */
  outputFloor?: number;
  /** Finish reasons whose reply is returned but never written to the cache (outside the key; a pinned judge's truncations and refusals). */
  uncachedFinishes?: readonly string[];
  /** A reply is written to the cache only when this holds (outside the key; a yes-or-no judge reply that holds no verdict is not). */
  cacheIf?: (reply: { text: string; finish: string | null }) => boolean;
}

/** One failed attempt to an OpenAI-compatible provider, in attempt order. */
export interface CompatAttempt {
  /** The provider's Retry-After (capped at 120 s) waited before the next attempt; null when it sent none or no attempt followed. */
  retry_after_ms: number | null;
  /** Usage a 2xx answer without a message still reported (the provider may have billed it). */
  usage: Record<string, unknown> | null;
}

/** qa.ts's ChatResult plus what a call to an OpenAI-compatible provider records on its receipts; Anthropic and OpenAI results carry none of it. */
export interface ChatResultV2 extends ChatResult {
  /** What the request sent: effort sent and effective, output limit, sampling. */
  sent?: ReceiptRequest;
  /** The response's identity fields (raw metadata, weight version, service tier, fingerprint, truncation). */
  response_meta?: ResponseMeta;
  /** One entry per failed attempt, aligned with `attempt_errors`. */
  compat_attempts?: CompatAttempt[];
}

export interface ChatLike { chat(model: string, prompt: string, opts: ChatOptions): Promise<ChatResultV2> }

/** True for a `provider:model` whose model is registered as a reader in COMPAT_PROVIDERS (not a judge-only model in JUDGE_PROVIDERS). */
export const isCompatModel = (model: string) => {
  const at = model.indexOf(':');
  if (at <= 0) return false;
  const prov = model.slice(0, at);
  return Object.hasOwn(COMPAT_PROVIDERS, prov) && Object.hasOwn(COMPAT_PROVIDERS[prov].models, model.slice(at + 1));
};

/** True for a `provider:model` sent through the provider module: a reader provider (COMPAT_PROVIDERS) or a judge-only one (JUDGE_PROVIDERS, today Gemini). */
const sentCompat = (model: string) => model.includes(':') && compatProviderRow(model.slice(0, model.indexOf(':'))) !== undefined;

const hasNativeModel = (model: string) =>
  (model.startsWith('anthropic:') || model.startsWith('openai:')) && chatPrice(model) !== undefined;

/** Whether ChatClient has a transport for `provider:model`: priced Anthropic or OpenAI model, or a provider in COMPAT_PROVIDERS. */
export const hasChatRoute = (model: string) => hasNativeModel(model) || isCompatModel(model);

/** Whether ChatClient can route `provider:model` as a judge (priced Anthropic or OpenAI model, or a COMPAT_PROVIDERS / JUDGE_PROVIDERS model). */
export const hasJudgeRoute = (model: string) => {
  if (hasNativeModel(model)) return true;
  const at = model.indexOf(':');
  return at > 0 && compatModelRow(model.slice(0, at), model.slice(at + 1)) !== undefined;
};

/** Environment variable holding the API key for a chat/judge model, or null when the provider has no known route. */
export function judgeKeyEnvFor(model: string): string | null {
  const norm = normalizeChatModel(model);
  if (norm.startsWith('anthropic:')) return 'ANTHROPIC_API_KEY';
  if (norm.startsWith('openai:')) return 'OPENAI_API_KEY';
  const at = norm.indexOf(':');
  if (at <= 0) return null;
  const found = compatModelRow(norm.slice(0, at), norm.slice(at + 1));
  return found ? found.provider.key_env : null;
}

/** qa.ts's rule, except that an OpenAI-compatible provider is never sent a temperature (it samples at its own default). */
export const sendsTemperature = (model: string) => !sentCompat(model) && baseSendsTemperature(model);

/** The reasoning efforts Anthropic (`output_config.effort`) and OpenAI (`reasoning_effort`) accept (their API references, 2026-11-01). */
const EFFORTS: Record<string, readonly string[]> = { anthropic: ['low', 'medium', 'high', 'xhigh', 'max'], openai: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] };

/**
 * Refuse a reasoning effort an Anthropic or OpenAI model would answer with a 400, before anything is sent: a value its
 * provider does not list, or any effort for an OpenAI model that is not a reasoning model. `compatRequest` checks an
 * OpenAI-compatible provider's effort against its own list. A listed value can still be one a given model does not take.
 */
export function checkEffort(model: string, effort: string): void {
  const provider = model.includes(':') ? model.slice(0, model.indexOf(':')) : 'openai';
  if (provider === 'openai' && sendsTemperature(model)) throw new Error(`${model} is not an OpenAI reasoning model, so it takes no reasoning effort`);
  const accepted = EFFORTS[provider];
  if (!accepted?.includes(effort)) throw new Error(`${model}: reasoning effort ${JSON.stringify(effort)} is not one ${provider} accepts (${accepted?.join(', ') ?? 'none listed'})`);
}

/** The request a compat provider gets for one call; refuses a missing key, an unknown model or an unlisted effort before anything is sent. */
const compatCall = (model: string, prompt: string, opts: ChatOptions, env: Record<string, string | undefined> = process.env): CompatRequest =>
  compatRequest(model, [...(opts.system !== undefined ? [{ role: 'system' as const, content: opts.system }] : []), { role: 'user' as const, content: prompt }], { effort: opts.effort, maxOutputTokens: opts.maxTokens, outputFloor: opts.outputFloor, temperature: opts.temperature }, env);

/**
 * Anthropic `max_tokens` as sent. Claude models that take only their default temperature think adaptively and cannot
 * turn it off; the thinking shares max_tokens, so a 10-token verdict call can end before any text. Verdict calls
 * (under 1,024 tokens) get the 2,000-token floor OpenAI's reasoning models get; the 1,024-token rubric and 2,048-token
 * reader calls, which already finish, are sent as asked (A19).
 */
export const anthropicMaxTokens = (name: string, maxTokens: number) => !sendsTemperature(`anthropic:${name}`) && maxTokens < 1024 ? 2000 : maxTokens;

/**
 * The cache key of one call. An OpenAI-compatible provider's key also holds the effort and output limit sent, which its
 * default effort and output floor decide; they are computed with a placeholder key, so a cached answer replays without one.
 */
export function chatCacheKey(model: string, prompt: string, opts: ChatOptions): string {
  const [provider, name] = model.includes(':') ? [model.slice(0, model.indexOf(':')), model.slice(model.indexOf(':') + 1)] : ['openai', model];
  const sent = sentCompat(model) ? compatCall(model, prompt, opts, { [compatProviderRow(provider)!.key_env]: 'cache-key' }).sent : null;
  return createHash('sha256').update(JSON.stringify({ provider, name, prompt, maxTokens: opts.maxTokens, temperature: opts.temperature === null ? 'default' : opts.temperature ?? 0, replicate: opts.replicate,
    ...(provider === 'anthropic' && anthropicMaxTokens(name, opts.maxTokens) !== opts.maxTokens ? { sent_max_tokens: anthropicMaxTokens(name, opts.maxTokens) } : {}),
    ...(sent ? { sent_effort: sent.effort_sent, sent_output_limit: sent.output_limit, ...(sent.temperature_sent !== null ? { sent_temperature: sent.temperature_sent } : {}) } : {}),
    ...(opts.effort !== undefined ? { effort: opts.effort } : {}), ...(opts.system !== undefined ? { system: opts.system } : {}), ...(opts.attempt ? { attempt: opts.attempt } : {}) })).digest('hex');
}

export class ChatClient extends BaseChatClient implements ChatLike {
  /**
   * `compatTimeoutMs`: each attempt's deadline for an OpenAI-compatible provider (`compatDeadlineMs` of its URL when unset).
   * `holdMayHaveBilled`: an OpenAI or Anthropic request whose error says it may have reached the provider
   * (`compatMayHaveBilled`: a 504, a timeout or a connection lost after sending) is not sent again, as an OpenAI-compatible
   * provider's never is. A lease proxy's own transport retries, and the 502 it answers after them, are outside this rule.
   * `noCache`: every chat goes to the provider, and no reply is read from or written to `cacheRoot` (a cost-and-speed
   * cell, where a cached reply would be an unmetered read with no real latency).
   */
  constructor(private cacheRoot: string, private retryDelayMs: (attempt: number) => number = attempt => 2000 * 2 ** attempt, private compatTimeoutMs?: number,
    private options: { holdMayHaveBilled?: boolean; noCache?: boolean } = {}) { super(cacheRoot, retryDelayMs); }

  /**
   * A failure after retries throws the last error with `attempt_errors` (one message per attempt) attached, and for an
   * OpenAI-compatible provider also `sent` and `compat_attempts`.
   */
  async chat(model: string, prompt: string, opts: ChatOptions): Promise<ChatResultV2> {
    const [provider, name] = model.includes(':') ? [model.slice(0, model.indexOf(':')), model.slice(model.indexOf(':') + 1)] : ['openai', model];
    const path = join(this.cacheRoot, `${chatCacheKey(model, prompt, opts)}.json`);
    if (!this.options.noCache && existsSync(path)) return { finish: null, usage: null, response_model: null, ...JSON.parse(readFileSync(path, 'utf8')), cached: true, attempt_errors: [] };
    const compat = sentCompat(model) ? compatCall(model, prompt, opts) : null;
    const url = compat?.url ?? (provider === 'anthropic' ? process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com' : process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1');
    const suspended = paidProvider(new URL(url).hostname) ? suspendedCallProblem(model) : null;
    if (suspended) throw Object.assign(new Error(`${model} refused before sending: ${suspended}`), { attempt_errors: [] });
    let lastError: unknown = null;
    const attemptErrors: string[] = [];
    const compatAttempts: CompatAttempt[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const r = compat ? await compatChat(compat, this.compatTimeoutMs) : provider === 'anthropic' ? await anthropicChat(name, prompt, opts) : await openaiChat(name, prompt, opts);
        if (!this.options.noCache && !opts.uncachedFinishes?.includes(String(r.finish)) && (opts.cacheIf?.(r) ?? true)) writeFileSync(path, JSON.stringify(r));
        return { ...r, cached: false, attempt_errors: attemptErrors, ...(compat ? { compat_attempts: compatAttempts } : {}) };
      } catch (e) {
        lastError = e;
        attemptErrors.push(String((e as Error).message ?? e).slice(0, 300));
        const status = (e as { status?: number }).status;
        const retryable = compat ? (e as { retryable?: boolean }).retryable !== false : status === undefined || status >= 500 || status === 429;
        const budget = compat ? (e as Error).name === 'BudgetExceededError' : /budget|BudgetExceeded/i.test(String((e as Error).message));
        const billed = (compat !== null || this.options.holdMayHaveBilled === true) && compatMayHaveBilled(e);
        const stop = budget || !retryable || billed || attempt === 4;
        const retryAfterMs = compat && !stop ? (e as { retryAfterMs?: number | null }).retryAfterMs ?? null : null;
        if (compat) compatAttempts.push({ retry_after_ms: retryAfterMs, usage: (e as { usage?: Record<string, unknown> | null }).usage ?? null });
        if (stop) break;
        await new Promise(res => setTimeout(res, retryAfterMs ?? this.retryDelayMs(attempt)));
      }
    }
    throw Object.assign(lastError as object, { attempt_errors: attemptErrors, ...(compat ? { sent: compat.sent, compat_attempts: compatAttempts } : {}) });
  }
}

async function openaiChat(model: string, prompt: string, opts: ChatOptions): Promise<ProviderReply> {
  const messages = [...(opts.system !== undefined ? [{ role: 'system', content: opts.system }] : []), { role: 'user', content: prompt }];
  const effort = opts.effort !== undefined ? { reasoning_effort: opts.effort } : {};
  const res = await fetch(`${(process.env.OPENAI_BASE_URL ?? 'https://api.openai.com/v1').replace(/\/$/, '')}/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
    // GPT-5 and later reasoning models take max_completion_tokens and only their default temperature.
    body: JSON.stringify(!sendsTemperature(`openai:${model}`)
      ? { model, messages, max_completion_tokens: Math.max(opts.maxTokens, 2000), ...effort }
      : { model, messages, ...(opts.temperature === null ? {} : { temperature: opts.temperature ?? 0 }), max_tokens: opts.maxTokens, ...effort }),
    signal: AbortSignal.timeout(300_000),
  });
  const json = await res.json() as any;
  if (!res.ok) throw Object.assign(new Error(`openai ${res.status}: ${JSON.stringify(json?.error ?? json).slice(0, 300)}`), { status: res.status });
  const usage = normalizeUsage('openai', json.usage);
  return { text: String(json.choices?.[0]?.message?.content ?? ''), input_tokens: usage?.input_total ?? 0, output_tokens: usage?.output_total ?? 0,
    finish: json.choices?.[0]?.finish_reason ?? null, usage: json.usage ?? null, response_model: json.model ?? null };
}

/** One attempt to an OpenAI-compatible provider: one HTTP request through the provider module, never retried there. */
async function compatChat(req: CompatRequest, timeoutMs = compatDeadlineMs(req.url)): Promise<ProviderReply> {
  const res = await compatSend(req, { timeoutMs });
  const usage = normalizeUsage(usageSourceOf(req.model), res.usage);
  return { text: res.text, input_tokens: usage?.input_total ?? 0, output_tokens: usage?.output_total ?? 0, finish: res.finish, usage: res.usage, response_model: res.response_model,
    sent: req.sent, response_meta: res.meta };
}

async function anthropicChat(model: string, prompt: string, opts: ChatOptions): Promise<ProviderReply> {
  const res = await fetch(`${(process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com').replace(/\/$/, '')}/v1/messages`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY ?? '', 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model, max_tokens: anthropicMaxTokens(model, opts.maxTokens), ...(opts.temperature === null || !sendsTemperature(`anthropic:${model}`) ? {} : { temperature: opts.temperature ?? 0 }), ...(opts.system !== undefined ? { system: opts.system } : {}),
      ...(opts.effort !== undefined ? { output_config: { effort: opts.effort } } : {}), messages: [{ role: 'user', content: prompt }] }),
    signal: AbortSignal.timeout(300_000),
  });
  const json = await res.json() as any;
  if (!res.ok) throw Object.assign(new Error(`anthropic ${res.status}: ${JSON.stringify(json?.error ?? json).slice(0, 300)}`), { status: res.status });
  const usage = normalizeUsage('anthropic', json.usage);
  return { text: (json.content ?? []).filter((c: any) => c.type === 'text').map((c: any) => c.text).join(''), input_tokens: usage?.input_total ?? 0, output_tokens: usage?.output_total ?? 0,
    finish: json.stop_reason ?? null, usage: json.usage ?? null, response_model: json.model ?? null };
}

/** One chat call that appends its receipts to `into`, failed attempts included. */
export async function chatWithReceipts(client: ChatLike, ctx: ReceiptContext, prompt: string, opts: ChatOptions, into: UsageReceipt[]): Promise<ChatResultV2> {
  try {
    const out = await client.chat(ctx.model, prompt, opts);
    into.push(...compatReceipts(chatReceipts(ctx, out), out));
    return out;
  } catch (e) {
    into.push(...compatReceipts(chatReceipts(ctx, e as { attempt_errors?: string[] }), e as Omit<ChatResultV2, keyof ChatResult>));
    throw e;
  }
}

/**
 * The receipts of a call to an OpenAI-compatible provider gain what the request sent and the response's identity (all
 * null on a failed attempt); a failed attempt also gains the Retry-After it waited and any usage it reported.
 */
function compatReceipts(receipts: UsageReceipt[], out: Omit<ChatResultV2, keyof ChatResult>): UsageReceipt[] {
  if (!out.sent) return receipts;
  return receipts.map((r, i) => {
    if (r.status === 'ok') return { ...r, request: out.sent, response_meta: out.response_meta ?? responseMeta(null) };
    const a = out.compat_attempts?.[i];
    return { ...r, request: out.sent, response_meta: responseMeta(null), ...(a?.retry_after_ms != null ? { retry_after_ms: a.retry_after_ms } : {}),
      ...(a?.usage ? { usage: normalizeUsage(usageSourceOf(r.model), a.usage), usage_raw: a.usage } : {}) };
  });
}

/**
 * qa.ts's `judgeResponse` (the same prompts and output limit, which a Claude 5 judge is sent as `anthropicMaxTokens`'s
 * floor) recording through this module's `chatWithReceipts`, so an OpenAI-compatible judge's receipts carry what each
 * attempt sent, the response's identity and the usage a failed attempt reported. Each reply is read by `judgeVerdict`;
 * its path goes on the judge's receipt as `verdict_path` and into `paths`, and a reply with no verdict throws
 * UnansweredJudgment once both are recorded. Such a reply is not written to the cache, so a later run that asks the same
 * question asks the judge again; a resume that keeps the error row does not, and a reply cached before this rule replays.
 */
export async function judgeResponse(client: ChatLike, benchmark: string, judgeModel: string, q: MemoryQuestion, response: string, replicate: number, receipts?: UsageReceipt[], paths?: VerdictPath[]): Promise<number> {
  const prompts = judgePromptsFor(benchmark, q, response);
  const calibrated = CALIBRATED_JUDGE_SETTINGS[judgeModel];
  let yes = 0;
  for (const p of prompts) {
    const ctx = { role: 'judge' as const, question_id: q.id, replicate, model: judgeModel, delivered: null };
    const opts: ChatOptions = {
      maxTokens: calibrated?.max_tokens ?? 10,
      replicate,
      ...(calibrated ? { effort: calibrated.effort, outputFloor: calibrated.max_tokens, temperature: calibrated.temperature } : {}),
      cacheIf: r => judgeVerdict(r).path !== 'none',
    };
    const out = receipts ? await chatWithReceipts(client, ctx, p, opts, receipts) : await client.chat(judgeModel, p, opts);
    const verdict = judgeVerdict(out);
    if (receipts) receipts[receipts.length - 1]!.verdict_path = verdict.path;
    paths?.push(verdict.path);
    if (verdict.path === 'none') throw new UnansweredJudgment(out.finish);
    if (verdict.yes) yes++;
  }
  return yes / prompts.length;
}

/** A judge call whose output stayed malformed through every attempt. */
export class MalformedJudgment extends Error {
  constructor(readonly raws: string[], reason: string) { super(`malformed judgment after ${raws.length} attempt(s): ${reason}`); this.name = 'MalformedJudgment'; }
}

/** A pinned judge's reply cut off at its output cap: a judge_error, never retried or cached. */
export class TruncatedJudgment extends Error {
  constructor(readonly raws: string[], finish: string, maxTokens: number) { super(`judgment truncated at its ${maxTokens}-token output cap (finish ${finish})`); this.name = 'TruncatedJudgment'; }
}

/** A pinned judge's request settings (definitions.ts PER_READER_JUDGE_SETTINGS): every call's reasoning effort and output cap. */
export interface PinnedJudgeSettings { effort: string; max_tokens: number }
/** Provider finish reasons for a reply cut off at the output cap (OpenAI `length`, Anthropic `max_tokens`). */
export const TRUNCATED_FINISHES = ['length', 'max_tokens'] as const;
/** A pinned judge's replies kept out of the cache: truncations and refusals (Anthropic `refusal`, OpenAI `content_filter`). */
export const UNCACHED_JUDGE_FINISHES = [...TRUNCATED_FINISHES, 'refusal', 'content_filter'] as const;

/** Where a yes-or-no judge reply's verdict came from: its first three words, a standalone yes or no after them, or nowhere. */
export type VerdictPath = NonNullable<UsageReceipt['verdict_path']>;
/** The rule `judgeVerdict` reads a reply by, as memory-qa's run config names it. */
export const VERDICT_RULE = 'first three words, else the last standalone yes or no of a complete reply, else a judge error';

/** A judge reply that holds no verdict: a judge error the caller counts, never a "no". */
export class UnansweredJudgment extends Error {
  constructor(readonly finish: string | null, verdicts = 'yes or no') { super(`judge reply holds no ${verdicts} verdict (finish ${finish ?? 'unrecorded'})`); this.name = 'UnansweredJudgment'; }
}

/** A yes or no that ends its sentence or line: only closing markdown, quotes or brackets stand between it and a period, ! or ?, a line break or the end. */
const STANDALONE_VERDICT = /\b(yes|no)\b(?=[*_"'`)\]]*(?:[.!?]|[ \t\r]*(?:\n|$)))/gi;

/**
 * The verdict of one yes-or-no judge reply. A yes or no in the first three words decides it as qa.ts's `judgeYes` reads
 * them (head), so every reply that rule reads keeps its verdict. Otherwise a complete reply's last standalone yes or no
 * decides it (tail), as when a Claude 5 judge reasons first and ends with "**yes**". An empty reply, one cut off at its
 * output cap (TRUNCATED_FINISHES) with no head verdict, or one with neither has none: a judge error, never a "no".
 */
export function judgeVerdict(reply: { text: string; finish?: string | null }): { path: VerdictPath; yes: boolean } {
  const text = reply.text.trim();
  if (/\b(yes|no)\b/i.test(text.split(/\s+/).slice(0, 3).join(' '))) return { path: 'head', yes: judgeYes(text) };
  const tail = (TRUNCATED_FINISHES as readonly string[]).includes(String(reply.finish)) ? undefined : [...text.matchAll(STANDALONE_VERDICT)].at(-1);
  return tail ? { path: 'tail', yes: tail[1]!.toLowerCase() === 'yes' } : { path: 'none', yes: false };
}

/** A judged row's `qa_tail_verdicts`: how many of its verdicts came from a reply's tail, present only when any did. */
export function tailVerdicts(paths: readonly VerdictPath[]): { qa_tail_verdicts?: number } {
  const n = paths.filter(p => p === 'tail').length;
  return n ? { qa_tail_verdicts: n } : {};
}

/** The temperature a judge is sent: the instrument's (including calibrated Gemini 4 Neon at temperature 0), or null for a judge that accepts only its default. */
export const judgeTemperature = (judge: string, instrument: Pick<Instrument, 'temperature'> = { temperature: CALIBRATED_JUDGE_SETTINGS[judge]?.temperature ?? 0 }): number | null =>
  sendsTemperature(judge) || Object.hasOwn(CALIBRATED_JUDGE_SETTINGS, judge) ? instrument.temperature : null;

/**
 * Judge one fixed answer with a registered instrument, by `opts.judge` or the instrument's canonical judge; a
 * historical instrument has no default judge, so a call without `opts.judge` throws. Each judge call is
 * retried as a fresh call (`attempt` in the cache key) while its output is
 * malformed; after `maxAttempts` the judgment is a `judge_error` with a null
 * score. Provider errors propagate, so the caller records nothing and a
 * restart retries the call.
 *
 * With `settings` (RS1's pinned per-reader judges) every call is sent at that
 * effort and output cap instead of the instrument's limit, a truncated reply
 * makes the judgment a `judge_error` at once, truncated and refused replies
 * are never cached, and the record carries the settings, its call count and
 * how many calls the cache answered (a hit costs nothing). With `view` (RS1's
 * judges, gating or descriptive) the record also names its view and the model
 * versions the provider returned.
 */
export async function judgeAnswer(client: ChatLike, instrument: Instrument, q: MemoryQuestion, response: string,
  opts: { judge?: string; judgeReplicate: number; maxAttempts?: number; settings?: PinnedJudgeSettings; view?: 'gating' | 'descriptive' }): Promise<Omit<JudgmentRecord, 'answer_id'>> {
  const refused = retiringJudgeProblem(instrument, opts.judge);
  if (refused) throw new Error(refused);
  const judge = opts.judge ?? instrument.canonical_judge;
  const temperature = judgeTemperature(judge, instrument);
  const maxAttempts = opts.maxAttempts ?? 3;
  const pinned = opts.settings;
  const raw: string[] = [];
  let calls = 0, hits = 0;
  const versions = new Set<string>();
  const ask = async (call: JudgeCall) => {
    const tries: string[] = [];
    let reason = '';
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const calibrated = CALIBRATED_JUDGE_SETTINGS[judge];
      const sent = pinned ? { maxTokens: pinned.max_tokens, effort: pinned.effort, outputFloor: pinned.max_tokens, uncachedFinishes: UNCACHED_JUDGE_FINISHES }
        : calibrated ? { maxTokens: Math.max(call.max_tokens, calibrated.max_tokens), effort: calibrated.effort, outputFloor: calibrated.max_tokens, uncachedFinishes: UNCACHED_JUDGE_FINISHES }
        : { maxTokens: call.max_tokens };
      const res = await client.chat(judge, call.prompt, { ...sent, replicate: opts.judgeReplicate, temperature, ...(call.system !== undefined ? { system: call.system } : {}), ...(attempt ? { attempt } : {}) });
      calls++;
      if (res.cached) hits++;
      if (res.response_model) versions.add(res.response_model);
      tries.push(res.text);
      if (pinned && (TRUNCATED_FINISHES as readonly string[]).includes(String(res.finish))) { raw.push(...tries); throw new TruncatedJudgment(tries, String(res.finish), pinned.max_tokens); }
      const parsed = call.parse(res.text);
      if (parsed.ok) { raw.push(res.text); return { raw: res.text, value: parsed.value }; }
      reason = parsed.reason;
    }
    raw.push(...tries);
    throw new MalformedJudgment(tries, reason);
  };
  const calibratedDefault = CALIBRATED_JUDGE_SETTINGS[judge];
  const effectiveSettings = pinned ?? (calibratedDefault ? { effort: calibratedDefault.effort, max_tokens: calibratedDefault.max_tokens } : undefined);
  const base = { instrument_id: instrument.id, instrument_sha256: instrument.sha256, judge, judge_replicate: opts.judgeReplicate, temperature };
  const sent = () => ({ ...(effectiveSettings ? { settings: { ...effectiveSettings }, calls, cache_hits: hits } : {}), ...(opts.view ? { view: opts.view, judge_versions: [...versions] } : {}) });
  try {
    const r = await instrument.score(q, response, ask);
    return { ...base, score: r.score, parse_ok: true, raw_sha256: rawSha256(raw), outcome: 'scored', raw, ...(r.detail ? { detail: r.detail } : {}), ...sent() };
  } catch (e) {
    if (!(e instanceof MalformedJudgment) && !(e instanceof TruncatedJudgment)) throw e;
    return { ...base, score: null, parse_ok: false, raw_sha256: rawSha256(raw), outcome: 'judge_error', raw, detail: { error: e.message, ...(e instanceof TruncatedJudgment ? { truncated: true } : {}) }, ...sent() };
  }
}
