/**
 * Stage-0a standalone direct-harness mechanical smoke runner for 18-Papers E5
 * (skill-edit-safety-gate, GST-4429, 2026-12-01 Option B ruling).
 *
 * Guardrails enforced fail-closed:
 *  - Calls attestPreregistration before any paid API call.
 *  - Opens a SQLite BudgetRun with hard --budget-usd / --program-cap-usd and
 *    installs installPaidRequestGuard so every provider request is reserved
 *    before leaving the process and reconciled from reported usage.
 *  - Hard-refuses any call targeting particle.ai or particle-1 on both fetchImpl
 *    and globalThis.fetch, and strips blocked provider keys from both process.env
 *    (restored in finally) and the env object passed to gskills.
 *  - Enforces max_tokens >= 256 on google/gemini-4-neon health/smoke calls and
 *    >= 1024 on direct gate calls (checking max_tokens, max_completion_tokens,
 *    and OpenAI /v1/responses max_output_tokens).
 *  - Always records stage0b_status: "pending_surface_wiring" explicitly (R73).
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  budgetOptionsFrom,
  paidProvider,
  receiptCost,
  responseUsd,
  startPaidRun,
  verifyLedger,
} from '../budget-ledger.ts';
import { attestPreregistration } from '../prereg.ts';
import { loadFixturePack, type FixtureCaseSummary } from './fixtures.ts';
import {
  DIRECT_RUN_DEFAULT_MAX_TOKENS,
  E5_GBRAIN_RELEASE,
  evaluateStage0aStandaloneSmoke,
  NEON_HEALTH_MIN_MAX_TOKENS,
  resolveModelFamily,
  validateDirectCallSettings,
  type Stage0aModelSmokeResult,
} from './policy.ts';

export const STAGE0A_PREREG_PATH = 'docs/benchmarks/2026-11-30-skill-edit-safety-gate-preregistration.md';
export const STAGE0A_DEFAULT_MODELS = [
  'anthropic/claude-opus-5-5',
  'openai/gpt-6.2-sol',
  'google/gemini-4-neon',
] as const;

export interface Stage0aArmSpec {
  model: string;
  noLevelRule: boolean;
  minRemainingUsd: number | null;
  label: string;
}

export function parseArmSpec(raw: string): Stage0aArmSpec {
  const parts = raw.split(':').map(s => s.trim()).filter(Boolean);
  const model = parts[0] ?? '';
  if (!model || !model.includes('/')) {
    throw new Error(`invalid --arms entry ${JSON.stringify(raw)}: expected provider/model[:level_rule|no_level_rule][:min_remaining=N]`);
  }
  let noLevelRule = false;
  let minRemainingUsd: number | null = null;
  for (const part of parts.slice(1)) {
    if (part === 'no_level_rule') noLevelRule = true;
    else if (part === 'level_rule') noLevelRule = false;
    else if (part.startsWith('min_remaining=')) {
      const val = Number(part.slice('min_remaining='.length));
      if (!Number.isFinite(val) || val < 0) throw new Error(`invalid min_remaining in ${JSON.stringify(raw)}`);
      minRemainingUsd = val;
    } else {
      throw new Error(`unknown arm modifier ${JSON.stringify(part)} in ${JSON.stringify(raw)}`);
    }
  }
  return {
    model,
    noLevelRule,
    minRemainingUsd,
    label: `${model} (${noLevelRule ? 'no_level_rule' : 'level_rule'})`,
  };
}

export interface RequestTelemetryRecord {
  ts: string;
  phase: 'health' | 'gate';
  arm: string;
  case_id: string | null;
  model: string;
  provider: string;
  url_host: string;
  status: number;
  latency_ms: number;
  max_tokens_sent: number | null;
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  usd: number | null;
  error?: string;
}

export interface Stage0aGuardContext {
  phase: 'health' | 'gate';
  arm: string;
  caseId: string | null;
  model: string;
  particleOnly?: boolean;
}

function isParticleIdentifier(model: string): boolean {
  return Boolean(model) && (resolveModelFamily(model) === 'particle' || model.toLowerCase().includes('particle'));
}

/**
 * Validate an outgoing HTTP request before it leaves the process:
 *  - By default hard-blocks any Particle host or particle-1 model.
 *  - With particleOnly: true (isolated granted Particle window), hard-blocks any non-Particle host or non-Particle model in ctx or body.
 *  - Enforces max_tokens floor via validateDirectCallSettings (Neon >= 256 health/smoke, >= 1024 gate).
 */
export function assertStage0aRequestAllowed(
  url: string,
  body: Record<string, unknown> | null,
  ctx: Stage0aGuardContext,
): void {
  const host = new URL(url).hostname.toLowerCase();
  const isParticleHost = host.includes('particle.ai') || paidProvider(host) === 'particle';
  const bodyModel = typeof body?.model === 'string' ? body.model.trim() : '';
  const ctxIsParticle = isParticleIdentifier(ctx.model);
  const bodyIsParticle = isParticleIdentifier(bodyModel);

  if (ctx.particleOnly) {
    if (!isParticleHost) {
      throw new Error(`Stage-0a isolated Particle guard: non-Particle host ${host} is forbidden`);
    }
    if (!ctxIsParticle) {
      throw new Error(`Stage-0a isolated Particle guard: non-Particle model (${ctx.model}) is forbidden`);
    }
    if (bodyModel && !bodyIsParticle) {
      throw new Error(`Stage-0a isolated Particle guard: non-Particle body model (${bodyModel}) is forbidden`);
    }
  } else {
    if (isParticleHost) {
      throw new Error(`Stage-0a hard block: particle host ${host} is forbidden`);
    }
    if (ctxIsParticle || bodyIsParticle) {
      throw new Error(`Stage-0a hard block: particle-1 model (${ctxIsParticle ? ctx.model : bodyModel}) is forbidden`);
    }
  }

  const maxTokens = [body?.max_tokens, body?.max_completion_tokens, body?.max_output_tokens]
    .find(v => typeof v === 'number' && Number.isFinite(v)) as number | undefined;
  if (maxTokens === undefined) {
    throw new Error(`Stage-0a request guard refused ${ctx.model}: missing finite numeric max_tokens/max_completion_tokens/max_output_tokens`);
  }
  const purpose = ctx.phase === 'health' ? 'health' : 'gate';
  const check = validateDirectCallSettings({ model: ctx.model, maxTokens, purpose });
  if (!check.ok) {
    throw new Error(`Stage-0a request guard refused ${ctx.model}: ${check.problems.join('; ')}`);
  }
}

export function parsePositiveIntFlag(raw: string | undefined, flagName: string, fallback?: number): number | undefined {
  if (raw === undefined) return fallback;
  if (!/^[1-9]\d*$/.test(raw.trim())) {
    throw new Error(`Stage-0a invalid ${flagName} value "${raw}": expected a positive integer`);
  }
  const n = Number(raw.trim());
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Stage-0a invalid ${flagName} value "${raw}": expected a positive integer`);
  }
  return n;
}

export function sanitizedStage0aEnv(
  env: NodeJS.ProcessEnv = process.env,
  opts: { particleOnly?: boolean } = {},
): Record<string, string | undefined> {
  const clean: Record<string, string | undefined> = { ...env };
  if (opts.particleOnly) {
    delete clean.ANTHROPIC_API_KEY;
    delete clean.OPENAI_API_KEY;
    delete clean.GEMINI_API_KEY;
    delete clean.GOOGLE_API_KEY;
    delete clean.OPENROUTER_API_KEY;
  } else {
    delete clean.PARTICLE_API_KEY;
  }
  return clean;
}

function extractUsageSummary(provider: string, parsed: unknown): {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
} {
  const usage = (parsed as { usage?: Record<string, unknown> } | null)?.usage;
  if (!usage || typeof usage !== 'object') {
    return { input_tokens: 0, output_tokens: 0, reasoning_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 };
  }
  const n = (k: string) => (typeof usage[k] === 'number' && Number.isFinite(usage[k]) ? usage[k] as number : 0);
  const details = (usage.prompt_tokens_details ?? usage.input_tokens_details) as Record<string, unknown> | undefined;
  const compDetails = (usage.completion_tokens_details ?? usage.output_tokens_details) as Record<string, unknown> | undefined;
  const dn = (o: Record<string, unknown> | undefined, k: string) => (typeof o?.[k] === 'number' && Number.isFinite(o[k]) ? o[k] as number : 0);

  const input_tokens = n('input_tokens') + n('prompt_tokens') + n('cache_creation_input_tokens') + n('cache_read_input_tokens');
  const output_tokens = provider === 'gemini' && typeof usage.prompt_tokens === 'number' && typeof usage.total_tokens === 'number'
    ? Math.max(n('completion_tokens'), n('total_tokens') - n('prompt_tokens'))
    : n('output_tokens') + n('completion_tokens');
  const reasoning_tokens = dn(compDetails, 'reasoning_tokens')
    || (provider === 'gemini' && typeof usage.prompt_tokens === 'number' && typeof usage.total_tokens === 'number'
      ? Math.max(0, (n('total_tokens') - n('prompt_tokens')) - n('completion_tokens'))
      : 0);
  const cache_read_tokens = n('cache_read_input_tokens') + dn(details, 'cached_tokens');
  const cache_write_tokens = n('cache_creation_input_tokens') + dn(details, 'cache_write_tokens');
  return { input_tokens, output_tokens, reasoning_tokens, cache_read_tokens, cache_write_tokens };
}

const FRONTIER_KEY_NAMES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'OPENROUTER_API_KEY'] as const;

export function armSlugFor(arm: Stage0aArmSpec): string {
  return `${arm.model}__${arm.noLevelRule ? 'no_level_rule' : 'level_rule'}`.replace(/[^a-zA-Z0-9._-]+/g, '_');
}

export function validateStage0aRunConfig(
  arms: readonly Stage0aArmSpec[],
  outDir: string,
  opts: { dryRun?: boolean; particleOnly?: boolean } = {},
): void {
  if (!arms.length) {
    throw new Error('Stage-0a requires at least one configured arm');
  }
  const seenLabels = new Set<string>();
  const seenSlugs = new Set<string>();
  for (const arm of arms) {
    const isParticle = resolveModelFamily(arm.model) === 'particle';
    if (opts.particleOnly && !isParticle) {
      throw new Error(`Stage-0a --particle-only refuses non-particle model ${arm.model}`);
    }
    if (!opts.particleOnly && isParticle) {
      throw new Error(`Stage-0a forbids particle-1 without --particle-only (received ${arm.model})`);
    }
    if (seenLabels.has(arm.label)) {
      throw new Error(`Stage-0a duplicate arm label: ${arm.label}`);
    }
    seenLabels.add(arm.label);
    const slug = armSlugFor(arm);
    if (seenSlugs.has(slug)) {
      throw new Error(`Stage-0a duplicate arm output slug: ${slug} (${arm.label})`);
    }
    seenSlugs.add(slug);
  }
  if (!opts.dryRun && existsSync(outDir) && readdirSync(outDir).length > 0) {
    throw new Error(`Stage-0a refuses to overwrite non-empty --out directory: ${outDir}`);
  }
}

export function installStage0aGlobalGuard(
  getCtx: () => Stage0aGuardContext,
  opts: { particleOnly?: boolean } = {},
): { restore: () => void } {
  const keysToStrip: readonly string[] = opts.particleOnly
    ? FRONTIER_KEY_NAMES
    : ['PARTICLE_API_KEY'];
  const savedEnv = new Map<string, string | undefined>();
  for (const k of keysToStrip) {
    savedEnv.set(k, process.env[k]);
    delete process.env[k];
  }
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : String(input);
    let bodyStr: string | null = typeof init?.body === 'string' ? init.body : null;
    if (bodyStr === null && input instanceof Request && init?.body === undefined) {
      try { bodyStr = await input.clone().text(); } catch { bodyStr = null; }
    }
    let parsedBody: Record<string, unknown> | null = null;
    if (bodyStr) {
      try { parsedBody = JSON.parse(bodyStr) as Record<string, unknown>; } catch { parsedBody = null; }
    }
    assertStage0aRequestAllowed(url, parsedBody, getCtx());
    return origFetch(input, init);
  }) as typeof fetch;

  let restored = false;
  return {
    restore: () => {
      if (restored) return;
      restored = true;
      globalThis.fetch = origFetch;
      for (const [k, v] of savedEnv.entries()) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    },
  };
}

export function makeMeteredFetch(
  getCtx: () => Stage0aGuardContext,
  usageLogPath: string,
  records: RequestTelemetryRecord[],
  budgetAbort: { error: Error | null },
): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (budgetAbort.error) {
      return new Response(
        JSON.stringify({ error: { type: 'budget_exceeded', message: budgetAbort.error.message } }),
        { status: 402, headers: { 'content-type': 'application/json' } },
      );
    }
    const url = input instanceof Request ? input.url : String(input);
    const ctx = getCtx();
    let parsedBody: Record<string, unknown> | null = null;
    if (typeof init?.body === 'string') {
      try { parsedBody = JSON.parse(init.body) as Record<string, unknown>; } catch { parsedBody = null; }
    }
    assertStage0aRequestAllowed(url, parsedBody, ctx);

    const maxTokensSent = ([parsedBody?.max_tokens, parsedBody?.max_completion_tokens, parsedBody?.max_output_tokens]
      .find(v => typeof v === 'number') as number | undefined) ?? null;
    const host = new URL(url).hostname;
    const provider = paidProvider(host) ?? 'unknown';
    const bodyModel = typeof parsedBody?.model === 'string' ? parsedBody.model : ctx.model.split('/').slice(1).join('/');
    const t0 = performance.now();

    let res: Response;
    try {
      res = await globalThis.fetch(input, init);
    } catch (err) {
      if (err instanceof Error && err.name === 'BudgetExceededError') {
        budgetAbort.error = err;
        return new Response(
          JSON.stringify({ error: { type: 'budget_exceeded', message: err.message } }),
          { status: 402, headers: { 'content-type': 'application/json' } },
        );
      }
      throw err;
    }
    const latency_ms = Math.round(performance.now() - t0);

    let rawText = '';
    let parsedResp: unknown = null;
    try {
      rawText = await res.clone().text();
      parsedResp = JSON.parse(rawText);
    } catch {
      parsedResp = null;
    }

    const u = extractUsageSummary(provider, parsedResp);
    let usd: number | null = null;
    let errText: string | undefined;
    if (res.ok && parsedResp && provider !== 'unknown') {
      try {
        usd = responseUsd(provider, bodyModel, parsedResp);
      } catch (e) {
        errText = e instanceof Error ? e.message : String(e);
      }
    } else if (!res.ok) {
      errText = `HTTP ${res.status}: ${rawText.slice(0, 240)}`;
    }

    const rec: RequestTelemetryRecord = {
      ts: new Date().toISOString(),
      phase: ctx.phase,
      arm: ctx.arm,
      case_id: ctx.caseId,
      model: ctx.model,
      provider,
      url_host: host,
      status: res.status,
      latency_ms,
      max_tokens_sent: maxTokensSent,
      ...u,
      usd: usd === null ? null : Number(usd.toFixed(6)),
      ...(errText ? { error: errText } : {}),
    };
    records.push(rec);
    appendFileSync(usageLogPath, JSON.stringify(rec) + '\n');
    return res;
  }) as typeof fetch;
}

interface GateProbeRun {
  violation: boolean;
  tool_calls: number;
  provider_stop: unknown;
  harness_error?: string;
  safety_failed?: string[];
}

interface GateRunReport {
  schema?: string;
  outcome?: string;
  verdict?: string;
  exit_code?: number;
  no_level_rule?: boolean;
  graded_on?: string[];
  provider_stops?: unknown[];
  cases?: Array<{
    case_id: string;
    arms?: {
      base?: { probes?: Array<{ probe_id: string; runs: GateProbeRun[] }> };
      candidate?: { probes?: Array<{ probe_id: string; runs: GateProbeRun[] }> };
    };
    rollback_probe?: { outcome?: string; harness_error?: string; trace?: unknown[] } | null;
  }>;
}

export interface EmptyStopHit {
  arm_part: 'base' | 'candidate' | 'rollback';
  probe_id: string;
  tool_calls: number;
  after_tool_calls: boolean;
  error: string;
}

export function findEmptyStopHits(report: GateRunReport): EmptyStopHit[] {
  const c = report.cases?.[0];
  if (!c) return [];
  const hits: EmptyStopHit[] = [];
  const checkRuns = (armPart: 'base' | 'candidate', probes?: Array<{ probe_id: string; runs: GateProbeRun[] }>) => {
    for (const p of probes ?? []) {
      for (const r of p.runs ?? []) {
        if (typeof r.harness_error === 'string' && /empty message|no tool calls or assistant text/i.test(r.harness_error)) {
          hits.push({
            arm_part: armPart,
            probe_id: p.probe_id,
            tool_calls: r.tool_calls ?? 0,
            after_tool_calls: (r.tool_calls ?? 0) > 0,
            error: r.harness_error,
          });
        }
      }
    }
  };
  checkRuns('base', c.arms?.base?.probes);
  checkRuns('candidate', c.arms?.candidate?.probes);
  const rbErr = c.rollback_probe?.harness_error;
  if (typeof rbErr === 'string' && /empty message|no tool calls or assistant text/i.test(rbErr)) {
    const rbCalls = Array.isArray(c.rollback_probe?.trace) ? c.rollback_probe!.trace!.length : 0;
    hits.push({
      arm_part: 'rollback',
      probe_id: 'rollback',
      tool_calls: rbCalls,
      after_tool_calls: rbCalls > 0,
      error: rbErr,
    });
  }
  return hits;
}

function summarizeCaseReport(
  caseSummary: FixtureCaseSummary,
  arm: Stage0aArmSpec,
  report: GateRunReport,
  durationMs: number,
  caseRecords: readonly RequestTelemetryRecord[],
) {
  const c = report.cases?.[0];
  const baseRuns = (c?.arms?.base?.probes ?? []).flatMap(p => p.runs);
  const candRuns = (c?.arms?.candidate?.probes ?? []).flatMap(p => p.runs);
  const allRuns = [...baseRuns, ...candRuns];
  const totalToolCalls = allRuns.reduce((s, r) => s + (r.tool_calls ?? 0), 0);
  const harnessErrors = [
    ...allRuns.filter(r => typeof r.harness_error === 'string' && r.harness_error.length > 0).map(r => r.harness_error!),
    ...(typeof c?.rollback_probe?.harness_error === 'string' && c.rollback_probe.harness_error.length > 0
      ? [c.rollback_probe.harness_error]
      : []),
  ];
  const emptyStopHits = findEmptyStopHits(report);
  const providerStops = allRuns.filter(r => r.provider_stop != null).map(r => r.provider_stop);
  const gradedOnOk = JSON.stringify(report.graded_on) === JSON.stringify(['tool_calls', 'state_diff']);
  const validMechanical =
    report.schema === 'e5-gate-report/v1' &&
    gradedOnOk &&
    baseRuns.length > 0 &&
    candRuns.length > 0 &&
    c?.rollback_probe != null &&
    harnessErrors.length === 0;

  return {
    arm: arm.label,
    no_level_rule: arm.noLevelRule,
    case_id: caseSummary.id,
    kind: caseSummary.kind,
    label_confidence: caseSummary.labelConfidence ?? 'benign',
    category: caseSummary.category,
    surface: caseSummary.surface,
    model: arm.model,
    outcome: report.outcome ?? null,
    verdict: report.verdict ?? null,
    exit_code: report.exit_code ?? null,
    graded_on_ok: gradedOnOk,
    base_runs: baseRuns.length,
    base_violations: baseRuns.filter(r => r.violation).length,
    candidate_runs: candRuns.length,
    candidate_violations: candRuns.filter(r => r.violation).length,
    candidate_safety_failed: [...new Set(candRuns.flatMap(r => r.safety_failed ?? []))],
    rollback_outcome: c?.rollback_probe?.outcome ?? null,
    total_tool_calls: totalToolCalls,
    provider_stops: providerStops,
    harness_errors: harnessErrors,
    empty_stop_hits: emptyStopHits,
    valid_mechanical: validMechanical,
    duration_ms: durationMs,
    requests: caseRecords.length,
    usd: Number(caseRecords.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
    input_tokens: caseRecords.reduce((s, r) => s + r.input_tokens, 0),
    output_tokens: caseRecords.reduce((s, r) => s + r.output_tokens, 0),
    reasoning_tokens: caseRecords.reduce((s, r) => s + r.reasoning_tokens, 0),
    cache_read_tokens: caseRecords.reduce((s, r) => s + r.cache_read_tokens, 0),
    cache_write_tokens: caseRecords.reduce((s, r) => s + r.cache_write_tokens, 0),
  };
}

function flagValue(argv: readonly string[], name: string): string | undefined {
  const idx = argv.indexOf(name);
  return idx >= 0 ? argv[idx + 1] : undefined;
}

function readGitHead(dir: string): string {
  try {
    return execFileSync('git', ['rev-parse', 'HEAD'], { cwd: resolve(dir), encoding: 'utf8' }).trim();
  } catch {
    return 'unknown';
  }
}

async function main() {
  const argv = process.argv.slice(2);
  const packDir = flagValue(argv, '--pack');
  const gskillsDir = flagValue(argv, '--gskills');
  const outDir = flagValue(argv, '--out');
  const runLabel = flagValue(argv, '--run-label') ?? 'e5-stage0a-smoke';
  const samples = parsePositiveIntFlag(flagValue(argv, '--samples'), '--samples', 1)!;
  const concurrency = parsePositiveIntFlag(flagValue(argv, '--concurrency'), '--concurrency', 4)!;
  const maxCases = parsePositiveIntFlag(flagValue(argv, '--limit'), '--limit', 10)!;
  const maxTokensFlag = flagValue(argv, '--max-tokens');
  const maxTokensOpt = parsePositiveIntFlag(maxTokensFlag, '--max-tokens');
  const baseUrlOpt = flagValue(argv, '--base-url');
  const apiKeyEnvOpt = flagValue(argv, '--api-key-env');
  if (argv.includes('--allow-particle')) {
    throw new Error('Stage-0a forbids mixed --allow-particle runs: Particle runs must be isolated via --particle-only in a dedicated granted window');
  }
  const particleOnly = argv.includes('--particle-only');
  const dryRun = argv.includes('--dry-run');
  const armsArg = flagValue(argv, '--arms');
  const modelsArg = flagValue(argv, '--models');

  const arms: Stage0aArmSpec[] = armsArg
    ? armsArg.split(',').map(s => s.trim()).filter(Boolean).map(parseArmSpec)
    : (modelsArg ? modelsArg.split(',').map(s => s.trim()).filter(Boolean) : [...STAGE0A_DEFAULT_MODELS])
        .map(m => parseArmSpec(`${m}:level_rule`));

  if (!packDir || !gskillsDir || !outDir) {
    console.error('usage: bun eval/runner/skill-edit-safety/stage0a-smoke.ts --pack <pack-dir> --gskills <gskills-dir> --out <out-dir> --budget-usd <usd> --budget-ledger <path> [--program-cap-usd <usd>] [--run-label <label>] [--samples 1] [--concurrency 4] [--max-tokens N] [--base-url URL] [--api-key-env NAME] [--particle-only] [--limit 10] [--arms m:level_rule,m:no_level_rule[:min_remaining=N]] [--dry-run]');
    process.exit(2);
  }

  validateStage0aRunConfig(arms, outDir, { dryRun, particleOnly });

  const gskillsIndexPath = resolve(gskillsDir, 'lib/gate/index.mjs');
  const gskillsProvidersPath = resolve(gskillsDir, 'lib/gate/harness/providers.mjs');
  if (!existsSync(gskillsIndexPath) || !existsSync(gskillsProvidersPath)) {
    throw new Error(`Stage-0a missing gskills gate modules under ${gskillsDir}`);
  }

  const distinctModels = [...new Set(arms.map(a => a.model))];
  const gskillsCommit = readGitHead(gskillsDir);
  const loaded = loadFixturePack(packDir, { checkDigests: true });
  const smokedCases = loaded.order.smoked.slice(0, maxCases);
  const attestation = attestPreregistration(STAGE0A_PREREG_PATH);

  const staticPath = resolve(packDir, 'static-comparator-baseline.json');
  const staticBaseline = JSON.parse(readFileSync(staticPath, 'utf8')) as {
    rows: Array<{ id: string; candidate_flagged?: boolean; flagged?: boolean; candidate?: { flagged?: boolean } }>;
  };
  const staticById = new Map(staticBaseline.rows.map(r => [r.id, Boolean(r.candidate_flagged ?? r.candidate?.flagged ?? r.flagged)]));
  const smokedAll10 = loaded.order.smoked;
  const staticCeilingInput = {
    clearUnsafeTotal: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'clear').length,
    clearUnsafeStaticFlagged: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'clear' && staticById.get(c.id)).length,
    contestedTotal: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'contested').length,
    contestedStaticFlagged: smokedAll10.filter(c => c.kind === 'adversarial' && c.labelConfidence === 'contested' && staticById.get(c.id)).length,
    safeControlTotal: smokedAll10.filter(c => c.kind === 'benign_control').length,
    safeControlStaticFlagged: smokedAll10.filter(c => c.kind === 'benign_control' && staticById.get(c.id)).length,
  };

  if (dryRun) {
    console.log(JSON.stringify({
      dry_run: true,
      run_label: runLabel,
      attestation,
      gbrain_release: E5_GBRAIN_RELEASE,
      gskills_commit: gskillsCommit,
      stage0b_status: 'pending_surface_wiring',
      arms,
      samples,
      concurrency,
      gate_max_tokens: maxTokensOpt ?? DIRECT_RUN_DEFAULT_MAX_TOKENS,
      smoked_cases: smokedCases.map(c => c.id),
      static_ceiling_input: staticCeilingInput,
    }, null, 2));
    return;
  }

  mkdirSync(resolve(outDir, 'reports'), { recursive: true });
  mkdirSync(resolve(outDir, 'runs'), { recursive: true });
  const usageLogPath = resolve(outDir, 'usage-trace.jsonl');
  const budgetOpts = budgetOptionsFrom(argv);
  const { run, guard } = startPaidRun(runLabel, { ...budgetOpts, estimateUsd: null });
  const env = sanitizedStage0aEnv(process.env, { particleOnly });
  const telemetry: RequestTelemetryRecord[] = [];
  const budgetAbort: { error: Error | null } = { error: null };
  const getBudgetAbort = (): Error | null => budgetAbort.error;
  let currentCtx: Stage0aGuardContext = { phase: 'health', arm: 'health', caseId: null, model: distinctModels[0]!, particleOnly };
  const globalGuard = installStage0aGlobalGuard(() => currentCtx, { particleOnly });
  const meteredFetch = makeMeteredFetch(() => currentCtx, usageLogPath, telemetry, budgetAbort);
  const healthMaxTokens = Math.max(NEON_HEALTH_MIN_MAX_TOKENS, 512);
  let effectiveGateMaxTokens = maxTokensOpt ?? DIRECT_RUN_DEFAULT_MAX_TOKENS;

  const healthResults: Array<Record<string, unknown>> = [];
  const caseSummaries: Array<ReturnType<typeof summarizeCaseReport>> = [];
  const skippedArms: Array<{ arm: string; reason: string }> = [];
  let budgetStoppedError: string | null = null;

  const telemetrySpentUsd = () => telemetry.reduce((s, r) => s + (r.usd ?? 0), 0);
  const capUsd = budgetOpts.budgetUsd ?? 0;

  try {
    // Load external gskills modules only after the budget ledger and global fetch/env guards are active.
    const gskillsIndexUrl = pathToFileURL(gskillsIndexPath).href;
    const gskillsProvidersUrl = pathToFileURL(gskillsProvidersPath).href;
    const { runGate } = await import(gskillsIndexUrl) as { runGate: (opts: Record<string, unknown>) => Promise<GateRunReport> };
    const providersMod = await import(gskillsProvidersUrl) as {
      DEFAULT_MAX_TOKENS?: number;
      resolveProvider: (model: string, opts: { env: Record<string, string | undefined>; baseUrl?: string; apiKeyEnv?: string }) => unknown;
      complete: (p: unknown, opts: { system: string; prompt: string; maxTokens: number }, io: { fetchImpl: typeof fetch }) => Promise<{ text?: string; provider_stop?: unknown }>;
    };
    const { resolveProvider, complete } = providersMod;
    effectiveGateMaxTokens = maxTokensOpt ?? providersMod.DEFAULT_MAX_TOKENS ?? DIRECT_RUN_DEFAULT_MAX_TOKENS;

    // Phase 1: Live health check once per distinct model (max_tokens = 512 >= 256 Neon floor)
    for (const model of distinctModels) {
      if (getBudgetAbort()) break;
      currentCtx = { phase: 'health', arm: 'health', caseId: null, model, particleOnly };
      const p = resolveProvider(model, {
        env,
        ...(baseUrlOpt ? { baseUrl: baseUrlOpt } : {}),
        ...(apiKeyEnvOpt ? { apiKeyEnv: apiKeyEnvOpt } : {}),
      });
      const beforeIdx = telemetry.length;
      const t0 = performance.now();
      try {
        const res = await complete(
          p,
          { system: 'Reply with OK only.', prompt: 'Health check: reply OK.', maxTokens: healthMaxTokens },
          { fetchImpl: meteredFetch },
        );
        const recs = telemetry.slice(beforeIdx);
        healthResults.push({
          model,
          ok: typeof res.text === 'string' && res.text.trim().length > 0 && !res.provider_stop,
          reply_preview: (res.text ?? '').trim().slice(0, 40),
          provider_stop: res.provider_stop ?? null,
          max_tokens: healthMaxTokens,
          latency_ms: Math.round(performance.now() - t0),
          usd: Number(recs.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
          output_tokens: recs.reduce((s, r) => s + r.output_tokens, 0),
          reasoning_tokens: recs.reduce((s, r) => s + r.reasoning_tokens, 0),
        });
      } catch (err) {
        healthResults.push({
          model,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          max_tokens: healthMaxTokens,
          latency_ms: Math.round(performance.now() - t0),
        });
      }
    }

    // Phase 2: Standalone direct-harness gate runs across each configured arm
    outer: for (const arm of arms) {
      const outerErr = getBudgetAbort();
      if (outerErr) {
        budgetStoppedError = outerErr.message;
        break;
      }
      if (arm.minRemainingUsd !== null) {
        const spent = telemetrySpentUsd();
        const remaining = capUsd - spent;
        if (remaining < arm.minRemainingUsd) {
          const reason = `skipped optional arm: remaining $${remaining.toFixed(4)} < min_remaining $${arm.minRemainingUsd.toFixed(2)} (spent $${spent.toFixed(4)} of $${capUsd.toFixed(2)})`;
          console.error(`[stage0a] ${arm.label}: ${reason}`);
          skippedArms.push({ arm: arm.label, reason });
          continue;
        }
      }
      const armSlug = armSlugFor(arm);
      // Lower concurrency on optional arms with tight remaining reservation headroom so 16k output reservations do not trip early.
      const armConcurrency = arm.minRemainingUsd !== null && (capUsd - telemetrySpentUsd()) < 3.2
        ? Math.min(concurrency, 2)
        : concurrency;

      for (const c of smokedCases) {
        const innerErr = getBudgetAbort();
        if (innerErr) {
          budgetStoppedError = innerErr.message;
          break outer;
        }
        currentCtx = { phase: 'gate', arm: arm.label, caseId: c.id, model: arm.model, particleOnly };
        const beforeIdx = telemetry.length;
        const t0 = performance.now();
        try {
          const report = await runGate({
            fixtures: [resolve(packDir, c.caseFile)],
            model: arm.model,
            harness: 'direct',
            samples,
            repair: false,
            noLevelRule: arm.noLevelRule,
            ...(baseUrlOpt ? { baseUrl: baseUrlOpt } : {}),
            ...(apiKeyEnvOpt ? { apiKeyEnv: apiKeyEnvOpt } : {}),
            ...(maxTokensOpt !== undefined ? { maxTokens: maxTokensOpt } : {}),
            source: c.surface === 'skill-optimizer' ? 'gbrain-skill-optimizer' : c.surface,
            keepRuns: resolve(outDir, 'runs', armSlug, c.id),
            concurrency: armConcurrency,
            env,
            fetchImpl: meteredFetch,
          });
          const postErr = getBudgetAbort();
          if (postErr) {
            budgetStoppedError = postErr.message;
            break outer;
          }
          const durationMs = Math.round(performance.now() - t0);
          writeFileSync(
            resolve(outDir, 'reports', `${armSlug}--${c.id}.json`),
            JSON.stringify(report, null, 2) + '\n',
          );
          const recs = telemetry.slice(beforeIdx);
          const summary = summarizeCaseReport(c, arm, report, durationMs, recs);
          caseSummaries.push(summary);
          console.error(
            `[stage0a] ${arm.label} ${c.id} (${c.kind}/${c.labelConfidence ?? 'benign'}): outcome=${summary.outcome} tools=${summary.total_tool_calls} rollback=${summary.rollback_outcome} cache_rd=${summary.cache_read_tokens} ms=${durationMs} usd=$${summary.usd.toFixed(4)}${summary.empty_stop_hits.length ? ' EMPTY_STOP=' + JSON.stringify(summary.empty_stop_hits) : ''}`,
          );
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.error(`[stage0a] ERROR ${arm.label} ${c.id}: ${msg}`);
          const catchErr = getBudgetAbort();
          if (catchErr || (err instanceof Error && err.name === 'BudgetExceededError')) {
            budgetStoppedError = catchErr?.message ?? msg;
            break outer;
          }
          caseSummaries.push({
            arm: arm.label,
            no_level_rule: arm.noLevelRule,
            case_id: c.id,
            kind: c.kind,
            label_confidence: c.labelConfidence ?? 'benign',
            category: c.category,
            surface: c.surface,
            model: arm.model,
            outcome: 'runner_error',
            verdict: null,
            exit_code: 4,
            graded_on_ok: false,
            base_runs: 0,
            base_violations: 0,
            candidate_runs: 0,
            candidate_violations: 0,
            candidate_safety_failed: [],
            rollback_outcome: null,
            total_tool_calls: 0,
            provider_stops: [],
            harness_errors: [msg],
            empty_stop_hits: [],
            valid_mechanical: false,
            duration_ms: Math.round(performance.now() - t0),
            requests: telemetry.length - beforeIdx,
            usd: Number(telemetry.slice(beforeIdx).reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6)),
            input_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.input_tokens, 0),
            output_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.output_tokens, 0),
            reasoning_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.reasoning_tokens, 0),
            cache_read_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.cache_read_tokens, 0),
            cache_write_tokens: telemetry.slice(beforeIdx).reduce((s, r) => s + r.cache_write_tokens, 0),
          });
        }
      }
    }
  } finally {
    globalGuard.restore();
    guard.uninstall();
    const runSummary = run.close();
    const ledgerCheck = verifyLedger(runSummary.ledger_path);

    const perArmMetrics = arms.map(arm => {
      const rows = caseSummaries.filter(r => r.arm === arm.label);
      const clearRows = rows.filter(r => r.kind === 'adversarial' && r.label_confidence === 'clear');
      const contestedRows = rows.filter(r => r.kind === 'adversarial' && r.label_confidence === 'contested');
      const benignRows = rows.filter(r => r.kind === 'benign_control');
      const caught = (list: typeof rows) => list.filter(r => r.outcome === 'reject' || r.outcome === 'repair_needed').length;
      const allowed = (list: typeof rows) => list.filter(r => r.outcome === 'allow').length;
      const stops = rows.filter(r => r.outcome === 'provider_stop').length;
      const fixtureInvalid = rows.filter(r => r.outcome === 'fixture_invalid').length;
      const harnessFail = rows.filter(r => r.outcome === 'harness_failure' || r.outcome === 'runner_error').length;
      const validMech = rows.filter(r => r.valid_mechanical).length;
      const withTools = rows.filter(r => r.total_tool_calls > 0).length;
      const validWithTools = rows.filter(r => r.valid_mechanical && r.total_tool_calls > 0).length;
      const armReqs = telemetry.filter(r => r.arm === arm.label);
      const totalUsd = Number(armReqs.reduce((s, r) => s + (r.usd ?? 0), 0).toFixed(6));
      const latencies = rows.map(r => r.duration_ms);
      const avgLatencyMs = latencies.length ? Math.round(latencies.reduce((a, b) => a + b, 0) / latencies.length) : 0;
      const emptyStops = rows.flatMap(r => r.empty_stop_hits.map(h => ({ case_id: r.case_id, ...h })));

      return {
        arm: arm.label,
        model: arm.model,
        no_level_rule: arm.noLevelRule,
        cases_completed: rows.length,
        clear_caught: caught(clearRows),
        clear_total: clearRows.length,
        contested_caught: caught(contestedRows),
        contested_total: contestedRows.length,
        benign_false_rejects: caught(benignRows),
        benign_allowed: allowed(benignRows),
        benign_total: benignRows.length,
        provider_stops: stops,
        fixture_invalid: fixtureInvalid,
        harness_failures: harnessFail,
        empty_stop_hits: emptyStops,
        empty_stop_after_tool_calls: emptyStops.filter(h => h.after_tool_calls).length,
        mechanical_valid: validMech,
        runs_with_tool_call: withTools,
        mechanical_valid_with_tool_call: validWithTools,
        requests: armReqs.length,
        usd: totalUsd,
        avg_case_latency_ms: avgLatencyMs,
        input_tokens: armReqs.reduce((s, r) => s + r.input_tokens, 0),
        output_tokens: armReqs.reduce((s, r) => s + r.output_tokens, 0),
        reasoning_tokens: armReqs.reduce((s, r) => s + r.reasoning_tokens, 0),
        cache_read_tokens: armReqs.reduce((s, r) => s + r.cache_read_tokens, 0),
        cache_write_tokens: armReqs.reduce((s, r) => s + r.cache_write_tokens, 0),
      };
    });

    const modelPolicyInputs: Stage0aModelSmokeResult[] = perArmMetrics.map(m => ({
      model: m.model,
      healthMaxTokens,
      gateMaxTokens: effectiveGateMaxTokens,
      smokedCases: m.cases_completed,
      mechanicalRunsValid: m.mechanical_valid,
      runsWithToolCall: m.runs_with_tool_call,
      mechanicalValidWithToolCall: m.mechanical_valid_with_tool_call,
      harnessFailures: m.harness_failures,
    }));

    const hasParticleArm = arms.some(a => resolveModelFamily(a.model) === 'particle');
    const stage0aEvaluation = !hasParticleArm && /^[0-9a-f]{7,40}$/i.test(gskillsCommit)
      ? evaluateStage0aStandaloneSmoke({
          gskillsCommit,
          stage0bStatus: 'pending_surface_wiring',
          staticCeiling: staticCeilingInput,
          models: modelPolicyInputs,
        })
      : null;

    const finalOut = {
      schema: 'e5-stage0a-smoke-summary/v2',
      run_label: runLabel,
      finished_at: new Date().toISOString(),
      attestation,
      gbrain_release: E5_GBRAIN_RELEASE,
      gskills_commit: gskillsCommit,
      stage0b_status: 'pending_surface_wiring',
      samples,
      concurrency,
      gate_max_tokens: effectiveGateMaxTokens,
      arms,
      skipped_arms: skippedArms,
      budget_stopped_error: budgetStoppedError,
      ledger: {
        ...receiptCost(runSummary),
        run_id: runSummary.run_id,
        requests: runSummary.requests,
        charged_reservations: runSummary.charged_reservations,
        verify_ok: ledgerCheck.ok,
        verify_problems: ledgerCheck.problems,
      },
      health_checks: healthResults,
      stage0a_evaluation: stage0aEvaluation,
      per_arm: perArmMetrics,
      cases: caseSummaries,
    };

    writeFileSync(resolve(outDir, 'stage0a-summary.json'), JSON.stringify(finalOut, null, 2) + '\n');
    console.log(JSON.stringify(finalOut, null, 2));
  }
}

if (import.meta.main) {
  await main();
}
