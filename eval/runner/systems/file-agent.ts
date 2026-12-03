/**
 * Whole-system arms that answer a question themselves instead of returning
 * evidence for a fixed reader: the file agent (`baseline-file-agent`, here)
 * and the agent runtime cell (`ext-agent-runtime`). Both keep the
 * `MemorySystem` lifecycle (reset, ingest, finish, delete) and add `answer`.
 *
 * The file agent (Q1 plan §4.3 and execution contract 13) is the simplest
 * whole system a team would build: the namespace's sessions as Markdown files
 * and a model with list_dir, grep and read_file over them, in the Cat 40 loop
 * (cat40/loop.ts) on `FsArm` (cat40/arms.ts) with no write tool.
 *
 *   layout   `YYYY/MM/DD/<opaque>.md`, the session's date; an undated
 *            session takes the date of the nearest earlier dated session in
 *            its namespace (its batch), else the nearest later one, else
 *            `undated/`. The same layout for every benchmark, so `list_dir`
 *            at the root of a 6,000-session conversation lists years.
 *   grep     ripgrep in a subprocess: a linear-time regex engine, output read
 *            as a stream, cancelled by killing the process. It honors an
 *            agent-supplied `max_results` with no default cap, adds
 *            `files_only` and never cuts a line. A wall-time or output-memory
 *            limit cancels the call, returns no partial output and is
 *            recorded as a limit event: an outcome, never an output cap.
 *   turns    at most 40; a `turn_cap` stop is a product failure scored 0.
 *            Tool results reach the model whole (`maxToolChars` null). A
 *            prompt the provider rejects as too long is a product failure
 *            with stop reason `context_overflow`.
 *   answer   `submit_answer` takes a prose answer, for rubric benchmarks.
 *   evidence `opened_source_ids`: the sessions whose files the agent read
 *            before answering, mapped back evaluator-side; the agent never
 *            sees source ids, gold ids or this measure.
 *
 * Provider calls use the loop's plumbing; `proxiedFetch` sends them to
 * ANTHROPIC_BASE_URL, OPENAI_BASE_URL and PARTICLE_BASE_URL when set, so a
 * cell's metering proxy sees every call. `scripted` replaces the model for
 * keyless tests.
 *
 *   receipts one usage receipt per provider attempt, retries and failures
 *            included, in <workDir>/receipts.ndjson, keyed by the answer id
 *            the cell passes, with the loop's turn. A budget
 *            stop (an empty Particle balance, a refused ledger reservation)
 *            ends the question as `budget_not_run`, and the cell stops.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { CHAT_PRICE_OVERRIDES } from '../budget-ledger.ts';
import { cleanPath, FileStore, FsArm, type GrepRequest, type UncappedGrep } from '../cat40/arms.ts';
import { attemptReceipt, priceUsage, provider, runAgent, type AgentRun, type Arm, type ProviderAttempt, type ScriptedModel, type ToolCallEvent, type ToolSpec } from '../cat40/loop.ts';
import { decideError } from '../decisions/errors.ts';
import { FRONTIER_READERS } from './baselines.ts';
import type { Outcome } from '../memory-qa/outcomes.ts';
import { COMPAT_PROVIDERS } from '../providers/openai-compatible.ts';
import { SystemError, type CapabilityRecord, type DeleteResult, type FinishResult, type IngestResult, type MemorySystem, type PublicQuestion, type RetrieveResult, type SessionInput } from './types.ts';

export interface AnswerUsage { input: number; output: number; cache_read: number; cache_write: number }

export interface BlmSubmission {
  canonical_value: string | number | string[] | null;
  abstained: boolean;
  answer_prose: string;
  cited_sessions: string[];
  cited_events?: string[];
}

export interface DeliveryEvent {
  turn: number;
  batch_index: number;
  batch_size: number;
  tool: string;
  args: Record<string, unknown>;
  raw_chars: number;
  payload_tokens: number;
  cumulative_payload_tokens: number;
  truncated_at_cap: boolean;
  delivered_sessions: string[];
  delivered_events: string[];
  ms: number;
  error?: string;
}

export interface AgentAnswer {
  /** The full answer text, never truncated. */
  text: string;
  /** Why the agent stopped: `submitted`, `turn_cap`, `no_tool_call`, `context_overflow`, `provider_error`, ... */
  stop_reason: string;
  /** `scored`; a product failure scored 0 (`turn_cap`, `context_overflow`, `retrieval_error`); or a harness failure (`reader_error`). */
  outcome: Outcome;
  usage: AnswerUsage;
  /** Input tokens the provider billed, cached and uncached together. */
  provider_input_tokens: number;
  latency_ms: number;
  turns: number;
  usd: number;
  /** Evaluator-side only: the ingested source ids whose files the agent read before answering. */
  opened_source_ids: string[];
  /** Each tool the agent called, with its calls and how many failed (an error, or a grep whose ripgrep reported one), so a receipt shows the search ran. */
  tool_calls?: Record<string, { calls: number; failed: number }>;
  error?: string;
  /** The run ended on a particle turn the provider may have billed (AgentRun.timed_out), so the cell never asks the question again. */
  timed_out?: true;
  /** Opt-in structured answer payload for bitter-lesson-memory (absent for legacy callers). */
  blm_submission?: BlmSubmission;
  /** Opt-in normalized content-payload delivery trace (absent for legacy callers). */
  delivery_trace?: DeliveryEvent[];
}

export interface AnswerOptions {
  /** Reader as `provider:model`, for example `anthropic:claude-opus-5-5`. */
  reader: string;
  replicate: number;
  /**
   * The cell's opaque answer id (records.ts answerId: sha256 of cell, question, reader and replicate). It is each attempt
   * receipt's `question_id`, so receipts join answers.ndjson while no raw question id crosses the system boundary.
   */
  answer_id?: string;
}

/** One provider attempt of the file agent: a usage receipt with the loop's turn, `question_id` the cell's answer id (else the namespace). */
export type FileAgentReceipt = ReturnType<typeof attemptReceipt>;

export interface AnsweringSystem extends MemorySystem {
  answer(ns: string, question: PublicQuestion, opts: AnswerOptions): Promise<AgentAnswer>;
}

export const FILE_AGENT_MAX_TURNS = 40;
/** Reasoning effort on every model call of the loop (the preregistration's reader effort). */
export const FILE_AGENT_EFFORT = 'medium';

export const PROSE_ANSWER_TOOL: ToolSpec = {
  name: 'submit_answer',
  description: 'Submit your final answer. Call this exactly once, when you are done.',
  input_schema: {
    type: 'object',
    properties: {
      answer: { type: 'string', description: 'Your answer to the question, in prose, with the detail the question asks for. If the conversations do not contain the answer, say so.' },
      sources: { type: 'array', items: { type: 'string' }, description: 'Optional: paths of the session files you relied on.' },
    },
    required: ['answer'],
  },
};

export const FILE_AGENT_SYSTEM = 'You answer a question about your past conversations with a user. Every past conversation session is a Markdown file in a directory laid out by date, YYYY/MM/DD/<id>.md, where the path gives the session\'s date. Each file starts with YAML frontmatter holding the session\'s date and time, followed by the turns, one per line, as "speaker: text". Use list_dir, grep and read_file to find and read the sessions that answer the question, then call submit_answer with your answer. You cannot change the files.';

export const fileAgentUser = (q: PublicQuestion) => `Current Date: ${q.query_time ?? 'unknown'}\nQuestion: ${q.text}`;

// ─── Layout ─────────────────────────────────────────────────────────

export interface StoredSession { source_id: string; event_time: string | null; turns: SessionInput['turns'] }
export interface TreeFile { source_id: string; content: string }

const DAY = /^(\d{4})-(\d{2})-(\d{2})/;

export const opaqueFileName = (ns: string, sourceId: string) => createHash('sha256').update(`file-agent\u0000${ns}\u0000${sourceId}`).digest('hex').slice(0, 16);

export function renderSessionFile(s: StoredSession): string {
  return `---\ndate: ${s.event_time ?? 'unknown'}\n---\n${s.turns.map(t => `${t.speaker}: ${t.content}`).join('\n')}\n`;
}

/** The namespace's sessions as a date tree, path to file; sessions in ingest order (event-time order). */
export function layoutSessions(ns: string, sessions: readonly StoredSession[]): Map<string, TreeFile> {
  const days = sessions.map(s => s.event_time?.match(DAY)?.slice(1, 4).join('/') ?? null);
  const dayOf = (i: number): string | null => {
    for (let j = i; j >= 0; j--) if (days[j]) return days[j];
    for (let j = i + 1; j < days.length; j++) if (days[j]) return days[j];
    return null;
  };
  return new Map(sessions.map((s, i) => [`${dayOf(i) ?? 'undated'}/${opaqueFileName(ns, s.source_id)}.md`, { source_id: s.source_id, content: renderSessionFile(s) }]));
}

// ─── Grep ───────────────────────────────────────────────────────────

export interface GrepLimits { wall_ms: number; max_output_bytes: number }
export const DEFAULT_GREP_LIMITS: GrepLimits = { wall_ms: 60_000, max_output_bytes: 512 * 1024 * 1024 };

export interface GrepLimitEvent { kind: 'wall_time' | 'memory' | 'spawn_error'; pattern: string; path: string; ms: number; bytes: number }

/** ripgrep's version line (`rg --version`'s first line), or null when ripgrep cannot run on this host. */
export function ripgrepVersion(): string | null {
  const r = spawnSync('rg', ['--version'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.split('\n')[0] || null : null;
}

/** Refuses when ripgrep is missing: the file agent's grep needs it. */
export function requireRipgrep(): void {
  if (ripgrepVersion() !== null) return;
  throw decideError({
    code: 'NOT_YET_AVAILABLE', message: 'ripgrep (`rg`) is not installed on this host, and the file agent\'s grep runs it',
    why: 'the file agent\'s grep needs a linear-time regex engine in a process the harness can cancel; ripgrep is that engine',
    fix: { next: 'run', argv: ['bash', 'eval/systems/install-ripgrep.sh'], verify: ['rg', '--version'] },
  });
}

/**
 * Uncapped grep over the tree at `root`: every matching line whole, as
 * `path:line:text` in path order, or matching paths with `files_only`; stops
 * after `max_results` only when the agent set it. A limit kills the process
 * and returns a cancellation notice with no partial output.
 */
export function ripgrep(root: string, limits: GrepLimits = DEFAULT_GREP_LIMITS, onLimit: (e: GrepLimitEvent) => void = () => {}): UncappedGrep {
  return (req: GrepRequest) => new Promise<string>(resolve => {
    const argv = ['--no-config', '--no-ignore', '--color', 'never', '--sort', 'path', '--no-heading', '--with-filename',
      req.ignore_case ? '--ignore-case' : '--case-sensitive', ...(req.files_only ? ['--files-with-matches'] : ['--line-number']),
      '--regexp', req.pattern, '--', req.path || '.'];
    const t0 = performance.now();
    const child = spawn('rg', argv, { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let bytes = 0;
    let lines = 0;
    let limit: GrepLimitEvent['kind'] | null = null;
    let enough = false;
    let stderr = '';
    const stop = (kind: GrepLimitEvent['kind'] | null) => { if (kind) limit ??= kind; else enough = true; child.kill('SIGKILL'); };
    const timer = setTimeout(() => stop('wall_time'), limits.wall_ms);
    child.stdout.on('data', (chunk: Buffer) => {
      if (limit || enough) return;
      chunks.push(chunk);
      bytes += chunk.length;
      if (bytes > limits.max_output_bytes) return stop('memory');
      if (req.max_results !== null) {
        for (const b of chunk) if (b === 10) lines++;
        if (lines >= req.max_results) stop(null);
      }
    });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', e => {
      clearTimeout(timer);
      onLimit({ kind: 'spawn_error', pattern: req.pattern, path: req.path, ms: performance.now() - t0, bytes: 0 });
      resolve(`grep error: ripgrep could not run (${(e as NodeJS.ErrnoException).code ?? e.message})`);
    });
    child.on('close', code => {
      clearTimeout(timer);
      const ms = performance.now() - t0;
      if (limit) {
        onLimit({ kind: limit, pattern: req.pattern, path: req.path, ms, bytes });
        return resolve(limit === 'wall_time'
          ? `grep cancelled: it ran past the ${limits.wall_ms / 1000} s wall-time limit, so no results are returned. Narrow the pattern or the path.`
          : `grep cancelled: its output passed the ${Math.round(limits.max_output_bytes / 1048576)} MB memory limit, so no results are returned. Narrow the pattern or the path, or use files_only or max_results.`);
      }
      const out = Buffer.concat(chunks).toString('utf8').split('\n').filter(l => l.length > 0);
      const kept = req.max_results === null ? out : out.slice(0, req.max_results);
      if (kept.length) return resolve(kept.map(l => l.replace(/^\.\//, '')).join('\n'));
      if (code === 1 || (enough && !kept.length)) return resolve('No matches.');
      resolve(`grep error: ${stderr.trim().replace(/^rg: /, '') || `ripgrep exited with status ${code}`}`);
    });
  });
}

// ─── Readers and provider routing ───────────────────────────────────

/** `provider:model` split, refused unless the loop can reach and price it. */
export function parseReader(reader: string): { provider: 'anthropic' | 'openai' | 'particle' | 'gemini'; model: string } {
  const i = reader.indexOf(':');
  const [prov, model] = i > 0 ? [reader.slice(0, i), reader.slice(i + 1)] : ['', reader];
  let routed: string | null = null;
  try { routed = provider(model); } catch { routed = null; }
  const validCompat = prov === 'anthropic' || prov === 'openai'
    || (Object.hasOwn(COMPAT_PROVIDERS, prov) && Object.hasOwn(COMPAT_PROVIDERS[prov].models, model));
  if ((prov !== 'anthropic' && prov !== 'openai' && prov !== 'particle' && prov !== 'gemini') || routed !== prov || !validCompat) {
    throw decideError({ code: 'SPEC_INVALID', message: `reader ${JSON.stringify(reader)} is not an anthropic:<claude model>, openai:<gpt model>, gemini:<gemini reader model> or particle:<particle model> id`,
      why: 'the file agent runs the Cat 40 loop, which speaks the Anthropic Messages API, the OpenAI Responses API and the OpenAI-compatible Chat Completions readers in COMPAT_PROVIDERS only',
      fix: { next: 'report', user_message: `pass one of ${FRONTIER_READERS.join(', ')}, particle:particle-1, or another priced anthropic:/openai: model id`, verify: ['grep', '-n', 'FRONTIER_READERS', 'eval/runner/systems/baselines.ts'] } });
  }
  if (!CHAT_PRICE_OVERRIDES[reader]) {
    throw decideError({ code: 'SPEC_INVALID', message: `reader ${reader} has no verified price, so its spend cannot be reserved`,
      why: 'every paid call reserves its worst case against the ledger before it is sent',
      fix: { next: 'run', argv: ['$EDITOR', 'eval/runner/budget-ledger.ts'], user_message: `look up ${reader}'s per-million-token rates on the provider's pricing page and add them to CHAT_PRICE_OVERRIDES`, verify: ['grep', '-n', reader, 'eval/runner/budget-ledger.ts'] } });
  }
  return { provider: prov as 'anthropic' | 'openai' | 'particle' | 'gemini', model };
}

/**
 * Routes the loop's fixed provider URLs to ANTHROPIC_BASE_URL and OPENAI_BASE_URL (the metering proxy) when they are
 * set, and every COMPAT_PROVIDERS documented base URL (Particle, Gemini OpenAI-compat) to its configured base URL env
 * variable. The compat branch builds its URL from that variable itself; this keeps requests built against a default URL
 * on the proxy too.
 */
export function proxiedFetch(env: Record<string, string | undefined> = process.env, base?: typeof fetch): typeof fetch {
  const anthropic = env.ANTHROPIC_BASE_URL?.replace(/\/$/, '');
  const openai = env.OPENAI_BASE_URL?.replace(/\/$/, '');
  const compatRoutes = Object.values(COMPAT_PROVIDERS).flatMap(row => {
    const target = env[row.base_url_env]?.replace(/\/+$/, '');
    return target ? [row.base_url_default, ...row.base_url_alternates].map(b => ({ base: b, target })) : [];
  });
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    const compatHit = compatRoutes.find(r => url.startsWith(`${r.base}/`));
    const routed = anthropic && url.startsWith('https://api.anthropic.com/') ? anthropic + url.slice('https://api.anthropic.com'.length)
      : openai && url.startsWith('https://api.openai.com/v1/') ? openai + url.slice('https://api.openai.com/v1'.length)
      : compatHit ? compatHit.target + url.slice(compatHit.base.length) : url;
    return (base ?? globalThis.fetch)(routed, init);
  }) as typeof fetch;
}

// ─── Outcomes ───────────────────────────────────────────────────────

const CONTEXT_OVERFLOW = /prompt is too long|context[_ ]length|context window|maximum context|too many (input )?tokens|input is too long|exceeds the context/i;

/** The canonical outcome of one agent run: a turn cap or context overflow is the product's miss; a provider failure is the harness's. */
export function classifyRun(run: AgentRun): Pick<AgentAnswer, 'text' | 'stop_reason' | 'outcome' | 'error'> {
  if (run.stop === 'submitted') return { text: String(run.final?.answer ?? ''), stop_reason: 'submitted', outcome: 'scored' };
  if (run.stop === 'no_tool_call') return run.text?.trim() ? { text: run.text, stop_reason: 'no_tool_call', outcome: 'scored' } : { text: '', stop_reason: 'no_tool_call', outcome: 'retrieval_error' };
  if (run.stop === 'turn_cap') return { text: '', stop_reason: 'turn_cap', outcome: 'turn_cap' };
  if (CONTEXT_OVERFLOW.test(run.error ?? '')) return { text: '', stop_reason: 'context_overflow', outcome: 'context_overflow', error: run.error };
  return { text: '', stop_reason: 'provider_error', outcome: 'reader_error', error: run.error };
}

/** The share of gold sessions the agent opened, from evaluator-side gold source ids. */
export function evidenceOpened(opened: readonly string[], gold: readonly string[]): { gold: number; opened_gold: number; share: number | null } {
  const set = new Set(opened);
  const hit = [...new Set(gold)].filter(g => set.has(g)).length;
  return { gold: new Set(gold).size, opened_gold: hit, share: gold.length ? hit / new Set(gold).size : null };
}

// ─── The shared answer path ─────────────────────────────────────────

/**
 * Every provider attempt's receipt (FileAgentReceipt), one JSON line each in `path`, under one lane. Receipts already
 * written are counted once per instance: the cell retries a failed answer under the same answer id (A22), and its
 * attempts are numbered on from the earlier ones, so (model, question_id, replicate, attempt) names one attempt. A line
 * a killed run left half-written is not counted.
 */
export class AttemptReceipts {
  /** Receipts already in path per reader, question and replicate, and the newline a half-written last line needs. */
  private recorded: { counts: Map<string, number>; lead: string } | null = null;

  constructor(readonly path: string, private lane: string) {}

  private log() {
    if (this.recorded) return this.recorded;
    const text = existsSync(this.path) ? readFileSync(this.path, 'utf8') : '';
    const counts = new Map<string, number>();
    for (const line of text.split('\n')) {
      let r: FileAgentReceipt | null;
      try { r = JSON.parse(line) as FileAgentReceipt | null; } catch { continue; }
      if (!r || typeof r !== 'object') continue;
      const key = `${r.model}|${r.question_id}|${r.replicate}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return this.recorded = { counts, lead: text && !text.endsWith('\n') ? '\n' : '' };
  }

  /** Writes one attempt's receipt, `question_id` the cell's answer id, else the namespace. */
  record(model: string, a: ProviderAttempt, ns: string, opts: AnswerOptions): FileAgentReceipt {
    const log = this.log();
    const key = `${opts.reader}|${opts.answer_id ?? ns}|${opts.replicate}`;
    const attempt = log.counts.get(key) ?? 0;
    const r = attemptReceipt(model, a, { lane: this.lane, role: 'reader', question_id: opts.answer_id ?? ns, replicate: opts.replicate, attempt });
    log.counts.set(key, attempt + 1);
    mkdirSync(dirname(this.path), { recursive: true });
    appendFileSync(this.path, log.lead + JSON.stringify(r) + '\n');
    log.lead = '';
    return r;
  }
}

/** What an answering system on the Cat 40 loop passes for one question; only `arm` and `system` differ between the arms. */
export interface ArmAnswerConfig {
  arm: Arm;
  system: string;
  maxTurns: number;
  effort: string;
  fetchImpl: typeof fetch;
  scripted?: ScriptedModel;
  receipts: AttemptReceipts;
  /** Evaluator-side: the ingested source ids the run opened, from its tool events. */
  opened: (run: AgentRun) => string[];
  /** Opt-in replacement submit_answer tool schema (defaults to PROSE_ANSWER_TOOL). */
  submitTool?: ToolSpec;
  /** Opt-in extractor for structured submission payload (defaults to undefined for legacy callers). */
  structuredResult?: (run: AgentRun) => BlmSubmission | undefined;
  /** Opt-in per-tool-call hook forwarded to runAgent. */
  onToolEvent?: (ev: ToolCallEvent) => void;
  /** Opt-in delivery trace builder attached to AgentAnswer.delivery_trace. */
  deliveryTrace?: (run: AgentRun) => DeliveryEvent[] | undefined;
  /** Opt-in output token override passed to runAgent. */
  maxOutputTokens?: number;
  /** Opt-in shared prefix string for cross-question prompt caching. */
  promptCachePrefix?: string;
  /** Opt-in symmetric wrap-up turn after maxTurns. */
  wrapUpTurn?: boolean;
  /** Opt-in custom user message (defaults to fileAgentUser(q)). */
  userText?: string;
}

/**
 * One question through the Cat 40 loop (prose `submit_answer`, every tool result whole) with a receipt per provider
 * attempt: the answer path the file agent and the gbrain agent share, so they differ only in their tools and the
 * system prompt that names them. A budget stop ends the question as `budget_not_run` with the usage already billed.
 */
export async function answerWithArm(ns: string, q: PublicQuestion, opts: AnswerOptions, cfg: ArmAnswerConfig): Promise<AgentAnswer> {
  const model = cfg.scripted ? opts.reader : parseReader(opts.reader).model;
  const t0 = performance.now();
  const receipts: FileAgentReceipt[] = [];
  let run: AgentRun;
  try {
    run = await runAgent({
      model, system: cfg.system, user: cfg.userText ?? fileAgentUser(q), arm: cfg.arm, maxTurns: cfg.maxTurns, maxToolChars: null,
      submitTool: cfg.submitTool ?? PROSE_ANSWER_TOOL, fetchImpl: cfg.fetchImpl, scripted: cfg.scripted, effort: cfg.effort,
      ...(cfg.maxOutputTokens !== undefined ? { maxOutputTokens: cfg.maxOutputTokens } : {}),
      ...(cfg.promptCachePrefix !== undefined ? { promptCachePrefix: cfg.promptCachePrefix } : {}),
      ...(cfg.wrapUpTurn !== undefined ? { wrapUpTurn: cfg.wrapUpTurn } : {}),
      ...(cfg.onToolEvent !== undefined ? { onToolEvent: cfg.onToolEvent } : {}),
      onAttempt: a => { receipts.push(cfg.receipts.record(model, a, ns, opts)); },
    });
  } catch (e) {
    if ((e as Error).name !== 'BudgetExceededError') throw e;
    const billed = receipts.flatMap(r => r.usage ? [r.usage] : []);
    const sum = (f: (u: (typeof billed)[number]) => number) => billed.reduce((s, u) => s + f(u), 0);
    const usage = { input: sum(u => u.input_uncached ?? u.input_total), output: sum(u => u.output_total), cache_read: sum(u => u.cache_read ?? 0), cache_write: sum(u => u.cache_write ?? 0) };
    return { text: '', stop_reason: 'budget', outcome: 'budget_not_run', error: (e as Error).message, usage, provider_input_tokens: sum(u => u.input_total),
      latency_ms: performance.now() - t0, turns: receipts.reduce((n, r) => Math.max(n, r.turn ?? 0), 0), usd: priceUsage(model, { ...usage, requests: receipts.length }), opened_source_ids: [] };
  }
  const { input, output, cache_read, cache_write } = run.usage;
  const base = classifyRun(run);
  const blmSubmission = cfg.structuredResult?.(run);
  const deliveryTrace = cfg.deliveryTrace?.(run);
  const text = run.stop === 'submitted' && blmSubmission ? blmSubmission.answer_prose : base.text;
  return {
    ...base, text, usage: { input, output, cache_read, cache_write }, provider_input_tokens: input + cache_read + cache_write,
    latency_ms: performance.now() - t0, turns: run.turns, usd: run.usd, opened_source_ids: cfg.opened(run), tool_calls: toolCalls(run),
    ...(run.timed_out ? { timed_out: true as const } : {}),
    ...(blmSubmission !== undefined ? { blm_submission: blmSubmission } : {}),
    ...(deliveryTrace !== undefined ? { delivery_trace: deliveryTrace } : {}),
  };
}

/** A run's tool calls by tool name: how many, and how many failed (an error, or a grep result that is ripgrep's error). */
export function toolCalls(run: Pick<AgentRun, 'tools'>): Record<string, { calls: number; failed: number }> {
  const out: Record<string, { calls: number; failed: number }> = {};
  for (const t of run.tools) {
    const c = out[t.name] ??= { calls: 0, failed: 0 };
    c.calls++;
    if (t.error !== undefined || (t.name === 'grep' && t.result.startsWith('grep error:'))) c.failed++;
  }
  return out;
}

// ─── The system ─────────────────────────────────────────────────────

export interface FileAgentOptions {
  /** Where namespace trees are written; default a fresh directory under the OS temp dir. */
  workDir?: string;
  maxTurns?: number;
  grepLimits?: GrepLimits;
  fetchImpl?: typeof fetch;
  /** Keyless mode: a scripted model per question replaces the provider. */
  scripted?: (q: PublicQuestion) => ScriptedModel;
  /** Reasoning effort on every loop call (default FILE_AGENT_EFFORT). */
  effort?: string;
}

type Tree = { root: string; files: Map<string, TreeFile>; users: number; stale: boolean };

export class FileAgentSystem implements AnsweringSystem {
  readonly name = 'baseline-file-agent';
  /** Limit events of every grep since construction, for the cell's receipt. */
  readonly limitEvents: GrepLimitEvent[] = [];
  private sessions = new Map<string, StoredSession[]>();
  private trees = new Map<string, Tree>();
  private builds = 0;
  private workDir: string;
  /** Every provider attempt's receipt (FileAgentReceipt), one per line. */
  readonly receiptsPath: string;
  private receipts: AttemptReceipts;

  constructor(private opts: FileAgentOptions = {}) {
    requireRipgrep();
    this.workDir = opts.workDir ?? mkdtempSync(join(tmpdir(), 'file-agent-'));
    this.receiptsPath = join(this.workDir, 'receipts.ndjson');
    this.receipts = new AttemptReceipts(this.receiptsPath, 'q1-file-agent');
  }

  async capabilities(): Promise<CapabilityRecord> {
    return {
      system: this.name, protocol: 1, versions: { package: 'in-repo', lock_sha256: null, image: null, vendor_benchmark_code: null, ripgrep: ripgrepVersion() },
      configs: { common: { model_roles: { agent: 'the reader of the cell' }, notes: 'Cat 40 loop over FsArm without write_file; uncapped ripgrep grep; turn cap 40' } },
      time: 'in-text', provenance: { status: 'exact', mechanism: 'one file per ingested session; files the agent read map back to their sessions evaluator-side' },
      delete: 'native', readiness: 'synchronous: a session is a file once ingested', namespace: 'directory tree per namespace', parallel_namespaces: true,
      retrieval_policies: { 'vendor-default': { supported: false }, 'fixed-evidence': { supported: false } },
      streaming: 'disabled', telemetry_off: [], agent_surface: { kind: 'native-agent' }, deviations_from_vendor_code: [],
      layout: 'YYYY/MM/DD/<opaque>.md; undated sessions take their batch date', max_turns: this.opts.maxTurns ?? FILE_AGENT_MAX_TURNS, effort: this.opts.effort ?? FILE_AGENT_EFFORT,
      grep: { engine: 'ripgrep (Rust regex, linear time)', default_max_results: null, line_truncation: null, limits: this.opts.grepLimits ?? DEFAULT_GREP_LIMITS },
    };
  }

  private invalidate(ns: string) {
    const t = this.trees.get(ns);
    if (!t) return;
    this.trees.delete(ns);
    t.stale = true;
    if (!t.users) rmSync(t.root, { recursive: true, force: true });
  }

  /** Runs fn on the namespace's current tree; a write that lands meanwhile builds a new tree, and this one is removed once no grep holds it. */
  private async holding<T>(ns: string, fn: (t: Tree) => Promise<T>): Promise<T> {
    const t = this.tree(ns);
    t.users++;
    try { return await fn(t); } finally {
      t.users--;
      if (t.stale && !t.users) rmSync(t.root, { recursive: true, force: true });
    }
  }

  async reset(ns: string) { this.sessions.delete(ns); this.invalidate(ns); }

  async ingestSession(ns: string, s: SessionInput, event_time: string | null): Promise<IngestResult> {
    const list = (this.sessions.get(ns) ?? []).filter(x => x.source_id !== s.source_id);
    this.sessions.set(ns, [...list, { source_id: s.source_id, event_time, turns: s.turns }]);
    this.invalidate(ns);
    return { items_created: 1, warnings: [], errors: [], completeness: 'known' };
  }

  async finishIngest(): Promise<FinishResult> { return { ready: true, waited_ms: 0, completeness: 'known' }; }

  async retrieve(): Promise<RetrieveResult> { throw new SystemError('unsupported', 'the file agent answers whole questions; it has no passive retrieval', 501); }

  async deleteSource(ns: string, src: string): Promise<DeleteResult> {
    const list = this.sessions.get(ns) ?? [];
    this.sessions.set(ns, list.filter(x => x.source_id !== src));
    this.invalidate(ns);
    return { status: list.some(x => x.source_id === src) ? 'deleted' : 'partial', receipt: {} };
  }

  /** The namespace's tree on disk, written once until the namespace changes, each build in its own directory. */
  tree(ns: string): Tree {
    const hit = this.trees.get(ns);
    if (hit) return hit;
    const root = join(this.workDir, ns, String(++this.builds));
    mkdirSync(root, { recursive: true });
    const files = layoutSessions(ns, this.sessions.get(ns) ?? []);
    for (const [path, f] of files) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), f.content);
    }
    const t: Tree = { root, files, users: 0, stale: false };
    this.trees.set(ns, t);
    return t;
  }

  /**
   * The cost-and-speed write-to-queryable poll for the file agent: a deterministic grep for `passage` (a fixed string)
   * over the namespace's tree through the agent's own grep tool, with no model call; the source ids of the matching files.
   * Grep matches line by line, so a passage that spans lines is searched by its first line. A grep error or cancellation
   * throws, so the poll is recorded as errored.
   */
  async grepSources(ns: string, passage: string): Promise<string[]> {
    return this.holding(ns, async ({ root, files }) => {
      const line = passage.split('\n').find(l => l.trim()) ?? passage;
      const out = await ripgrep(root, this.opts.grepLimits ?? DEFAULT_GREP_LIMITS, e => { this.limitEvents.push(e); })({ pattern: line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), path: '.', ignore_case: false, max_results: null, files_only: true });
      if (/^grep (error|cancelled)/.test(out)) throw new Error(out.slice(0, 200));
      if (out === 'No matches.') return [];
      return [...new Set(out.split('\n').filter(Boolean).flatMap(p => { const src = files.get(cleanPath(p))?.source_id; return src ? [src] : []; }))];
    });
  }

  async answer(ns: string, q: PublicQuestion, opts: AnswerOptions): Promise<AgentAnswer> {
    const { root, files } = this.tree(ns);
    const store = new FileStore(new Map([...files].map(([p, f]) => [p, f.content])));
    let spawnErrors = 0;
    const arm = new FsArm('file-agent', store, { grep: ripgrep(root, this.opts.grepLimits ?? DEFAULT_GREP_LIMITS, e => { this.limitEvents.push(e); if (e.kind === 'spawn_error') spawnErrors++; }), write: false });
    const answer = await answerWithArm(ns, q, opts, {
      arm, system: FILE_AGENT_SYSTEM, maxTurns: this.opts.maxTurns ?? FILE_AGENT_MAX_TURNS, effort: this.opts.effort ?? FILE_AGENT_EFFORT,
      fetchImpl: this.opts.fetchImpl ?? proxiedFetch(), scripted: this.opts.scripted?.(q), receipts: this.receipts,
      opened: run => {
        const opened: string[] = [];
        for (const t of run.tools) {
          if (t.name !== 'read_file' || t.error) continue;
          const p = cleanPath(t.args.path);
          const src = (files.get(p) ?? files.get(`${p}.md`))?.source_id;
          if (src && !opened.includes(src)) opened.push(src);
        }
        return opened;
      },
    });
    return spawnErrors && answer.outcome !== 'budget_not_run'
      ? { ...answer, outcome: 'harness_invalid', error: `ripgrep could not run on ${spawnErrors} grep call(s), so the agent's search was broken` }
      : answer;
  }

  async close() {
    for (const ns of [...this.trees.keys()]) this.invalidate(ns);
    if (!this.opts.workDir) rmSync(this.workDir, { recursive: true, force: true });
  }
}
