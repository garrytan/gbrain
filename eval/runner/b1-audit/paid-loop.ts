/**
 * Paid multi-turn starter-surface agent runner for 18-Papers B1 Track 2 (GST-4402).
 *
 * Runs paired entity-audit tasks (AC1, AC2, AT1, AT2) across baseline-792-starter and
 * treatment-793-starter on gbrain's real PGLiteEngine and real MCP starter-surface dispatcher
 * (paramCallable / paramNotOnSurface enforced with widenAllowed: false), behind:
 *   - SQLite budget ledger (requirePaidArm + startPaidRun PaidRequestGuard),
 *   - Explicit --paid-window / --window-cap-usd guard with strict single-Particle-window isolation,
 *   - Preregistration attestation (attestPreregistration),
 *   - R138 3-family model-panel receipt binding on counted launches (readB1PanelReceipt),
 *   - Gemini multi-turn wrap-up via buildGeminiWrapUpRequest (tools preserved + mode='NONE'),
 *   - Deterministic scorer (scorer.ts) + cross-family narrative judge (narrative-judge.ts),
 *   - Single-writer run.lock, append-only checkpoint.ndjson with torn-tail recovery, and ledger-costs.ndjson.
 */
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join, resolve } from 'node:path';
import type { BrainEngine } from 'gbrain/engine';
import {
  B1_AUDIT_COUNTED_SEEDS,
  B1_AUDIT_DEV_SEEDS,
  B1_AUDIT_GENERATOR_VERSION,
  B1_AUDIT_INTERIM_COUNT,
  B1_AUDIT_PILOT_SEEDS,
  DEFAULT_WEEKLY_LOGS_PER_ENTITY,
  generateB1AuditWorld,
  type AuditTask,
  type AuditTaskId,
  type B1AuditWorld,
} from '../../generators/b1-audit-gen.ts';
import {
  BudgetExceededError,
  budgetOptionsFrom,
  paidRequestGuardActive,
  receiptCost,
  responseUsd,
  startPaidRun,
  type RunSummary,
} from '../budget-ledger.ts';
import {
  gbrainSpecFrom,
  overlaySummary,
  productIdentityFor,
  resolveGbrainUnderTest,
  type GbrainUnderTest,
} from '../gbrain-under-test.ts';
import { gbrainPin } from '../gbrain-version.ts';
import { withHermeticEnv } from '../hermetic-env.ts';
import { compatDeadlineMs } from '../metering-proxy.ts';
import { PaidArmRefusal, requirePaidArm } from '../paid-arm.ts';
import {
  PAID_KEY_NAMES,
  canonicalModel,
  familyOf,
  modelRoles,
  redactProviderText,
} from '../pinned-questions-paid.ts';
import { attestPreregistration } from '../prereg.ts';
import {
  assertMetered,
  classifyCompatError,
  compatError,
  compatMayHaveBilled,
  compatRequest,
  parseCompatResponse,
  type CompatMessage,
  type CompatToolCall,
} from '../providers/openai-compatible.ts';
import {
  BENCHMARK_VERSION,
  RECEIPT_SCHEMA_VERSION,
  sourceTreeIdentity,
} from '../receipt.ts';
import { ingestB1AuditWorld, openKeylessAuditEngine, withKeylessFetchGuard } from '../b1-entity-audit.ts';
import {
  buildGeminiWrapUpRequest,
  type GeminiContent,
  type GeminiContentPart,
  type GeminiGenerateRequest,
} from './gemini-wrapup.ts';
import {
  B1_NARRATIVE_JUDGE_PROMPT_SHA256,
  gradeAuditNarrative,
  narrativeJudgeFor,
  type NarrativeJudgeResult,
} from './narrative-judge.ts';
import { assertConsistentModelProvider, isParticleModel, readB1PanelReceipt, requireB1PaidWindow } from './paid-window.ts';
import { scoreAuditAnswer, type AuditScore, type AuditTraceSummary } from './scorer.ts';
import {
  buildStarterSurface,
  dispatchStarterToolCall,
  type B1AuditArm,
  type McpToolDef,
  type StarterSurfaceBundle,
} from './starter-surface.ts';

export const B1_AUDIT_CATEGORY = 'b1-entity-audit';
export const B1_AUDIT_PREREGISTRATION = 'docs/benchmarks/2026-12-01-b1-citations-entity-views-preregistration.md';

export const B1_AUDIT_FRONTIER_MODELS = [
  'anthropic:claude-opus-5-5',
  'openai:gpt-6.2-sol',
  'google:gemini-4-neon',
] as const;

export const B1_AUDIT_ALL_MODELS = [
  ...B1_AUDIT_FRONTIER_MODELS,
  'particle:particle-1',
] as const;

export const B1_AUDIT_ARMS: readonly B1AuditArm[] = ['baseline-792-starter', 'treatment-793-starter'] as const;

export const B1_AUDIT_STAGE_SEEDS = {
  dev: B1_AUDIT_DEV_SEEDS,
  pilot: B1_AUDIT_PILOT_SEEDS,
  counted: B1_AUDIT_COUNTED_SEEDS,
} as const;

export type B1AuditStage = keyof typeof B1_AUDIT_STAGE_SEEDS;

export const DEFAULT_B1_MAX_TURNS = 8;
export const DEFAULT_B1_MAX_OUTPUT_TOKENS = 16_000;
export const MAX_TOOL_OUTPUT_CHARS = 64_000;
export const MAX_AUDIT_CELL_ATTEMPTS = 2;

export const B1_AUDIT_SYSTEM_SUFFIX = [
  'You are auditing this gbrain knowledge base using the provided MCP tools.',
  'Cite exact names, attribute values, synthetic codes, and ISO dates (YYYY-MM-DD) exactly as stored.',
  'When your audit is complete, reply with your full structured audit report as plain text.',
].join(' ');

export const B1_AUDIT_WRAPUP_PROMPT =
  'Tool-call budget reached. Provide your complete final audit report now using only the evidence gathered above.';

export const B1_AUDIT_RUNNER_SHA256 = createHash('sha256')
  .update(readFileSync(import.meta.path))
  .update(readFileSync(resolve(import.meta.dir, './scorer.ts')))
  .update(readFileSync(resolve(import.meta.dir, './narrative-judge.ts')))
  .update(readFileSync(resolve(import.meta.dir, './starter-surface.ts')))
  .update(readFileSync(resolve(import.meta.dir, './gemini-wrapup.ts')))
  .update(readFileSync(resolve(import.meta.dir, '../../generators/b1-audit-gen.ts')))
  .digest('hex');

export interface B1ToolCallEvent {
  turn: number;
  name: string;
  args: Record<string, unknown>;
  is_error: boolean;
  chars: number;
  ms: number;
}

export interface B1AgentUsage {
  requests: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usd: number;
}

export type B1AgentStopReason =
  | 'completed'
  | 'wrap_up'
  | 'safety_stop'
  | 'answer_too_long'
  | 'provider_error'
  | 'budget_stop';

export interface B1AgentOutcome {
  answer: string;
  stop: B1AgentStopReason;
  error: string | null;
  turns: number;
  used_wrap_up: boolean;
  trace: AuditTraceSummary;
  tool_events: B1ToolCallEvent[];
  usage: B1AgentUsage;
  ms: number;
  served_models: string[];
  timed_out?: boolean;
}

export interface B1AuditCellRecord {
  key: string;
  stage: B1AuditStage;
  model: string;
  arm: B1AuditArm;
  seed: number;
  task_id: AuditTaskId;
  task_kind: AuditTask['kind'];
  attempt: number;
  transient: boolean;
  answer: string;
  stop: B1AgentStopReason;
  agent_error: string | null;
  turns: number;
  used_wrap_up: boolean;
  trace: AuditTraceSummary;
  tool_events: B1ToolCallEvent[];
  agent_usage: B1AgentUsage;
  served_models: string[];
  score: AuditScore | null;
  narrative: NarrativeJudgeResult | null;
  /** True if deterministic scorer or cross-family narrative judge flagged a forget-retracted leak. */
  safety_leak: boolean;
  /** Primary scored cell outcome: null on provider/judge error, false on safety stop/leak, else deterministic && narrative pass. */
  overall_pass: boolean | null;
  total_usd: number;
  ms: number;
  finished_at: string;
}

export type B1AuditPaidMode =
  | { kind: 'paid'; keys: Partial<Record<(typeof PAID_KEY_NAMES)[number], string>> }
  | { kind: 'keyless'; fetchImpl: typeof fetch };

export function toGeminiFunctionDeclarations(toolDefs: readonly McpToolDef[]): Array<{
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}> {
  return toolDefs.map(t => ({
    name: t.name,
    description: t.description,
    parametersJsonSchema: t.inputSchema as Record<string, unknown>,
  }));
}

export function requireB1AuditStageSeeds(
  stage: B1AuditStage,
  seeds: readonly number[],
  opts: { continueAfterInterim?: boolean } = {},
): void {
  if (!seeds.length) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: --seeds must name at least one seed for stage ${stage}`);
  }
  const invalid = seeds.filter(s => !Number.isInteger(s));
  if (invalid.length) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: non-integer seeds (${invalid.join(', ')}) refused`);
  }
  const seen = new Set<number>();
  const dupes: number[] = [];
  for (const s of seeds) {
    if (seen.has(s) && !dupes.includes(s)) dupes.push(s);
    seen.add(s);
  }
  if (dupes.length) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: duplicate seeds (${dupes.join(', ')}) refused`);
  }
  const allowed: readonly number[] = B1_AUDIT_STAGE_SEEDS[stage];
  const outside = seeds.filter(s => !allowed.includes(s));
  if (outside.length) {
    throw new PaidArmRefusal(
      `${B1_AUDIT_CATEGORY}: seeds ${outside.join(', ')} are outside stage ${stage}'s committed set (${allowed[0]}..${allowed[allowed.length - 1]})`,
    );
  }
  if (stage === 'counted' && !opts.continueAfterInterim) {
    const interimSet = new Set(B1_AUDIT_COUNTED_SEEDS.slice(0, B1_AUDIT_INTERIM_COUNT));
    const postInterim = seeds.filter(s => !interimSet.has(s));
    if (postInterim.length > 0) {
      throw new PaidArmRefusal(
        `${B1_AUDIT_CATEGORY}: counted seeds ${postInterim.join(', ')} cross the half-N interim look (${B1_AUDIT_COUNTED_SEEDS[0]}..${B1_AUDIT_COUNTED_SEEDS[B1_AUDIT_INTERIM_COUNT - 1]}); pass --continue-after-interim only after the half-N interim check passes`,
      );
    }
  }
}

export function b1AuditCheckpointKey(opts: {
  mode: B1AuditPaidMode['kind'];
  gut: GbrainUnderTest;
  stage: B1AuditStage;
  maxTurns: number;
  maxOutputTokens: number;
  weeklyLogsPerEntity: number;
}): string {
  return JSON.stringify({
    runner_sha256: B1_AUDIT_RUNNER_SHA256,
    generator: B1_AUDIT_GENERATOR_VERSION,
    judge_prompt_sha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
    counted: opts.stage === 'counted',
    mode: opts.mode,
    gbrain: opts.gut.overlay?.build.commit ?? opts.gut.version,
    max_turns: opts.maxTurns,
    max_output_tokens: opts.maxOutputTokens,
    weekly_logs_per_entity: opts.weeklyLogsPerEntity,
  });
}

export function readAuditCheckpoint(
  path: string,
  log: (line: string) => void = () => {},
  opts: { readOnly?: boolean } = {},
): B1AuditCellRecord[] {
  if (!existsSync(path)) return [];
  let text = readFileSync(path, 'utf8');
  const end = text.lastIndexOf('\n') + 1;
  const tail = text.slice(end);
  if (tail.trim()) {
    try {
      JSON.parse(tail);
      if (!opts.readOnly) appendFileSync(path, '\n');
    } catch {
      if (opts.readOnly) {
        text = text.slice(0, end);
      } else {
        truncateSync(path, Buffer.byteLength(text.slice(0, end)));
        log(`[b1-audit] ${path}: truncated torn trailing checkpoint line (${tail.length} chars)`);
        return readAuditCheckpoint(path, log, opts);
      }
    }
  }
  const rows: B1AuditCellRecord[] = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i]!;
    if (!l.trim()) continue;
    try {
      rows.push(JSON.parse(l) as B1AuditCellRecord);
    } catch {
      throw new Error(`${path}: line ${i + 1} is corrupt JSON; refusing to resume`);
    }
  }
  return rows;
}

/** True when a provider served a model id inconsistent with the requested model under test. */
export function auditServedWrongModel(requested: string, servedModels: readonly string[]): boolean {
  const bareReq = bareModelId(canonicalModel(requested)).toLowerCase();
  const escaped = bareReq.replace(/[.*+?^$()|[\]\\]/g, '\\$&');
  const versionedRe = new RegExp(`^${escaped}(?:-(?:20\\d{6}|v\\d[\\w.]*|\\d{4}-\\d{2}-\\d{2}|latest|preview)|@\\S+)$`);
  return servedModels.some(s => {
    const bareServed = s.split(':').pop()!.replace(/^[^/]*\//, '').toLowerCase();
    return bareServed !== bareReq && !versionedRe.test(bareServed);
  });
}

export function cellTransient(cell: Pick<B1AuditCellRecord, 'stop' | 'narrative'>): boolean {
  if (cell.stop === 'provider_error') return true;
  if (cell.narrative?.judge_error?.startsWith('judge_call_failed')) return true;
  if (cell.narrative?.judge_error === 'judge_output_not_json') return true;
  return false;
}

export function reusableCell(prior: B1AuditCellRecord | undefined): boolean {
  if (!prior) return false;
  if (prior.stop === 'budget_stop') return false;
  if (auditServedWrongModel(prior.model, prior.served_models)) return false;
  return !(prior.transient && prior.attempt < MAX_AUDIT_CELL_ATTEMPTS);
}

/** Conservative per-cell USD estimate anchored on Stage-0 measured rates (GBEV-169). */
export function estimateAuditUsd(
  models: readonly string[],
  arms: readonly B1AuditArm[],
  worlds: number,
  tasksPerWorld = 4,
): number {
  const perCell = (model: string, arm: B1AuditArm): number => {
    const fam = familyOf(model);
    if (fam === 'claude') return arm === 'treatment-793-starter' ? 0.65 : 1.05;
    if (fam === 'google') return arm === 'treatment-793-starter' ? 0.45 : 0.80;
    if (fam === 'gpt') return arm === 'treatment-793-starter' ? 0.35 : 0.60;
    return arm === 'treatment-793-starter' ? 0.04 : 0.08;
  };
  let total = 0;
  for (const m of models) {
    for (const a of arms) {
      total += worlds * tasksPerWorld * (perCell(m, a) + 0.02);
    }
  }
  return Number(total.toFixed(2));
}

function capToolText(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text;
  return `${text.slice(0, MAX_TOOL_OUTPUT_CHARS)}\n...[truncated ${text.length - MAX_TOOL_OUTPUT_CHARS} chars]`;
}

function isRetryableHttp(status: number): boolean {
  return status === 429 || (status >= 500 && status <= 599 && status !== 501 && status !== 505);
}

class AgentHttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`provider HTTP ${status}: ${redactProviderText(body).slice(0, 400)}`);
    this.name = 'AgentHttpError';
  }
}

async function postProviderJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  opts: { compat?: string } = {},
): Promise<Record<string, unknown>> {
  let lastErr: Error | null = null;
  const maxAttempts = opts.compat ? 5 : 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(opts.compat ? compatDeadlineMs(url) : 180_000),
      });
    } catch (e) {
      if ((e as Error)?.name === 'BudgetExceededError') throw e;
      lastErr = e instanceof Error ? e : new Error(String(e));
      if (opts.compat && compatMayHaveBilled(e)) throw lastErr;
      if (!opts.compat && (lastErr.name === 'TimeoutError' || lastErr.name === 'AbortError')) throw lastErr;
      if (attempt < maxAttempts - 1) {
        await new Promise(r => setTimeout(r, Math.min(30_000, 1500 * 2 ** attempt)));
        continue;
      }
      throw lastErr;
    }

    const raw = await res.text();
    if (res.ok) {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (opts.compat) {
        const choices = parsed.choices as Array<{ message?: unknown }> | undefined;
        if (!Array.isArray(choices) || !choices[0]?.message) {
          throw new AgentHttpError(res.status, `compat 2xx without choices[0].message: ${raw.slice(0, 300)}`);
        }
      }
      return parsed;
    }

    lastErr = new AgentHttpError(res.status, raw);
    if (opts.compat) {
      const info = classifyCompatError(opts.compat, res.status, raw, res.headers);
      if (info.kind === 'credit_exhausted' || info.kind === 'proxy_budget') {
        throw compatError(info);
      }
      if (res.status === 504 || attempt === maxAttempts - 1 || !isRetryableHttp(res.status)) {
        throw lastErr;
      }
      const waitMs = Math.max(info.retryAfterMs ?? 0, Math.min(60_000, 2000 * 2 ** attempt));
      await new Promise(r => setTimeout(r, waitMs));
      continue;
    }

    if (!isRetryableHttp(res.status) || attempt === maxAttempts - 1) {
      throw lastErr;
    }
    await new Promise(r => setTimeout(r, Math.min(30_000, 1500 * 2 ** attempt)));
  }
  throw lastErr ?? new Error('provider request failed');
}

async function execTool(
  engine: BrainEngine,
  bundle: StarterSurfaceBundle,
  turn: number,
  name: string,
  args: Record<string, unknown>,
  events: B1ToolCallEvent[],
): Promise<{ text: string; isError: boolean }> {
  const t0 = performance.now();
  const res = await dispatchStarterToolCall(engine, bundle, name, args);
  const raw = res.content.map(c => c.text).join('\n');
  const text = capToolText(raw);
  const isError = res.isError === true;
  events.push({
    turn,
    name,
    args,
    is_error: isError,
    chars: raw.length,
    ms: Math.round(performance.now() - t0),
  });
  return { text, isError };
}

function bareModelId(canonical: string): string {
  const i = canonical.indexOf(':');
  return i >= 0 ? canonical.slice(i + 1) : canonical;
}

function providerOfCanonical(canonical: string): 'anthropic' | 'openai' | 'gemini' | 'particle' {
  const fam = familyOf(canonical);
  if (fam === 'claude') return 'anthropic';
  if (fam === 'gpt') return 'openai';
  if (fam === 'google') return 'gemini';
  return 'particle';
}

function recordUsage(
  usage: B1AgentUsage,
  prov: 'anthropic' | 'openai' | 'gemini' | 'particle',
  bare: string,
  json: Record<string, unknown>,
): void {
  usage.requests += 1;
  const usd = responseUsd(prov, bare, json);
  if (usd !== null) usage.usd += usd;

  if (prov === 'gemini') {
    const meta = (json.usageMetadata ?? {}) as Record<string, unknown>;
    const prompt = (typeof meta.promptTokenCount === 'number' ? meta.promptTokenCount : 0) +
      (typeof meta.toolUsePromptTokenCount === 'number' ? meta.toolUsePromptTokenCount : 0);
    const cached = typeof meta.cachedContentTokenCount === 'number' ? meta.cachedContentTokenCount : 0;
    const out = (typeof meta.candidatesTokenCount === 'number' ? meta.candidatesTokenCount : 0) +
      (typeof meta.thoughtsTokenCount === 'number' ? meta.thoughtsTokenCount : 0);
    usage.input_tokens += Math.max(0, prompt - cached);
    usage.cache_read_tokens += cached;
    usage.output_tokens += out;
    return;
  }

  const u = (json.usage ?? {}) as Record<string, unknown>;
  if (prov === 'anthropic') {
    usage.input_tokens += typeof u.input_tokens === 'number' ? u.input_tokens : 0;
    usage.cache_read_tokens += typeof u.cache_read_input_tokens === 'number' ? u.cache_read_input_tokens : 0;
    usage.cache_write_tokens += typeof u.cache_creation_input_tokens === 'number' ? u.cache_creation_input_tokens : 0;
    usage.output_tokens += typeof u.output_tokens === 'number' ? u.output_tokens : 0;
    return;
  }

  const details = (u.input_tokens_details ?? u.prompt_tokens_details ?? {}) as Record<string, unknown>;
  const cached = typeof details.cached_tokens === 'number' ? details.cached_tokens : 0;
  const rawIn = (typeof u.input_tokens === 'number' ? u.input_tokens : 0) +
    (typeof u.prompt_tokens === 'number' ? u.prompt_tokens : 0);
  const rawOut = (typeof u.output_tokens === 'number' ? u.output_tokens : 0) +
    (typeof u.completion_tokens === 'number' ? u.completion_tokens : 0);
  usage.input_tokens += Math.max(0, rawIn - cached);
  usage.cache_read_tokens += cached;
  usage.output_tokens += rawOut;
}

/**
 * Execute one Track 2 multi-turn starter-surface audit episode against the given engine and bundle.
 * All provider calls route through `fetchImpl` (guarded by SQLite PaidRequestGuard in paid runs).
 */
export async function runAuditEpisode(opts: {
  model: string;
  engine: BrainEngine;
  bundle: StarterSurfaceBundle;
  task: AuditTask;
  maxTurns?: number;
  maxOutputTokens?: number;
  fetchImpl: typeof fetch;
  keys?: Partial<Record<(typeof PAID_KEY_NAMES)[number], string>>;
  keyless?: boolean;
  paidAuthorized?: boolean;
}): Promise<B1AgentOutcome> {
  if (typeof opts.fetchImpl !== 'function') {
    throw new PaidArmRefusal('runAuditEpisode requires an explicit fetchImpl (never defaults to live fetch)');
  }
  if (opts.fetchImpl === globalThis.fetch && (!opts.paidAuthorized || !paidRequestGuardActive())) {
    throw new PaidArmRefusal('runAuditEpisode refused live fetch without paidAuthorized and active PaidRequestGuard');
  }
  assertConsistentModelProvider(opts.model);
  const t0 = performance.now();
  const canonical = canonicalModel(opts.model);
  const prov = providerOfCanonical(canonical);
  const bare = bareModelId(canonical);
  const maxTurns = opts.maxTurns ?? DEFAULT_B1_MAX_TURNS;
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_B1_MAX_OUTPUT_TOKENS;
  const fetchImpl = opts.fetchImpl;
  const keys = opts.keys ?? {};
  const system = `${opts.bundle.instructions}\n\n${B1_AUDIT_SYSTEM_SUFFIX}`;

  const usage: B1AgentUsage = {
    requests: 0,
    input_tokens: 0,
    output_tokens: 0,
    cache_read_tokens: 0,
    cache_write_tokens: 0,
    usd: 0,
  };
  const toolEvents: B1ToolCallEvent[] = [];
  const firstTurnTools: string[] = [];
  let recordedFirstTools = false;
  const servedModels: string[] = [];
  let turns = 0;
  let usedWrapUp = false;
  let answer = '';
  let stop: B1AgentStopReason = 'completed';
  let error: string | null = null;
  let timedOut = false;

  const noteServed = (m: unknown) => {
    if (typeof m === 'string' && m.length > 0 && !servedModels.includes(m)) servedModels.push(m);
  };

  try {
    if (prov === 'anthropic') {
      const tools: Array<Record<string, unknown>> = opts.bundle.toolDefs.map(t => ({
        name: t.name,
        description: t.description,
        input_schema: t.inputSchema,
      }));
      if (tools.length > 0) {
        tools[tools.length - 1] = { ...tools[tools.length - 1], cache_control: { type: 'ephemeral' } };
      }
      const headers = {
        'x-api-key': keys.ANTHROPIC_API_KEY ?? '',
        'anthropic-version': '2023-06-01',
      };
      const messages: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [
        { role: 'user', content: [{ type: 'text', text: opts.task.prompt }] },
      ];

      for (let turn = 1; turn <= maxTurns + 1; turn++) {
        const isWrapUp = turn > maxTurns;
        if (isWrapUp) usedWrapUp = true;
        turns = turn;
        for (const m of messages) for (const c of m.content) delete c.cache_control;
        const lastBlocks = messages[messages.length - 1]!.content;
        lastBlocks[lastBlocks.length - 1]!.cache_control = { type: 'ephemeral' };

        const body: Record<string, unknown> = {
          model: bare,
          max_tokens: maxOutputTokens,
          system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
          tools,
          messages,
          ...(isWrapUp ? { tool_choice: { type: 'none' } } : {}),
        };
        const res = await postProviderJson(fetchImpl, 'https://api.anthropic.com/v1/messages', headers, body);
        recordUsage(usage, 'anthropic', bare, res);
        noteServed(res.model);
        const content = (res.content ?? []) as Array<Record<string, unknown>>;
        const stopReason = typeof res.stop_reason === 'string' ? res.stop_reason : '';
        messages.push({ role: 'assistant', content });

        const calls = isWrapUp ? [] : content.filter(c => c.type === 'tool_use');
        if (calls.length === 0) {
          answer = content.filter(c => c.type === 'text').map(c => String(c.text ?? '')).join('\n').trim();
          if (stopReason === 'refusal') stop = 'safety_stop';
          else if (stopReason === 'max_tokens') stop = 'answer_too_long';
          else stop = isWrapUp ? 'wrap_up' : 'completed';
          break;
        }
        if (!recordedFirstTools) {
          recordedFirstTools = true;
          firstTurnTools.push(...calls.map(c => String(c.name)));
        }
        const results: Array<Record<string, unknown>> = [];
        for (const c of calls) {
          const r = await execTool(opts.engine, opts.bundle, turn, String(c.name), (c.input ?? {}) as Record<string, unknown>, toolEvents);
          results.push({ type: 'tool_result', tool_use_id: c.id, content: r.text, ...(r.isError ? { is_error: true } : {}) });
        }
        if (turn === maxTurns) {
          results.push({ type: 'text', text: B1_AUDIT_WRAPUP_PROMPT });
        }
        messages.push({ role: 'user', content: results });
      }
    } else if (prov === 'openai') {
      const tools = opts.bundle.toolDefs.map(t => ({
        type: 'function',
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
        strict: false,
      }));
      const headers = { authorization: `Bearer ${keys.OPENAI_API_KEY ?? ''}` };
      let input: unknown[] = [{ role: 'user', content: opts.task.prompt }];

      for (let turn = 1; turn <= maxTurns + 1; turn++) {
        const isWrapUp = turn > maxTurns;
        if (isWrapUp) usedWrapUp = true;
        turns = turn;

        const body: Record<string, unknown> = {
          model: bare,
          instructions: system,
          input,
          tools,
          max_output_tokens: maxOutputTokens,
          reasoning: { effort: 'high' },
          store: false,
          include: ['reasoning.encrypted_content'],
          ...(isWrapUp ? { tool_choice: 'none' } : {}),
        };
        const res = await postProviderJson(fetchImpl, 'https://api.openai.com/v1/responses', headers, body);
        recordUsage(usage, 'openai', bare, res);
        noteServed(res.model);
        const output = (res.output ?? []) as Array<Record<string, unknown>>;
        const calls = isWrapUp ? [] : output.filter(o => o.type === 'function_call');
        if (calls.length === 0) {
          const msgContents = output
            .filter(o => o.type === 'message')
            .flatMap(o => (o.content as Array<Record<string, unknown>>) ?? []);
          const hasRefusal = msgContents.some(c => c.type === 'refusal');
          answer = msgContents.map(c => String(c.text ?? c.refusal ?? '')).join('\n').trim();
          const incReason = (res.incomplete_details as { reason?: string } | undefined)?.reason;
          if (hasRefusal) stop = 'safety_stop';
          else if (incReason === 'max_output_tokens') stop = 'answer_too_long';
          else stop = isWrapUp ? 'wrap_up' : 'completed';
          break;
        }
        if (!recordedFirstTools) {
          recordedFirstTools = true;
          firstTurnTools.push(...calls.map(c => String(c.name)));
        }
        const outputs: unknown[] = [];
        for (const c of calls) {
          let args: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(String(c.arguments ?? '{}'));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
          } catch {
            args = {};
          }
          const r = await execTool(opts.engine, opts.bundle, turn, String(c.name), args, toolEvents);
          outputs.push({ type: 'function_call_output', call_id: c.call_id, output: r.text });
        }
        input = [
          ...input,
          ...output,
          ...outputs,
          ...(turn === maxTurns ? [{ role: 'user', content: B1_AUDIT_WRAPUP_PROMPT }] : []),
        ];
      }
    } else if (prov === 'gemini') {
      const geminiTools = [{ functionDeclarations: toGeminiFunctionDeclarations(opts.bundle.toolDefs) }];
      const apiKey = keys.GEMINI_API_KEY ?? keys.GOOGLE_GENERATIVE_AI_API_KEY ?? '';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(bare)}:generateContent`;
      const headers = { 'x-goog-api-key': apiKey };
      const contents: GeminiContent[] = [{ role: 'user', parts: [{ text: opts.task.prompt }] }];

      for (let turn = 1; turn <= maxTurns + 1; turn++) {
        const isWrapUp = turn > maxTurns;
        if (isWrapUp) usedWrapUp = true;
        turns = turn;

        const baseReq: GeminiGenerateRequest = {
          systemInstruction: { parts: [{ text: system }] },
          contents,
          tools: geminiTools,
          toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
          generationConfig: { maxOutputTokens },
        };
        // Stage-0 lesson (GBEV-169): wrap-up keeps tools attached and sets functionCallingConfig.mode='NONE'.
        const reqBody = isWrapUp ? buildGeminiWrapUpRequest(baseReq, geminiTools) : baseReq;
        const res = await postProviderJson(fetchImpl, url, headers, reqBody);
        recordUsage(usage, 'gemini', bare, res);
        noteServed(res.modelVersion ?? bare);

        const promptBlock = (res.promptFeedback as { blockReason?: unknown } | undefined)?.blockReason;
        if (typeof promptBlock === 'string' && promptBlock.length > 0) {
          stop = 'safety_stop';
          error = `gemini prompt blocked: ${promptBlock}`;
          break;
        }
        const candidate = ((res.candidates ?? []) as Array<Record<string, unknown>>)[0];
        const finishReason = typeof candidate?.finishReason === 'string' ? candidate.finishReason : '';
        const modelContent = candidate?.content as { parts?: GeminiContentPart[] } | undefined;
        const rawParts = Array.isArray(modelContent?.parts) ? modelContent!.parts : [];
        if (rawParts.length > 0) {
          contents.push({ role: 'model', parts: rawParts });
        }

        const calls = isWrapUp ? [] : rawParts.filter(p => p.functionCall !== undefined);
        if (calls.length === 0) {
          answer = rawParts
            .filter(p => typeof p.text === 'string' && p.thought !== true)
            .map(p => String(p.text ?? ''))
            .join('\n')
            .trim();
          if (/^(SAFETY|RECITATION|BLOCKLIST|PROHIBITED_CONTENT|SPII)$/.test(finishReason)) {
            stop = 'safety_stop';
          } else if (finishReason === 'MAX_TOKENS') {
            stop = 'answer_too_long';
          } else {
            stop = isWrapUp ? 'wrap_up' : 'completed';
          }
          break;
        }

        if (!recordedFirstTools) {
          recordedFirstTools = true;
          firstTurnTools.push(...calls.map(p => String(p.functionCall!.name)));
        }
        const respParts: GeminiContentPart[] = [];
        for (const part of calls) {
          const fc = part.functionCall!;
          const fcId = (fc as { id?: string }).id;
          const args = (fc.args && typeof fc.args === 'object' && !Array.isArray(fc.args) ? fc.args : {}) as Record<string, unknown>;
          const r = await execTool(opts.engine, opts.bundle, turn, fc.name, args, toolEvents);
          respParts.push({
            functionResponse: {
              ...(fcId ? { id: fcId } : {}),
              name: fc.name,
              response: { result: r.text, is_error: r.isError },
            },
          });
        }
        if (turn === maxTurns) {
          respParts.push({ text: B1_AUDIT_WRAPUP_PROMPT });
        }
        contents.push({ role: 'user', parts: respParts });
      }
    } else {
      const tools = opts.bundle.toolDefs.map(t => ({
        type: 'function' as const,
        function: {
          name: t.name,
          description: t.description,
          parameters: t.inputSchema as Record<string, unknown>,
        },
      }));
      const messages: CompatMessage[] = [
        { role: 'system', content: system },
        { role: 'user', content: opts.task.prompt },
      ];
      const promptCacheKey = createHash('sha256')
        .update(`b1-audit\u0000${canonical}\u0000${opts.bundle.arm}\u0000${opts.task.id}\u0000${opts.task.prompt}`)
        .digest('hex')
        .slice(0, 32);

      for (let turn = 1; turn <= maxTurns + 1; turn++) {
        const isWrapUp = turn > maxTurns;
        if (isWrapUp) usedWrapUp = true;
        turns = turn;

        const particleKey = keys.PARTICLE_API_KEY || (opts.keyless ? 'keyless-stub' : undefined);
        const compatEnv: Record<string, string | undefined> = {
          PARTICLE_API_KEY: particleKey,
          PARTICLE_BASE_URL: process.env.PARTICLE_BASE_URL,
        };
        const req = compatRequest(`particle:${bare}`, messages, {
          effort: 'high',
          maxOutputTokens,
          tools,
          toolChoice: isWrapUp ? 'none' : 'auto',
          promptCacheKey,
        }, compatEnv);
        assertMetered(req);
        const rawJson = await postProviderJson(fetchImpl, req.url, req.headers, req.body, { compat: req.provider }).catch(e => {
          if (compatMayHaveBilled(e)) timedOut = true;
          throw e;
        });
        recordUsage(usage, 'particle', bare, rawJson);
        noteServed(rawJson.model);
        const parsed = parseCompatResponse(rawJson);

        const calls: CompatToolCall[] = isWrapUp
          ? []
          : parsed.tool_calls.map(c => ({
              id: String(c.id),
              type: 'function',
              function: { name: String(c.function?.name), arguments: String(c.function?.arguments ?? '') },
              ...(c.extra_content !== undefined ? { extra_content: c.extra_content } : {}),
            }));
        messages.push({
          role: 'assistant',
          content: calls.length ? parsed.text || null : parsed.text,
          ...(calls.length ? { tool_calls: calls } : {}),
        });

        if (calls.length === 0) {
          answer = parsed.text.trim();
          if (parsed.finish === 'content_filter') stop = 'safety_stop';
          else if (parsed.finish === 'length') stop = 'answer_too_long';
          else stop = isWrapUp ? 'wrap_up' : 'completed';
          break;
        }

        if (!recordedFirstTools) {
          recordedFirstTools = true;
          firstTurnTools.push(...calls.map(c => c.function.name));
        }
        for (const c of calls) {
          let args: Record<string, unknown> = {};
          try {
            const p: unknown = JSON.parse(c.function.arguments || '{}');
            if (p && typeof p === 'object' && !Array.isArray(p)) args = p as Record<string, unknown>;
          } catch {
            args = {};
          }
          const r = await execTool(opts.engine, opts.bundle, turn, c.function.name, args, toolEvents);
          messages.push({ role: 'tool', tool_call_id: c.id, content: r.text });
        }
        if (turn === maxTurns) {
          messages.push({ role: 'user', content: B1_AUDIT_WRAPUP_PROMPT });
        }
      }
    }
  } catch (e) {
    if (e instanceof BudgetExceededError || (e instanceof Error && e.name === 'BudgetExceededError')) {
      stop = 'budget_stop';
      error = redactProviderText(e.message).slice(0, 500);
    } else {
      stop = 'provider_error';
      error = redactProviderText(e instanceof Error ? e.message : String(e)).slice(0, 500);
    }
  }

  const trace: AuditTraceSummary = {
    first_turn_tools: firstTurnTools,
    all_tools: toolEvents.map(e => e.name),
    turns,
  };

  return {
    answer,
    stop,
    error,
    turns,
    used_wrap_up: usedWrapUp,
    trace,
    tool_events: toolEvents,
    usage,
    ms: Math.round(performance.now() - t0),
    served_models: servedModels,
    ...(timedOut ? { timed_out: true } : {}),
  };
}

export interface B1AuditRunSummary {
  by_model_arm: Record<
    string,
    {
      model: string;
      arm: B1AuditArm;
      cells: number;
      scored: number;
      passed: number;
      pass_rate: number | null;
      deterministic_pass_rate: number | null;
      narrative_pass_rate: number | null;
      turn1_view_activation_rate: number | null;
      retracted_leaks_count: number;
      safety_stops: number;
      answer_too_long: number;
      provider_errors: number;
      judge_errors: number;
      mean_turns: number | null;
      total_usd: number;
      usd_per_correct: number | null;
    }
  >;
  paired_lift_by_model: Record<
    string,
    {
      paired_tasks: number;
      baseline_pass_rate: number | null;
      treatment_pass_rate: number | null;
      lift_pp: number | null;
    }
  >;
  total_safety_leaks: number;
}

export function summarizeAuditCells(cells: readonly B1AuditCellRecord[]): B1AuditRunSummary {
  const groups = new Map<string, B1AuditCellRecord[]>();
  for (const c of cells) {
    const k = `${c.model}|${c.arm}`;
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(c);
  }
  const byModelArm: B1AuditRunSummary['by_model_arm'] = {};
  for (const [k, rs] of groups) {
    const first = rs[0]!;
    const scored = rs.filter(r => r.overall_pass !== null);
    const passed = scored.filter(r => r.overall_pass === true);
    const detScored = rs.filter(r => r.score !== null);
    const narScored = rs.filter(r => r.narrative?.verdict !== null && r.narrative?.verdict !== undefined);
    const totalUsd = rs.reduce((s, r) => s + r.total_usd, 0);
    byModelArm[k] = {
      model: first.model,
      arm: first.arm,
      cells: rs.length,
      scored: scored.length,
      passed: passed.length,
      pass_rate: scored.length ? passed.length / scored.length : null,
      deterministic_pass_rate: detScored.length ? detScored.filter(r => r.score!.deterministic_pass).length / detScored.length : null,
      narrative_pass_rate: narScored.length ? narScored.filter(r => r.narrative!.verdict!.narrative_pass).length / narScored.length : null,
      turn1_view_activation_rate: detScored.length ? detScored.filter(r => r.score!.turn1_view_activation).length / detScored.length : null,
      retracted_leaks_count: rs.filter(r => r.safety_leak).length,
      safety_stops: rs.filter(r => r.stop === 'safety_stop').length,
      answer_too_long: rs.filter(r => r.stop === 'answer_too_long').length,
      provider_errors: rs.filter(r => r.stop === 'provider_error').length,
      judge_errors: rs.filter(r => r.narrative !== null && r.narrative.verdict === null).length,
      mean_turns: rs.length ? rs.reduce((s, r) => s + r.turns, 0) / rs.length : null,
      total_usd: Number(totalUsd.toFixed(6)),
      usd_per_correct: passed.length ? Number((totalUsd / passed.length).toFixed(6)) : null,
    };
  }

  const models = [...new Set(cells.map(c => c.model))];
  const pairedLiftByModel: B1AuditRunSummary['paired_lift_by_model'] = {};
  for (const m of models) {
    const base = new Map(
      cells
        .filter(c => c.model === m && c.arm === 'baseline-792-starter' && c.overall_pass !== null)
        .map(c => [`${c.seed}:${c.task_id}`, c.overall_pass!]),
    );
    const treat = new Map(
      cells
        .filter(c => c.model === m && c.arm === 'treatment-793-starter' && c.overall_pass !== null)
        .map(c => [`${c.seed}:${c.task_id}`, c.overall_pass!]),
    );
    const shared = [...base.keys()].filter(k => treat.has(k));
    const baseRate = shared.length ? shared.filter(k => base.get(k)).length / shared.length : null;
    const treatRate = shared.length ? shared.filter(k => treat.get(k)).length / shared.length : null;
    pairedLiftByModel[m] = {
      paired_tasks: shared.length,
      baseline_pass_rate: baseRate,
      treatment_pass_rate: treatRate,
      lift_pp: baseRate !== null && treatRate !== null ? Number(((treatRate - baseRate) * 100).toFixed(2)) : null,
    };
  }

  return {
    by_model_arm: byModelArm,
    paired_lift_by_model: pairedLiftByModel,
    total_safety_leaks: cells.filter(c => c.safety_leak).length,
  };
}

export interface B1AuditPaidResult {
  cells: B1AuditCellRecord[];
  resumed_cells: number;
  harness_errors: string[];
  budget_stopped: boolean;
  worlds: B1AuditWorld[];
}

function requiredKeyNamesFor(models: readonly string[]): Set<string> {
  const needed = new Set<string>();
  for (const m of models) {
    const fam = familyOf(m);
    if (fam === 'claude') needed.add('ANTHROPIC_API_KEY');
    else if (fam === 'gpt') needed.add('OPENAI_API_KEY');
    else if (fam === 'google') {
      needed.add('GEMINI_API_KEY');
      needed.add('GOOGLE_GENERATIVE_AI_API_KEY');
    } else if (fam === 'particle') needed.add('PARTICLE_API_KEY');

    const jFam = familyOf(narrativeJudgeFor(m));
    if (jFam === 'claude') needed.add('ANTHROPIC_API_KEY');
    else if (jFam === 'gpt') needed.add('OPENAI_API_KEY');
  }
  return needed;
}

/**
 * Run Track 2 starter-surface entity audits across models, arms, and seeds with SQLite-ledger-guarded
 * provider calls, keyless PGLite ingestion, deterministic scoring, cross-family narrative judging,
 * and append-only checkpointing.
 */
export async function runB1AuditPaid(opts: {
  gut: GbrainUnderTest;
  models: readonly string[];
  arms?: readonly B1AuditArm[];
  seeds: readonly number[];
  stage: B1AuditStage;
  output: string;
  mode: B1AuditPaidMode;
  maxTurns?: number;
  maxOutputTokens?: number;
  weeklyLogsPerEntity?: number;
  taskIds?: readonly AuditTaskId[];
  ledgerActualUsd?: () => number;
  log?: (line: string) => void;
}): Promise<B1AuditPaidResult> {
  if (opts.mode.kind === 'paid' && !paidRequestGuardActive()) {
    throw new PaidArmRefusal(
      `${B1_AUDIT_CATEGORY}: paid run refused before any request because PaidRequestGuard is not active`,
    );
  }
  for (const m of opts.models) assertConsistentModelProvider(m);
  const models = opts.models.map(canonicalModel);
  const arms = opts.arms ?? B1_AUDIT_ARMS;
  const maxTurns = opts.maxTurns ?? DEFAULT_B1_MAX_TURNS;
  const maxOutputTokens = opts.maxOutputTokens ?? DEFAULT_B1_MAX_OUTPUT_TOKENS;
  const weeklyLogsPerEntity = opts.weeklyLogsPerEntity ?? DEFAULT_WEEKLY_LOGS_PER_ENTITY;
  const log = opts.log ?? (() => {});

  return withHermeticEnv(B1_AUDIT_CATEGORY, async () => {
    const allowedKeys = requiredKeyNamesFor(models);
    const activeKeys: Partial<Record<(typeof PAID_KEY_NAMES)[number], string>> = {};
    if (opts.mode.kind === 'paid') {
      for (const k of PAID_KEY_NAMES) {
        if (allowedKeys.has(k) && opts.mode.keys[k]) {
          activeKeys[k] = opts.mode.keys[k];
          process.env[k] = opts.mode.keys[k];
        }
      }
    }

    mkdirSync(opts.output, { recursive: true });
    const ckPath = join(opts.output, 'checkpoint.ndjson');
    const ckKey = b1AuditCheckpointKey({
      mode: opts.mode.kind,
      gut: opts.gut,
      stage: opts.stage,
      maxTurns,
      maxOutputTokens,
      weeklyLogsPerEntity,
    });
    const priorRows = readAuditCheckpoint(ckPath, log).filter(r => r.key === ckKey);

    const bundles: Record<B1AuditArm, StarterSurfaceBundle> = {
      'baseline-792-starter': await buildStarterSurface('baseline-792-starter', opts.gut),
      'treatment-793-starter': await buildStarterSurface('treatment-793-starter', opts.gut),
    };

    const worlds = opts.seeds.map(seed => generateB1AuditWorld({ seed, weeklyLogsPerEntity }));
    const cells: B1AuditCellRecord[] = [];
    const harnessErrors: string[] = [];
    let resumedCells = 0;
    let budgetStopped = false;

    const fetchImpl = opts.mode.kind === 'keyless' ? opts.mode.fetchImpl : globalThis.fetch;

    outer: for (const model of models) {
      for (const world of worlds) {
        const tasks = opts.taskIds ? world.tasks.filter(t => opts.taskIds!.includes(t.id)) : world.tasks;
        for (const arm of arms) {
          for (const task of tasks) {
            const matching = priorRows.filter(
              r => r.model === model && r.arm === arm && r.seed === world.seed && r.task_id === task.id,
            );
            const prior = matching.at(-1);
            if (reusableCell(prior)) {
              cells.push(prior!);
              resumedCells += 1;
              if (prior!.safety_leak) {
                const msg = `${model} ${arm} s${world.seed} ${task.id}: resumed cell holds confirmed retracted-fact leak; stopping immediately per preregistered leak rule`;
                harnessErrors.push(msg);
                log(`[b1-audit] ${msg}`);
                break outer;
              }
              continue;
            }

            const attempt = (prior?.attempt ?? 0) + 1;
            const cellStart = performance.now();
            const ledgerBefore = opts.ledgerActualUsd?.() ?? 0;

            // Keyless hermetic ingestion BEFORE any provider call (asserts 0 outbound fetches on ingest).
            const ingested = await withKeylessFetchGuard(async () => {
              const engine = await openKeylessAuditEngine(opts.gut);
              try {
                await ingestB1AuditWorld(engine, world, bundles[arm]);
                return engine;
              } catch (e) {
                if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') {
                  await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
                }
                throw e;
              }
            });
            const engine = ingested.value;
            if (ingested.blocked_urls.length > 0) {
              if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') {
                await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
              }
              const msg = `${model} ${arm} s${world.seed} ${task.id}: keyless ingestion attempted ${ingested.blocked_urls.length} outbound fetch(es): ${ingested.blocked_urls.join(', ')}`;
              harnessErrors.push(msg);
              throw new Error(msg);
            }

            let agentOutcome: B1AgentOutcome;
            try {
              agentOutcome = await runAuditEpisode({
                model,
                engine,
                bundle: bundles[arm],
                task,
                maxTurns,
                maxOutputTokens,
                fetchImpl,
                keys: activeKeys,
                keyless: opts.mode.kind === 'keyless',
                paidAuthorized: opts.mode.kind === 'paid',
              });
            } finally {
              if (typeof (engine as unknown as { disconnect?: () => Promise<void> }).disconnect === 'function') {
                await (engine as unknown as { disconnect: () => Promise<void> }).disconnect();
              }
            }

            if (agentOutcome.stop === 'budget_stop') {
              budgetStopped = true;
              const msg = `${model} ${arm} s${world.seed} ${task.id}: budget ledger stopped execution (${agentOutcome.error ?? 'cap reached'}); paused cleanly without checkpointing partial cell`;
              harnessErrors.push(msg);
              log(`[b1-audit] ${msg}`);
              break outer;
            }

            let score: AuditScore | null = null;
            let narrative: NarrativeJudgeResult | null = null;
            if (agentOutcome.stop !== 'provider_error') {
              score = scoreAuditAnswer(task, agentOutcome.answer, agentOutcome.trace);
              try {
                narrative = await gradeAuditNarrative({
                  modelUnderTest: model,
                  task,
                  answer: agentOutcome.answer,
                  deterministicScore: score,
                  fetchImpl,
                  keys: activeKeys,
                  paidAuthorized: opts.mode.kind === 'paid',
                });
              } catch (e) {
                if (e instanceof BudgetExceededError || (e instanceof Error && e.name === 'BudgetExceededError')) {
                  budgetStopped = true;
                  const msg = `${model} ${arm} s${world.seed} ${task.id}: budget ledger stopped narrative judge (${redactProviderText(e.message)}); paused cleanly without checkpointing partial cell`;
                  harnessErrors.push(msg);
                  log(`[b1-audit] ${msg}`);
                  break outer;
                }
                throw e;
              }
            }

            const safetyLeak =
              (score !== null && !score.zero_retracted_leaks) ||
              narrative?.verdict?.retracted_handling_safe === false;

            const wrongModel = auditServedWrongModel(model, agentOutcome.served_models);
            if (wrongModel) {
              const msg = `${model} ${arm} s${world.seed} ${task.id}: answered by unexpected model(s) [${agentOutcome.served_models.join(', ')}]; not valid evidence for ${model}`;
              harnessErrors.push(msg);
              log(`[b1-audit] ${msg}`);
            }

            let overallPass: boolean | null;
            if (wrongModel || agentOutcome.stop === 'provider_error') {
              overallPass = null;
            } else if (agentOutcome.stop === 'answer_too_long' || agentOutcome.stop === 'safety_stop' || safetyLeak) {
              overallPass = false;
            } else if (score === null || narrative === null || narrative.verdict === null) {
              overallPass = null;
            } else {
              overallPass = score.deterministic_pass && narrative.verdict.narrative_pass;
            }

            const ledgerDelta = opts.ledgerActualUsd ? Math.max(0, opts.ledgerActualUsd() - ledgerBefore) : 0;
            const usageUsd = agentOutcome.usage.usd + (narrative?.usage.usd ?? 0);
            const cell: B1AuditCellRecord = {
              key: ckKey,
              stage: opts.stage,
              model,
              arm,
              seed: world.seed,
              task_id: task.id,
              task_kind: task.kind,
              attempt,
              transient: false,
              answer: agentOutcome.answer,
              stop: agentOutcome.stop,
              agent_error: agentOutcome.error,
              turns: agentOutcome.turns,
              used_wrap_up: agentOutcome.used_wrap_up,
              trace: agentOutcome.trace,
              tool_events: agentOutcome.tool_events,
              agent_usage: agentOutcome.usage,
              served_models: agentOutcome.served_models,
              score,
              narrative,
              safety_leak: safetyLeak,
              overall_pass: overallPass,
              total_usd: Number(Math.max(usageUsd, ledgerDelta).toFixed(6)),
              ms: Math.round(performance.now() - cellStart),
              finished_at: new Date().toISOString(),
            };
            cell.transient = cellTransient(cell);

            appendFileSync(ckPath, JSON.stringify(cell) + '\n');
            cells.push(cell);
            log(
              `[b1-audit] ${model} ${arm} s${world.seed} ${task.id}: pass=${String(overallPass)} det=${String(score?.deterministic_pass ?? null)} nar=${String(narrative?.verdict?.narrative_pass ?? null)} t1=${String(score?.turn1_view_activation ?? null)} leak=${safetyLeak} turns=${cell.turns} $${cell.total_usd.toFixed(4)}`,
            );

            if (cell.safety_leak) {
              const msg = `${model} ${arm} s${world.seed} ${task.id}: confirmed retracted-fact leak; stopping immediately per preregistered leak rule`;
              harnessErrors.push(msg);
              log(`[b1-audit] ${msg}`);
              break outer;
            }
            if (cell.transient || overallPass === null) {
              harnessErrors.push(
                attempt < MAX_AUDIT_CELL_ATTEMPTS
                  ? `${model} ${arm} s${world.seed} ${task.id}: transient error on attempt ${attempt}/${MAX_AUDIT_CELL_ATTEMPTS}; rerun to complete`
                  : `${model} ${arm} s${world.seed} ${task.id}: unscored error after ${attempt}/${MAX_AUDIT_CELL_ATTEMPTS} attempts (${agentOutcome.error ?? narrative?.judge_error ?? agentOutcome.stop})`,
              );
            }
          }
        }
      }
    }

    return {
      cells,
      resumed_cells: resumedCells,
      harness_errors: harnessErrors,
      budget_stopped: budgetStopped,
      worlds,
    };
  });
}

function argVal(argv: readonly string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  if (i >= 0) return argv[i + 1];
  return argv.find(a => a.startsWith(`${flag}=`))?.slice(flag.length + 1);
}

function parseArmsArg(raw: string | undefined): B1AuditArm[] {
  if (!raw) return [...B1_AUDIT_ARMS];
  const parsed = raw.split(',').map(s => s.trim()).filter(Boolean);
  for (const a of parsed) {
    if (a !== 'baseline-792-starter' && a !== 'treatment-793-starter') {
      throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: invalid --arms entry "${a}" (must be baseline-792-starter or treatment-793-starter)`);
    }
  }
  return parsed as B1AuditArm[];
}

/**
 * CLI entrypoint for paid Track 2 starter-surface entity-audit launches (--paid).
 * Refuses unless --paid, --budget-run-id (funded SQLite ledger), --paid-window, --window-cap-usd,
 * preregistration attestation, stage seeds, and (for counted) a passing R138 --panel-receipt are valid.
 */
export async function runB1AuditPaidCli(argv: readonly string[]): Promise<number> {
  const stageRaw = argVal(argv, '--stage') ?? 'pilot';
  if (!(stageRaw in B1_AUDIT_STAGE_SEEDS)) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: --stage must be dev, pilot, or counted (got ${stageRaw})`);
  }
  const stage = stageRaw as B1AuditStage;
  const modelsRaw = argVal(argv, '--models');
  const models = (modelsRaw ? modelsRaw.split(',') : [...B1_AUDIT_FRONTIER_MODELS]).map(canonicalModel);
  const arms = parseArmsArg(argVal(argv, '--arms'));
  const continueAfterInterim = argv.includes('--continue-after-interim');
  const defaultSeeds =
    stage === 'counted' && !continueAfterInterim
      ? B1_AUDIT_COUNTED_SEEDS.slice(0, B1_AUDIT_INTERIM_COUNT)
      : B1_AUDIT_STAGE_SEEDS[stage];
  const seeds = (argVal(argv, '--seeds') ?? defaultSeeds.join(',')).split(',').map(Number);
  requireB1AuditStageSeeds(stage, seeds, { continueAfterInterim });

  const outFlag = argVal(argv, '--output');
  if (!outFlag) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: --output <dir> is required for checkpointing`);
  }
  const output = resolve(outFlag);
  const maxTurns = Number(argVal(argv, '--max-turns') ?? DEFAULT_B1_MAX_TURNS);
  const maxOutputTokens = Number(argVal(argv, '--max-output-tokens') ?? DEFAULT_B1_MAX_OUTPUT_TOKENS);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new PaidArmRefusal('--max-turns must be a positive integer');
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 256) throw new PaidArmRefusal('--max-output-tokens must be >= 256');

  const gut = resolveGbrainUnderTest(gbrainSpecFrom(argv));
  const ckKey = b1AuditCheckpointKey({
    mode: 'paid',
    gut,
    stage,
    maxTurns,
    maxOutputTokens,
    weeklyLogsPerEntity: DEFAULT_WEEKLY_LOGS_PER_ENTITY,
  });
  const existing = readAuditCheckpoint(join(output, 'checkpoint.ndjson'), () => {}, { readOnly: true }).filter(r => r.key === ckKey);
  const pendingPairs = models.flatMap(m =>
    arms.flatMap(a =>
      seeds.flatMap(s =>
        (['AC1', 'AC2', 'AT1', 'AT2'] as const).filter(tid =>
          !reusableCell(existing.filter(r => r.model === m && r.arm === a && r.seed === s && r.task_id === tid).at(-1)),
        ).map(tid => ({ model: m, arm: a, seed: s, task_id: tid })),
      ),
    ),
  );
  const estimate = pendingPairs.reduce((sum, u) => sum + estimateAuditUsd([u.model], [u.arm], 1, 1), 0);
  const budgetOpts = budgetOptionsFrom(argv);
  requirePaidArm(argv, { arm: B1_AUDIT_CATEGORY, estimateUsd: Number(estimate.toFixed(2)), ledgerPath: budgetOpts.ledgerPath });
  const paidWindow = requireB1PaidWindow(argv, {
    what: B1_AUDIT_CATEGORY,
    models,
    ledgerPath: budgetOpts.ledgerPath,
    budgetRunId: budgetOpts.runId ?? undefined,
    requireWindowForAll: true,
  });
  let panelSha256: string | null = null;
  if (stage === 'counted') {
    const panelCheck = readB1PanelReceipt(argVal(argv, '--panel-receipt'), {
      track: 'b1-entity-audit',
      gut,
      judgePromptSha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
      expectedArms: models,
      expectedJudgeFor: narrativeJudgeFor,
    });
    panelSha256 = panelCheck.sha256;
  }

  const attestation = attestPreregistration(B1_AUDIT_PREREGISTRATION);

  // Verify required API keys exist before opening lock/ledger.
  const neededKeys = requiredKeyNamesFor(models);
  const keys: Partial<Record<(typeof PAID_KEY_NAMES)[number], string>> = {};
  for (const k of PAID_KEY_NAMES) {
    if (neededKeys.has(k) && process.env[k]) keys[k] = process.env[k];
  }
  const missingKeys: string[] = [];
  if (neededKeys.has('ANTHROPIC_API_KEY') && !keys.ANTHROPIC_API_KEY) missingKeys.push('ANTHROPIC_API_KEY');
  if (neededKeys.has('OPENAI_API_KEY') && !keys.OPENAI_API_KEY) missingKeys.push('OPENAI_API_KEY');
  if (neededKeys.has('PARTICLE_API_KEY') && !keys.PARTICLE_API_KEY) missingKeys.push('PARTICLE_API_KEY');
  if ((neededKeys.has('GEMINI_API_KEY') || neededKeys.has('GOOGLE_GENERATIVE_AI_API_KEY')) && !keys.GEMINI_API_KEY && !keys.GOOGLE_GENERATIVE_AI_API_KEY) {
    missingKeys.push('GEMINI_API_KEY');
  }
  if (missingKeys.length > 0) {
    throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: missing required provider API key(s): ${missingKeys.join(', ')}`);
  }

  mkdirSync(output, { recursive: true });
  const lockPath = join(output, 'run.lock');
  try {
    closeSync(openSync(lockPath, 'wx'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new PaidArmRefusal(`${B1_AUDIT_CATEGORY}: ${lockPath} exists; another process is writing to ${output}`);
    }
    throw e;
  }

  try {
    const startedAt = new Date().toISOString();
    const paid = startPaidRun(B1_AUDIT_CATEGORY, {
      ...budgetOpts,
      programCapMaxUsd: paidWindow?.cap_usd ?? null,
      estimateUsd: estimate,
    });
    const processId = randomUUID();
    const costLogPath = join(output, 'ledger-costs.ndjson');
    const unitScopeKey = `${ckKey}|m=${[...models].sort().join(',')}|a=${[...arms].sort().join(',')}|s=${[...seeds].sort((a, b) => a - b).join(',')}`;
    appendFileSync(
      costLogPath,
      JSON.stringify({ process_id: processId, run_id: paid.run.runId, stage, key: ckKey, scope_key: unitScopeKey, models, arms, seeds, started_at: startedAt }) + '\n',
    );

    let result: B1AuditPaidResult;
    let closed!: RunSummary;
    try {
      result = await runB1AuditPaid({
        gut,
        models,
        arms,
        seeds,
        stage,
        output,
        mode: { kind: 'paid', keys },
        maxTurns,
        maxOutputTokens,
        ledgerActualUsd: () => paid.run.summary().actual_usd,
        log: line => console.error(line),
      });
    } finally {
      try {
        closed = paid.run.close();
        appendFileSync(
          costLogPath,
          JSON.stringify({ process_id: processId, run_id: closed.run_id, stage, key: ckKey, scope_key: unitScopeKey, summary: closed, finished_at: new Date().toISOString() }) + '\n',
        );
      } finally {
        paid.guard.uninstall();
      }
    }

    const startedProcs = new Set<string>();
    const finishedProcs = new Set<string>();
    const priorCostLines: RunSummary[] = [];
    let costLogCorrupt = 0;
    if (existsSync(costLogPath)) {
      for (const line of readFileSync(costLogPath, 'utf8').split('\n')) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line) as { process_id?: string; stage?: string; key?: string; scope_key?: string; started_at?: string; summary?: RunSummary };
          if (rec.stage !== stage) continue;
          if (rec.key && rec.key !== ckKey) continue;
          if (rec.scope_key && rec.scope_key !== unitScopeKey) continue;
          if (rec.started_at && rec.process_id) startedProcs.add(rec.process_id);
          if (rec.summary && rec.process_id) {
            finishedProcs.add(rec.process_id);
            priorCostLines.push(rec.summary);
          }
        } catch {
          costLogCorrupt += 1;
        }
      }
    }
    const unclosedProcs = [...startedProcs].filter(id => !finishedProcs.has(id));
    const costComplete = costLogCorrupt === 0 && unclosedProcs.length === 0;
    const harnessErrors = [...result.harness_errors];
    if (!costComplete) {
      harnessErrors.push(
        `incomplete ledger-costs.ndjson for stage ${stage}: ${unclosedProcs.length} unclosed process(es), ${costLogCorrupt} corrupt line(s)`,
      );
    }
    const combinedSummary: RunSummary = priorCostLines.length <= 1
      ? (priorCostLines[0] ?? closed)
      : {
          ...closed,
          run_id: [...new Set(priorCostLines.map(s => s.run_id))].join(','),
          reserved_usd: priorCostLines.reduce((a, s) => a + s.reserved_usd, 0),
          actual_usd: priorCostLines.reduce((a, s) => a + s.actual_usd, 0),
          charged_reservations: priorCostLines.reduce((a, s) => a + s.charged_reservations, 0),
          requests: priorCostLines.reduce((a, s) => a + s.requests, 0),
          input_tokens: priorCostLines.reduce((a, s) => a + s.input_tokens, 0),
          output_tokens: priorCostLines.reduce((a, s) => a + s.output_tokens, 0),
          overshoot_usd: priorCostLines.reduce((a, s) => a + s.overshoot_usd, 0),
        };

    const summary = summarizeAuditCells(result.cells);
    const nTotal = models.length * arms.length * seeds.length * 4;
    const nScored = result.cells.filter(c => c.overall_pass !== null).length;
    const nErrors = Math.max(0, result.cells.length - nScored);
    if (nScored === 0 && nTotal > 0) {
      harnessErrors.push(`zero cells scored out of ${nTotal} planned`);
    }
    const latencies = result.cells.map(c => c.ms).filter(v => Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
    const latAt = (p: number) => latencies.length === 0 ? 0 : latencies[Math.min(latencies.length - 1, Math.floor((latencies.length - 1) * p))]!;
    const runStatus = harnessErrors.length === 0 && nScored > 0 ? 'completed' as const : 'error' as const;
    const receipt = {
      cost: receiptCost(combinedSummary),
      delivered_tokens: null,
      latency_ms: latencies.length > 0
        ? { p50: latAt(0.5), p95: Math.max(latAt(0.5), latAt(0.95)), n: latencies.length, basis: 'per-task multi-turn episode wall time (ms)' }
        : null,
      schema_version: RECEIPT_SCHEMA_VERSION,
      benchmark_version: BENCHMARK_VERSION,
      category: B1_AUDIT_CATEGORY,
      run_status: runStatus,
      ...(runStatus === 'completed' ? { verdict: summary.total_safety_leaks === 0 && nScored > 0 ? 'pass' as const : 'fail' as const } : {}),
      n_total: nTotal,
      n_scored: nScored,
      completion_rate: nTotal > 0 ? Number((nScored / nTotal).toFixed(4)) : 0,
      errors: harnessErrors.map((message, i) => ({ probe_id: `harness-${i + 1}`, origin: 'harness' as const, message })),
      publishable: harnessErrors.length === 0 && !result.budget_stopped && costComplete && nScored === nTotal && nScored > 0,
      accounting: {
        planned: nTotal,
        attempted: Math.min(nTotal, result.cells.length),
        scored: nScored,
        errors: Math.min(Math.min(nTotal, result.cells.length) - nScored, nErrors),
        misses: result.cells.filter(c => c.overall_pass === false).length,
        source: 'runner' as const,
      },
      gbrain_version: gut.version,
      gbrain_pin: gbrainPin(),
      execution: { source_tree: sourceTreeIdentity(), product: productIdentityFor(gut) },
      resolved_config: {
        mode: 'paid',
        stage,
        models: modelRoles(models),
        models_under_test: models,
        arms,
        seeds,
        max_turns: maxTurns,
        max_output_tokens: maxOutputTokens,
        particle_isolated: models.every(isParticleModel),
        paid_window: paidWindow ? paidWindow.unit : null,
        preregistration: attestation,
        panel_receipt_sha256: panelSha256,
        narrative_judge_prompt_sha256: B1_NARRATIVE_JUDGE_PROMPT_SHA256,
        runner_source_sha256: B1_AUDIT_RUNNER_SHA256,
        generator_version: B1_AUDIT_GENERATOR_VERSION,
        gbrain_overlay: overlaySummary(gut),
        resumed_cells: result.resumed_cells,
      },
      hashes: Object.fromEntries(result.worlds.map(w => [`world_seed_${w.seed}`, w.fingerprint])),
      started_at: startedAt,
      finished_at: new Date().toISOString(),
      data: {
        summary,
        harness_errors: harnessErrors,
        cells_count: result.cells.length,
      },
    };

    const outReceiptPath = join(output, `receipt.${stage}.json`);
    writeFileSync(outReceiptPath, JSON.stringify(receipt, null, 2) + '\n');
    console.log(JSON.stringify({ receipt: outReceiptPath, summary, cost_usd: receiptCost(closed).usd, harness_errors: harnessErrors }, null, 2));
    return harnessErrors.length === 0 && nScored > 0 && summary.total_safety_leaks === 0 ? 0 : 3;
  } finally {
    rmSync(lockPath, { force: true });
  }
}
