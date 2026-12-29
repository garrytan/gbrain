/**
 * gbrain eval cross-modal — multi-model quality gate (v0.27.x).
 *
 * Three different-provider frontier models score the OUTPUT against the TASK
 * on a fixed dimension list. Verdict: PASS (exit 0) / FAIL (exit 1) /
 * INCONCLUSIVE (exit 2; <2/3 model successes).
 *
 * Reuses `src/core/ai/gateway.ts` for provider config + auth (T1+T2). Bypasses
 * `connectEngine()` via the cli.ts no-DB branch (T3=A) so onboarding works
 * before `gbrain init`. Receipts are bound to (slug, SKILL.md sha-8) so
 * `gbrain skillify check` can detect stale audits (T10=A).
 *
 * Cost guardrails (T11=B):
 *   - Default cycles = 3 in TTY, 1 in non-TTY (limits scripted bulk spend).
 *   - Cost-estimate prints to stderr before each cycle.
 *   - `--budget-usd` hard cap is a v0.27.x follow-up TODO.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { createHash } from 'crypto';

import { configPath, gbrainPath, loadConfig } from '../core/config.ts';
import { configureGateway, discoverBeforeOpenAICall, getChatFallbackChain, getChatModel, isAvailable } from '../core/ai/gateway.ts';
import { getGatewayModelSource } from '../core/ai/gateway-model-sources.ts';
import { latestOpenAIFrontierAstra } from '../core/ai/openai-latest.ts';
import { getRecipe } from '../core/ai/recipes/index.ts';
import { frontierModel } from '../core/eval/frontier-models.ts';
import { chatKeyStopped, PROVIDER_TIER_DEFAULTS } from '../core/model-config.ts';
import { buildGatewayConfig } from '../core/ai/build-gateway-config.ts';
import { runWithLimit } from '../core/worker-pool.ts';
import { resolveCycleDefault, cycleDefaultSuffix } from '../core/eval/cycle-default.ts';
import {
  CROSS_MODAL_OPENAI_FRONTIER_MODEL,
  crossModalCapFloorMicros,
  DEFAULT_DIMENSIONS,
  DEFAULT_SLOTS,
  ESTIMATED_INPUT_TOKENS,
  estimateCost,
  estimateCrossModalPromptTokens,
  estimateSlotCallMicros,
  priceCrossModalCallMicros,
  runEval,
  unpricedCrossModalCapMessage,
} from '../core/cross-modal-eval/runner.ts';
import { priceFor, type PricingOverrides } from '../core/budget/reservation-cost.ts';
import type { CrossModalPricingOverridesResult } from '../core/cycle/nightly-probe-routes.ts';
import type {
  ProgressEvent,
  RunEvalOpts,
  RunEvalResult,
  SlotConfig,
} from '../core/cross-modal-eval/runner.ts';
import type { ParsedModelResult } from '../core/cross-modal-eval/json-repair.ts';
import { splitProviderModelId } from '../core/model-id.ts';

const HELP = `gbrain eval cross-modal — multi-model quality gate

USAGE:
  gbrain eval cross-modal --task "<description>" --output <path-or-skill-slug> [flags]
  gbrain eval cross-modal --batch <jsonl> [--limit N] [--output <receipt-path>] [flags]   (v0.40.1.0 Track D)

REQUIRED (single-task mode):
  --task "..."             What the OUTPUT was meant to achieve.
  --output <path>          File whose content gets scored. Pass a skill slug
                           shortcut (e.g. \`--output skills/my-skill/SKILL.md\`)
                           to bind the receipt to that skill (T10).

REQUIRED (batch mode, v0.40.1.0 Track D / T3):
  --batch <jsonl>          LongMemEval-shape JSONL (output of \`gbrain eval
                           longmemeval --output\`). Each row: {question, hypothesis,
                           question_id, ...}. Summary rows (kind:by_type_summary)
                           are filtered out. Mutually exclusive with --task.

BATCH FLAGS:
  --limit N                Slice the first N rows (default up to 10, capped to fit --max-usd when --limit and --yes are omitted).
  --concurrent N           Semaphore cap; max N questions in-flight at once
                           (default 3, ceiling = 3 questions x 3 model slots =
                           9 parallel API calls). Per D6.
  --max-usd FLOAT          Refuse to start if estimated cost exceeds this
                           ceiling without --yes (default 5.00). Per D10.
  --yes                    Bypass the --max-usd refusal. Required for
                           non-interactive (CI / cron) runs over the budget.
  --output PATH            Where to write the SUMMARY receipt (NOT where to
                           read agent response). Default:
                           ~/.gbrain/eval-receipts/cross-modal-batch-<sha8>.json

FLAGS:
  --slug <name>            Receipt filename slug. Defaults to inferred slug
                           from --output path (skills/<slug>/SKILL.md → <slug>),
                           or a content sha for ad-hoc inputs.
  --dimensions "d1,d2,..." Comma-separated dimension list. Default: 5 standard
                           dimensions (goal, depth, sourcing, specificity, useful).
  --cycles N               1-3. Default: 3 in TTY, 1 in non-TTY (T11). Each
                           cycle is 3 model calls; verdict aggregates over them.
  --slot-a-model <id>      Override default '${DEFAULT_SLOTS[0]!.model}'.
  --slot-b-model <id>      Override default '${DEFAULT_SLOTS[1]!.model}'.
  --slot-c-model <id>      Override default '${DEFAULT_SLOTS[2]!.model}'.
  --receipt-dir <path>     Default: gbrainPath('eval-receipts').
  --max-tokens N           Output token budget per call. Default: 4000.
  --json                   Emit final aggregate as JSON to stdout (progress to stderr).
  --help, -h               Show this help.

EXIT CODES:
  0  PASS  — every dim mean >=7 AND no model scored any dim <5.
  1  FAIL  — at least one dim mean <7 OR at least one model scored a dim <5.
  2  INCONCLUSIVE — fewer than 2/3 models returned parseable scores. Receipt
     is still written for forensics; the gate is not authoritative.

CONFIGURATION:
  Models resolve via the gbrain AI gateway. Configure with:
    gbrain providers test            # see what's configured
    gbrain config                    # set keys
  Or set env vars: OPENAI_API_KEY, ANTHROPIC_API_KEY, GOOGLE_GENERATIVE_AI_API_KEY,
  TOGETHER_API_KEY, etc. The gateway reads from \`~/.gbrain/config.json\` plus
  process.env.

EXAMPLES:
  gbrain eval cross-modal \\
    --task "Skillify SKILL.md teaches the 11-item meta-skill checklist" \\
    --output skills/skillify/SKILL.md

  gbrain eval cross-modal \\
    --task "PR description sells the value of cross-modal eval" \\
    --output /tmp/pr-description.md \\
    --cycles 1
`;

interface ParsedArgs {
  help: boolean;
  task?: string;
  output?: string;
  slug?: string;
  dimensions?: string[];
  cycles?: number;
  slotAModel?: string;
  slotBModel?: string;
  slotCModel?: string;
  receiptDir?: string;
  maxTokens?: number;
  json: boolean;
  // v0.40.1.0 Track D / T3 — batch mode over LongMemEval-shape JSONL.
  batch?: string;
  limit?: number;
  concurrent?: number;
  maxUsd?: number;
  yes: boolean;
}

function parseArgs(args: string[]): ParsedArgs {
  const out: ParsedArgs = { help: false, json: false, yes: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    const next = args[i + 1];
    switch (arg) {
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--task':
        if (next === undefined) break;
        out.task = next;
        i++;
        break;
      case '--output':
        if (next === undefined) break;
        out.output = next;
        i++;
        break;
      case '--batch':
        if (next === undefined) break;
        out.batch = next;
        i++;
        break;
      case '--limit':
        if (next === undefined) break;
        out.limit = parseIntStrict(next);
        i++;
        break;
      case '--concurrent':
        if (next === undefined) break;
        out.concurrent = parseIntStrict(next);
        i++;
        break;
      case '--max-usd':
        if (next === undefined) break;
        out.maxUsd = parseFloatStrict(next);
        i++;
        break;
      case '--yes':
        out.yes = true;
        break;
      case '--slug':
        if (next === undefined) break;
        out.slug = next;
        i++;
        break;
      case '--dimensions':
        if (next === undefined) break;
        out.dimensions = next.split(',').map(s => s.trim()).filter(Boolean);
        i++;
        break;
      case '--cycles':
        if (next === undefined) break;
        out.cycles = parseIntStrict(next);
        i++;
        break;
      case '--slot-a-model':
        if (next === undefined) break;
        out.slotAModel = next;
        i++;
        break;
      case '--slot-b-model':
        if (next === undefined) break;
        out.slotBModel = next;
        i++;
        break;
      case '--slot-c-model':
        if (next === undefined) break;
        out.slotCModel = next;
        i++;
        break;
      case '--receipt-dir':
        if (next === undefined) break;
        out.receiptDir = next;
        i++;
        break;
      case '--max-tokens':
        if (next === undefined) break;
        out.maxTokens = parseIntStrict(next);
        i++;
        break;
      case '--json':
        out.json = true;
        break;
    }
  }
  return out;
}

function parseIntStrict(s: string): number {
  const m = String(s).trim();
  if (!/^\d+$/.test(m)) {
    throw new Error(`expected positive integer, got: ${s}`);
  }
  return parseInt(m, 10);
}

function parseFloatStrict(s: string): number {
  const m = String(s).trim();
  const n = Number(m);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`expected non-negative number, got: ${s}`);
  }
  return n;
}

// v0.41.15.0 (T4) — `runWithLimit` migrated to the shared worker-pool
// helper at src/core/worker-pool.ts. Re-exported here so callers that
// import from eval-cross-modal.ts keep working without a shim. The
// helper's API is opts-object shape — callers that built against the
// pre-v0.41.15 positional signature must update at the call site
// (no back-compat overload; codex #15).
export { runWithLimit };

function inferSlugFromOutputPath(path: string): string | undefined {
  // skills/<slug>/SKILL.md or .../skills/<slug>/...
  const m = path.replace(/\\/g, '/').match(/(?:^|\/)skills\/([^/]+)\/SKILL\.md$/);
  return m ? m[1] : undefined;
}

function isTTY(): boolean {
  return Boolean(process.stdout.isTTY);
}

/**
 * Configure the AI gateway from `~/.gbrain/config.json` + process.env.
 *
 * Mirrors the body of `cli.ts:connectEngine()` minus the DB connect — we call
 * this from the no-DB branch so the gateway is ready when runEval starts.
 * Returns true on success; false (and prints a hint) when no config is found.
 */
function configureGatewayForCli(): boolean {
  const config = loadConfig();
  if (!config) {
    // No config file is fine for the eval command — env vars alone may serve.
    // We still call configureGateway so gateway recipes can read the env map.
    configureGateway({
      embedding_model: undefined,
      embedding_dimensions: undefined,
      expansion_model: undefined,
      chat_model: undefined,
      chat_fallback_chain: undefined,
      base_urls: undefined,
      provider_chat_options: undefined,
      env: { ...process.env },
    });
    return true;
  }
  configureGateway(buildGatewayConfig(config));
  return true;
}

/**
 * #4636: the default slots are three DISTINCT frontier providers, which a
 * single-provider install can never serve — the 3-slot panel misses its
 * 2-model quorum and every nightly quality-probe run lands as a false
 * ERROR/INCONCLUSIVE. For each slot the caller did NOT explicitly override,
 * substitute the gateway's configured chat model when the slot default's
 * provider is unusable (missing key / unknown recipe) AND the configured
 * model itself is usable. Explicit `--slot-*-model` flags always win, an
 * install with all three default providers keyed is untouched, and when no
 * configured model is usable either the defaults stay (the run surfaces the
 * existing no-provider error). Call only once the gateway is configured
 * (configureGatewayForCli(), or the caller's own under useConfiguredGateway).
 * `log` receives the one line per substituted slot (default: stderr).
 *
 * Exported for the hermetic unit test (the batch DI seam skips gateway
 * configuration entirely, so the policy is pinned at this boundary) and for
 * `gbrain models`, which reports the nightly probe's panel with a silent log.
 */
export function substituteUnavailableDefaultSlots(
  slots: SlotConfig[],
  explicit: Record<string, string | undefined>,
  log: (line: string) => void = line => { process.stderr.write(line); },
): SlotConfig[] {
  let fallback: string | null = null;
  let fallbackChain: string[] = [];
  try {
    const configured = getChatModel();
    if (isAvailable('chat', configured)) fallback = configured;
    fallbackChain = getChatFallbackChain().filter(m => isAvailable('chat', m));
  } catch {
    /* gateway unconfigured — leave the defaults in place */
  }
  if (!fallback) return slots;

  const providerFamily = (modelId: string): string | null => {
    const p = splitProviderModelId(modelId).provider;
    return p === 'claude-cli' ? 'anthropic' : p;
  };
  const canonicalModelKey = (modelId: string): string => {
    const { provider, model } = splitProviderModelId(modelId);
    const resolvedModel = (provider ? getRecipe(provider)?.aliases?.[model] : undefined) ?? model;
    const fam = providerFamily(modelId);
    // Opus 5.5 and Opus 5.6 are one judge: an install's older chat model never takes a second seat beside the panel's newer one.
    const claude = fam === 'anthropic' ? /^claude-(opus|sonnet|haiku|fable)-/.exec(resolvedModel)?.[1] : undefined;
    if (claude) return `anthropic:${claude}`;
    return fam ? `${fam}:${resolvedModel}` : resolvedModel;
  };

  const usedModelKeys = new Set<string>();
  const usedProviders = new Set<string>();
  for (const s of slots) {
    if (explicit[s.id] || isAvailable('chat', s.model)) {
      usedModelKeys.add(canonicalModelKey(s.model));
      const p = providerFamily(s.model);
      if (p) usedProviders.add(p);
    }
  }

  const providerDeepDefaults: string[] = [];
  const providerReasoningDefaults: string[] = [];
  const availableFamilies = new Set<string>();
  for (const s of slots) {
    if (isAvailable('chat', s.model)) {
      const fam = providerFamily(s.model);
      if (fam) availableFamilies.add(fam);
    }
  }
  const discoveredOpenAIFrontier = latestOpenAIFrontierAstra();
  for (const entry of PROVIDER_TIER_DEFAULTS) {
    const deep = entry.provider === 'openai'
      ? (discoveredOpenAIFrontier === null ? entry.tiers('deep') : (discoveredOpenAIFrontier ?? CROSS_MODAL_OPENAI_FRONTIER_MODEL))
      : entry.provider === 'anthropic' ? frontierModel('anthropic/opus') : entry.tiers('deep');
    if (isAvailable('chat', deep)) {
      providerDeepDefaults.push(deep);
      const fam = providerFamily(deep);
      if (fam) availableFamilies.add(fam);
    }
    const reasoning = entry.provider === 'anthropic' ? frontierModel('anthropic/sonnet') : entry.tiers('reasoning');
    if (isAvailable('chat', reasoning)) providerReasoningDefaults.push(reasoning);
  }
  const hasMultiKeyedProviders = availableFamilies.size >= 2;
  const chatIsImplicitTierDefault = getGatewayModelSource('chat', fallback)?.source === 'tier_default';

  const pickSubstitute = (): { model: string; viaConfigured: boolean } => {
    // 1. Prefer an available model from a provider family not yet on the panel
    //    so multi-provider installs (e.g. OpenAI + Anthropic) keep distinct
    //    judges instead of duplicating the configured chat model across slots.
    //    When the gateway chat model is an implicit tier_default (not a user
    //    pin), prefer the provider's frontier substitute before falling back to
    //    the implicit chat default so unpinned multi-provider installs (e.g.
    //    Google + OpenAI + DeepSeek) select Astra over Sol.
    const unrepresentedCandidates =
      hasMultiKeyedProviders && chatIsImplicitTierDefault
        ? [...fallbackChain, ...providerDeepDefaults, fallback!]
        : [fallback!, ...fallbackChain, ...providerDeepDefaults];
    for (const candidate of unrepresentedCandidates) {
      const p = providerFamily(candidate);
      if (p && !usedProviders.has(p) && !usedModelKeys.has(canonicalModelKey(candidate))) {
        return { model: candidate, viaConfigured: candidate === fallback };
      }
    }
    // 2. Next, prefer a configured/fallback model (and secondary tier when
    //    multiple provider families are keyed, e.g. Google + Anthropic) whose
    //    canonical model is not yet assigned to another slot.
    const distinctCandidates = hasMultiKeyedProviders
      ? [fallback!, ...fallbackChain, ...providerDeepDefaults, ...providerReasoningDefaults]
      : [fallback!, ...fallbackChain];
    for (const candidate of distinctCandidates) {
      if (!usedModelKeys.has(canonicalModelKey(candidate))) {
        return { model: candidate, viaConfigured: candidate === fallback };
      }
    }
    // 3. Single-provider last resort: use the configured chat model (#4636).
    return { model: fallback!, viaConfigured: true };
  };

  return slots.map(s => {
    if (explicit[s.id] || isAvailable('chat', s.model) || chatKeyStopped(s.model)) return s;
    const chosen = pickSubstitute();
    usedModelKeys.add(canonicalModelKey(chosen.model));
    const chosenProvider = providerFamily(chosen.model);
    if (chosenProvider) usedProviders.add(chosenProvider);
    const desc = chosen.viaConfigured
      ? `the configured chat model ${chosen.model}`
      : `available provider model ${chosen.model}`;
    log(
      `[eval cross-modal] slot ${s.id} default ${s.model} has no usable provider here; ` +
      `using ${desc} instead (#4636).\n`,
    );
    return { ...s, model: chosen.model };
  });
}

async function resolveAvailableDefaultSlots(
  slots: SlotConfig[],
  explicit: Record<string, string | undefined>,
  log?: (line: string) => void,
): Promise<SlotConfig[]> {
  const pending: string[] = [];
  const firstPass = substituteUnavailableDefaultSlots(slots, explicit, line => { pending.push(line); });
  const autoOpenAI = firstPass.find(
    (s, i) => !explicit[s.id] && slots[i]?.model !== s.model && splitProviderModelId(s.model).provider === 'openai',
  );
  if (autoOpenAI) {
    await discoverBeforeOpenAICall(autoOpenAI.model);
    return substituteUnavailableDefaultSlots(slots, explicit, log);
  }
  const emit = log ?? (line => { process.stderr.write(line); });
  for (const line of pending) emit(line);
  return firstPass;
}

/**
 * v0.40.1.0 Track D / T3 (per D5) — DI seam for hermetic batch tests.
 * Mirrors the `runEvalLongMemEval(args, {client?})` pattern at
 * eval-longmemeval.ts:299. Default code path uses the imported runEval;
 * tests pass `opts.runEval` returning canned RunEvalResult.
 */
export interface RunCrossModalOpts {
  runEval?: typeof runEval;
  pricingOverrides?: PricingOverrides;
  pricingOverridesLoader?: () => Promise<PricingOverrides | CrossModalPricingOverridesResult | undefined>;
  configPath?: string;
  /**
   * #5872: the caller already configured the gateway from its brain (the
   * nightly probe inside the autopilot daemon). Skip configureGatewayForCli(),
   * which would rebuild the process-global gateway from the file plane and
   * drop the brain-resolved chat model; the chat-provider gate and the #4636
   * substitution still run, in batch mode even with an injected `runEval`.
   */
  useConfiguredGateway?: boolean;
  /**
   * #6486: the brain's `models.eval.cross_modal.slot_{a,b,c}` pins, read
   * only when some slot has no `--slot-*-model` flag. `src/cli/main.ts`
   * passes a fail-open probe-only read of the configured brain; a reader
   * that throws (no brain, brain busy) leaves the defaults in place.
   */
  slotConfig?: () => Promise<Partial<Record<'A' | 'B' | 'C', string>>>;
}

type SlotFlags = Pick<ParsedArgs, 'slotAModel' | 'slotBModel' | 'slotCModel'>;
type SlotPins = Partial<Record<'A' | 'B' | 'C', string>>;

/** Per slot: `--slot-<x>-model` flag → brain pin → DEFAULT_SLOTS (#6486). */
export function resolveSlotModels(flags: SlotFlags, pins: SlotPins): SlotConfig[] {
  const pin = (id: 'A' | 'B' | 'C') => pins[id]?.trim() || undefined;
  return [
    { id: 'A', model: flags.slotAModel ?? pin('A') ?? DEFAULT_SLOTS[0]!.model },
    { id: 'B', model: flags.slotBModel ?? pin('B') ?? DEFAULT_SLOTS[1]!.model },
    { id: 'C', model: flags.slotCModel ?? pin('C') ?? DEFAULT_SLOTS[2]!.model },
  ];
}

/** The pins to consult: none when every slot is flagged, and a throwing reader counts as no pins. */
function isOverridesResult(value: unknown): value is CrossModalPricingOverridesResult {
  if (!value || typeof value !== 'object' || !('status' in value)) return false;
  const s = (value as { status?: unknown }).status;
  return s === 'loaded' || s === 'absent' || s === 'unreadable';
}

function isConfigFileUnreadable(cfgPath: string): boolean {
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, 'utf-8'));
    return typeof parsed !== 'object' || parsed === null || Array.isArray(parsed);
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

async function resolvePricingOverrides(opts: RunCrossModalOpts): Promise<CrossModalPricingOverridesResult> {
  if (opts.pricingOverrides !== undefined) return { status: 'loaded', overrides: opts.pricingOverrides };
  if (!opts.pricingOverridesLoader) return { status: 'absent' };
  try {
    const res = await opts.pricingOverridesLoader();
    if (res === undefined) return { status: 'absent' };
    if (isOverridesResult(res)) {
      if (res.status === 'absent' && res.noBrain && isConfigFileUnreadable(opts.configPath ?? configPath())) {
        return { status: 'unreadable', reason: 'brain config file could not be read or parsed' };
      }
      return res;
    }
    return { status: 'loaded', overrides: res };
  } catch (err) {
    const msg = (err instanceof Error ? err.message : String(err)).replace(/:\/\/[^/\s@]+@/g, '://***@');
    return { status: 'unreadable', reason: msg.replace(/\s+/g, ' ').trim().slice(0, 180) || 'unknown read error' };
  }
}

async function resolveBatchPricingOverrides(
  opts: RunCrossModalOpts,
  maxUsd: number,
  yes: boolean,
): Promise<{ ok: true; overrides: PricingOverrides | undefined } | { ok: false }> {
  const res = await resolvePricingOverrides(opts);
  if (res.status !== 'unreadable') return { ok: true, overrides: res.status === 'loaded' ? res.overrides : undefined };
  if (!yes) {
    process.stderr.write(
      `Error: cannot verify saved pricing.overrides (${res.reason}), so the $${maxUsd.toFixed(2)} cost cap ` +
      `can't be safely enforced without risking undercounting a higher configured rate. ` +
      `Unlock or repair the brain database and inspect overrides with: gbrain pricing list ` +
      `(or gbrain config get pricing.overrides) — then retry, or pass --yes to bypass cap enforcement.\n`,
    );
    return { ok: false };
  }
  process.stderr.write(`[eval cross-modal batch] warning: could not read pricing.overrides (${res.reason}); cost estimate may be incomplete.\n`);
  return { ok: true, overrides: undefined };
}

async function readSlotPins(flags: SlotFlags, read: RunCrossModalOpts['slotConfig']): Promise<SlotPins> {
  if (!read || (flags.slotAModel && flags.slotBModel && flags.slotCModel)) return {};
  try {
    return await read();
  } catch (err) {
    process.stderr.write(`[eval cross-modal] could not read models.eval.cross_modal.slot_* from the brain (${err instanceof Error ? err.message : String(err)}); using the default slots.\n`);
    return {};
  }
}

export async function runEvalCrossModal(args: string[], opts: RunCrossModalOpts = {}): Promise<number> {
  const parsed = parseArgs(args);

  if (parsed.help) {
    process.stdout.write(HELP);
    return 0;
  }

  // v0.40.1.0 Track D / T3 — --batch vs --task mutex.
  if (parsed.batch && parsed.task) {
    process.stderr.write('Error: --batch and --task are mutually exclusive\n');
    return 1;
  }

  // Batch path — short-circuit before the single-task validation below.
  if (parsed.batch) {
    return runBatchMode(parsed, opts);
  }

  if (!parsed.task) {
    process.stderr.write('Error: --task "<description>" is required (or --batch <jsonl>)\n\n');
    process.stderr.write(HELP);
    return 1;
  }
  if (!parsed.output) {
    process.stderr.write('Error: --output <path> is required\n\n');
    process.stderr.write(HELP);
    return 1;
  }

  if (!existsSync(parsed.output)) {
    process.stderr.write(`Error: --output path not found: ${parsed.output}\n`);
    return 1;
  }

  const outputContent = readFileSync(parsed.output, 'utf-8');
  if (outputContent.trim().length === 0) {
    process.stderr.write(`Error: --output file is empty: ${parsed.output}\n`);
    return 1;
  }

  const slug = parsed.slug ?? inferSlugFromOutputPath(parsed.output);
  // #1784: resolve the cycle default once; annotate the cost banner below when
  // it's the silent non-TTY fallback so the 1-vs-3 difference isn't a surprise.
  const cycleDef = resolveCycleDefault(parsed.cycles, isTTY());
  const cycles = cycleDef.cycles;
  const dimensions = parsed.dimensions ?? DEFAULT_DIMENSIONS;
  const receiptDir = parsed.receiptDir ?? gbrainPath('eval-receipts');
  const maxTokens = parsed.maxTokens ?? 4000;

  const pins = await readSlotPins(parsed, opts.slotConfig);
  let slots: SlotConfig[] = resolveSlotModels(parsed, pins);

  // Configure the AI gateway. Without this, every chat() call throws
  // "AI gateway is not configured" because the cli.ts no-DB branch skips
  // connectEngine (T3=A).
  if (!opts.useConfiguredGateway) configureGatewayForCli();

  // Probe whether the gateway can serve `chat`. If not, we can't run.
  if (!isAvailable('chat')) {
    process.stderr.write(
      'Error: AI gateway has no usable chat provider. ' +
        'Configure one of OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY ' +
        'in your shell or run `gbrain config` to set keys.\n',
    );
    return 1;
  }
  // #4636: swap unusable frontier defaults for the configured chat model
  // (before the cost estimate so the banner prices what actually runs).
  slots = await resolveAvailableDefaultSlots(slots, {
    A: parsed.slotAModel ?? pins.A, B: parsed.slotBModel ?? pins.B, C: parsed.slotCModel ?? pins.C,
  });

  // Cost estimate (T11=B).
  const inputTokens = Math.max(ESTIMATED_INPUT_TOKENS, estimateCrossModalPromptTokens(parsed.task, dimensions, outputContent));
  const overridesRes = await resolvePricingOverrides(opts);
  if (overridesRes.status === 'unreadable') {
    process.stderr.write(`[eval cross-modal] warning: could not read pricing.overrides (${overridesRes.reason}); cost estimate may be incomplete.\n`);
  }
  const pricingOverrides = overridesRes.status === 'loaded' ? overridesRes.overrides : undefined;
  const cost = estimateCost(slots, cycles, maxTokens, inputTokens, pricingOverrides);
  process.stderr.write(
    `[eval cross-modal] estimated cost: ~$${cost.perCycleUSD.toFixed(2)}/cycle, ` +
      `~$${cost.perRunMaxUSD.toFixed(2)} max for ${cycles} cycle(s)${cycleDefaultSuffix(cycleDef)}.\n`,
  );
  for (const note of cost.notes) {
    process.stderr.write(`[eval cross-modal] note: ${note}\n`);
  }

  // Progress reporter (stderr only).
  const onProgress = (ev: ProgressEvent) => {
    switch (ev.kind) {
      case 'cycle_start':
        process.stderr.write(`[eval cross-modal] cycle ${ev.cycle}/${ev.total} starting...\n`);
        break;
      case 'slot_done': {
        const status = ev.ok ? 'ok' : 'failed';
        process.stderr.write(
          `[eval cross-modal]   slot ${ev.slotId} (${ev.modelId}) ${status} in ${ev.ms}ms\n`,
        );
        break;
      }
      case 'cycle_end':
        process.stderr.write(`[eval cross-modal] cycle ${ev.cycle} verdict: ${ev.verdict}\n`);
        break;
    }
  };

  const runEvalFn = opts.runEval ?? runEval;
  let result: RunEvalResult;
  try {
    result = await runEvalFn({
      task: parsed.task,
      output: outputContent,
      slug,
      dimensions,
      slots,
      cycles,
      receiptDir,
      maxTokens,
      onProgress,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`[eval cross-modal] runtime error: ${msg}\n`);
    return 1;
  }

  // Final summary to stderr (always) + JSON to stdout (when --json).
  const verdict = result.finalAggregate.verdict;
  process.stderr.write('\n');
  process.stderr.write(`[eval cross-modal] ${result.finalAggregate.verdictMessage}\n`);
  process.stderr.write(`[eval cross-modal] receipt: ${result.finalReceiptPath}\n`);

  if (parsed.json) {
    process.stdout.write(
      JSON.stringify(
        {
          verdict,
          aggregate: result.finalAggregate,
          cycles: result.cycles.map(c => ({
            cycle: c.cycle,
            receipt_path: c.receipt_path,
            verdict: c.aggregate.verdict,
            overall: c.aggregate.overall,
          })),
          finalReceiptPath: result.finalReceiptPath,
        },
        null,
        2,
      ),
    );
    process.stdout.write('\n');
  }

  if (verdict === 'pass') return 0;
  if (verdict === 'inconclusive') return 2;
  return 1;
}

// ---------------------------------------------------------------------------
// v0.40.1.0 Track D / T3 — Batch mode over LongMemEval-shape JSONL.
//
// Reads {question, hypothesis, ...} rows, slices to --limit, fans out via
// runWithLimit semaphore, aggregates per-question verdicts into a single
// summary receipt. Per-question receipts land in a tempdir and are deleted
// at end of run (per D10 — keeps ~/.gbrain/eval-receipts/ clean).
// ---------------------------------------------------------------------------

interface BatchRow {
  question_id: string;
  question: string;
  hypothesis: string;
  /**
   * Gold answer from the benchmark dataset, when the upstream eval emits
   * it (eval-longmemeval does). Folded into the judge task so CORRECTNESS
   * is verifiable — without it a judge panel that sees only
   * {question, hypothesis} cannot validate a terse factual answer against
   * a haystack it never saw.
   */
  answer?: string;
  /** Date the question was asked, when emitted by the upstream eval (#7501). */
  question_date?: string;
}

/**
 * v0.40.1.0 Track D (codex CDX-1) — upstream-error row from
 * `gbrain eval longmemeval`. Carries `question`+`question_type` and an
 * `error` field but no usable hypothesis. Counted in the batch summary's
 * `upstream_error_count` so the denominator includes failed rows, never
 * silently dropped (which would let the gate pass on a surviving subset).
 */
interface UpstreamErrorRow {
  question_id: string;
  question: string;
  question_type?: string;
  error: string;
}

/** Build the per-question judge task string, forwarding `question_date` before the gold answer when present (#7501). */
export function buildBatchJudgeTask(row: Pick<BatchRow, 'question' | 'answer' | 'question_date'>): string {
  const parts = [row.question];
  if (row.question_date) {
    parts.push(`Question date (evaluate relative dates such as "last year", "last month", "this year", or "now" against this date): ${row.question_date}`);
  }
  if (row.answer) {
    parts.push(`Expected answer (gold label from the benchmark dataset): ${row.answer}`);
  }
  return parts.join('\n\n');
}

interface BatchReadResult {
  rows: BatchRow[];
  upstream_errors: UpstreamErrorRow[];
  malformed_count: number;
}

export interface BatchSummary {
  schema_version: 1;
  kind: 'cross_modal_batch_summary';
  timestamp: string;
  /** Sum of scored + upstream_error + malformed rows. Real denominator. */
  total: number;
  pass_count: number;
  fail_count: number;
  inconclusive_count: number;
  /** Per-question runtime errors from the cross-modal scoring layer. */
  error_count: number;
  /**
   * v0.40.1.0 Track D (codex CDX-1) — rows that arrived from the upstream
   * eval already failed (longmemeval emitted an error row with no usable
   * hypothesis). Counted in `total` so the denominator can't bypass the gate.
   */
  upstream_error_count: number;
  /**
   * v0.40.1.0 Track D (codex CDX-1) — JSONL rows that didn't have the
   * required shape (missing question or hypothesis, not a tagged error row).
   * Counted in `total`; treated as ERROR for exit precedence.
   */
  malformed_count: number;
  verdict: 'pass' | 'fail' | 'inconclusive' | 'error';
  est_cost_usd: number;
  slots: SlotConfig[];
  /**
   * The judges that scored (#5506): distinct models and providers among
   * the slots that scored at least one question, and per slot in slot
   * order the questions whose last cycle it scored.
   */
  panel: { distinct_models: number; distinct_providers: number; slot_scored_questions: number[] };
  cycles_per_question: number;
  concurrent: number;
  per_question: Array<{
    question_id: string;
    verdict: 'pass' | 'fail' | 'inconclusive' | 'error' | 'upstream_error';
    error?: string;
    final_aggregate?: unknown;
    /** Per dimension, one score per slot in slot order (null: that slot gave none). */
    slot_scores?: Record<string, Array<number | null>>;
  }>;
}

/**
 * The judge panel that scored: distinct models and distinct providers (the
 * `splitProviderModelId` provider) among the slots that scored at least one
 * question, each such model holding two or more of those slots (its votes
 * then count more than once in the aggregate), and the silent slots, which
 * scored none (for example an explicit slot key whose provider is not
 * usable here).
 */
function describeJudgePanel(slots: SlotConfig[], scoredQuestions: number[]): {
  panel: BatchSummary['panel'];
  shared: Array<{ model: string; slotIds: string[] }>;
  silent: SlotConfig[];
} {
  const judged = slots.filter((_, i) => (scoredQuestions[i] ?? 0) > 0);
  const slotIdsByModel = new Map<string, string[]>();
  for (const s of judged) slotIdsByModel.set(s.model, [...(slotIdsByModel.get(s.model) ?? []), s.id]);
  const providers = new Set(judged.map(s => splitProviderModelId(s.model).provider ?? ''));
  return {
    panel: {
      distinct_models: slotIdsByModel.size,
      distinct_providers: providers.size,
      slot_scored_questions: scoredQuestions,
    },
    shared: [...slotIdsByModel].filter(([, ids]) => ids.length > 1).map(([model, slotIds]) => ({ model, slotIds })),
    silent: slots.filter((_, i) => (scoredQuestions[i] ?? 0) === 0),
  };
}

/** Per position in the last cycle's slot list, whether that judge returned a finite score. */
function lastCycleScoredSlots(result: RunEvalResult): boolean[] {
  const last = result.cycles[result.cycles.length - 1];
  return (last?.slots ?? []).map(slot => {
    const scores = slot.ok ? (slot.parsed as ParsedModelResult | undefined)?.scores : undefined;
    return Object.values(scores ?? {}).some(e => typeof e?.score === 'number' && Number.isFinite(e.score));
  });
}

/**
 * Each dimension's scores by position in the last cycle's slot list, null
 * for a slot that errored or gave no score for it. The aggregate keeps only
 * the scores that arrived, so its `scores` shift onto the wrong judge as
 * soon as one slot misses. Dimension names match the aggregate's
 * (trimmed, lowercased). Undefined when no cycle receipt came back.
 */
function lastCycleSlotScores(result: RunEvalResult): Record<string, Array<number | null>> | undefined {
  const last = result.cycles[result.cycles.length - 1];
  if (!last) return undefined;
  const out: Record<string, Array<number | null>> = {};
  for (const dim of Object.keys(result.finalAggregate.dimensions)) {
    out[dim] = last.slots.map(slot => {
      const scores = slot.ok ? (slot.parsed as ParsedModelResult | undefined)?.scores : undefined;
      const entry = Object.entries(scores ?? {}).find(([name]) => name.trim().toLowerCase() === dim)?.[1];
      return typeof entry?.score === 'number' && Number.isFinite(entry.score) ? entry.score : null;
    });
  }
  return out;
}

function readBatchRows(path: string): BatchReadResult {
  if (!existsSync(path)) {
    throw new Error(`--batch file not found: ${path}`);
  }
  const raw = readFileSync(path, 'utf8');
  const rows: BatchRow[] = [];
  const upstream_errors: UpstreamErrorRow[] = [];
  let lineNo = 0;
  let summarySkipped = 0;
  let parseErrors = 0;
  let malformed_count = 0;
  for (const line of raw.split('\n')) {
    lineNo++;
    if (!line.trim()) continue;
    let obj: any;
    try {
      obj = JSON.parse(line);
    } catch {
      parseErrors++;
      process.stderr.write(`[eval cross-modal batch] skipping invalid JSON at line ${lineNo}\n`);
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    // Skip the by_type_summary tail row — metadata, not a question.
    if (obj.kind === 'by_type_summary') {
      summarySkipped++;
      continue;
    }
    // v0.40.1.0 Track D (codex CDX-1): upstream error rows from
    // `gbrain eval longmemeval` carry an `error` field and an empty/missing
    // hypothesis. Treat them as upstream_error verdicts in the batch summary
    // so they count in the denominator instead of silently disappearing.
    if (typeof obj.error === 'string' && obj.error.length > 0) {
      upstream_errors.push({
        question_id: typeof obj.question_id === 'string' ? obj.question_id : `line-${lineNo}`,
        question: typeof obj.question === 'string' ? obj.question : '',
        ...(typeof obj.question_type === 'string' ? { question_type: obj.question_type } : {}),
        error: obj.error,
      });
      continue;
    }
    if (typeof obj.question !== 'string' || typeof obj.hypothesis !== 'string') {
      // Row missing required fields — malformed, count it. We count instead
      // of silently dropping so the batch summary can surface the loss.
      malformed_count++;
      process.stderr.write(
        `[eval cross-modal batch] skipping malformed row at line ${lineNo}: ` +
        `missing question or hypothesis field\n`,
      );
      continue;
    }
    rows.push({
      question_id: typeof obj.question_id === 'string' ? obj.question_id : `line-${lineNo}`,
      question: obj.question,
      hypothesis: obj.hypothesis,
      ...(typeof obj.answer === 'string' && obj.answer.length > 0 ? { answer: obj.answer } : {}),
      ...(typeof obj.question_date === 'string' && obj.question_date.trim().length > 0 ? { question_date: obj.question_date.trim() } : {}),
    });
  }
  if (summarySkipped > 0) {
    process.stderr.write(`[eval cross-modal batch] filtered ${summarySkipped} summary row(s)\n`);
  }
  if (upstream_errors.length > 0) {
    process.stderr.write(
      `[eval cross-modal batch] ${upstream_errors.length} upstream-error row(s) detected; ` +
      `they will count in the batch denominator as ERROR verdicts.\n`,
    );
  }
  if (malformed_count > 0) {
    process.stderr.write(
      `[eval cross-modal batch] ${malformed_count} malformed row(s) skipped. ` +
      `Batch will FAIL — re-run upstream eval to fix.\n`,
    );
  }
  if (parseErrors > 0) {
    process.stderr.write(`[eval cross-modal batch] skipped ${parseErrors} corrupt line(s)\n`);
    // Corrupt JSON lines roll into malformed for exit-precedence purposes.
    malformed_count += parseErrors;
  }
  return { rows, upstream_errors, malformed_count };
}

function quoteBatchRow(
  row: BatchRow, dimensions: string[], slots: SlotConfig[], cycles: number, maxTokens: number, overrides?: PricingOverrides,
) {
  const task = buildBatchJudgeTask(row);
  const inputTokens = Math.max(ESTIMATED_INPUT_TOKENS, estimateCrossModalPromptTokens(task, dimensions, row.hypothesis));
  const cost = estimateCost(slots, cycles, maxTokens, inputTokens, overrides);
  const effectiveCycles = Math.min(3, Math.max(1, Math.floor(cycles)));
  const calls = slots.map(slot => estimateSlotCallMicros(slot, maxTokens, inputTokens, overrides));
  const exactMicros = calls.reduce<number>((sum, call) => sum + (call ?? 0) * effectiveCycles, 0);
  const enforcedMicros = Math.max(Math.round(cost.perRunMaxUSD * 1e6), exactMicros);
  return { task, inputTokens, exactMicros, enforcedMicros, unpriced: calls.includes(null), notes: cost.notes };
}

type BatchQuote = ReturnType<typeof quoteBatchRow>;
type BatchHooks = Pick<RunEvalOpts, 'canDispatch' | 'canRetry' | 'onCallSettled'>;

/**
 * Gate batch correction retries against the remaining --max-usd headroom when
 * --yes was not passed so a malformed slot retry cannot push spend above cap.
 * Uses unrounded integer microdollars for both baseline and retries and denies
 * retries when the retrying slot or any baseline slot is unpriced.
 */
function makeBatchBudgetGate(
  maxMicros: number, quotes: BatchQuote[], maxTokens: number, overrides?: PricingOverrides,
): (rowInputTokens: number) => BatchHooks {
  const baselineMicros = quotes.reduce((total, q) => total + q.exactMicros, 0);
  const unpriced = quotes.some(q => q.unpriced);
  let remainingMicros = Math.max(0, maxMicros - baselineMicros);
  return rowInputTokens => ({
    canDispatch(slot, context) {
      if (unpriced || remainingMicros < 0) return false;
      if (context.inputTokens <= rowInputTokens) return true;
      const needed = estimateSlotCallMicros(slot, maxTokens, context.inputTokens, overrides);
      const base = estimateSlotCallMicros(slot, maxTokens, rowInputTokens, overrides);
      if (needed === null || base === null) return false;
      const delta = Math.max(0, needed - base);
      if (delta > remainingMicros) return false;
      remainingMicros -= delta;
      return true;
    },
    canRetry(slot, context) {
      if (unpriced) return false;
      const micros = estimateSlotCallMicros(slot, maxTokens, context?.correctionInputTokens ?? rowInputTokens, overrides);
      if (micros === null || micros > remainingMicros) return false;
      remainingMicros -= micros;
      return true;
    },
    onCallSettled({ slot, usage, reservedInputTokens, unknownUsage, unbilled, error }) {
      const reserved = estimateSlotCallMicros(slot, maxTokens, reservedInputTokens, overrides);
      if (reserved === null) return;
      const settled = error !== undefined
        ? crossModalCapFloorMicros(slot, maxTokens, reservedInputTokens, usage, overrides, error)
        : unknownUsage
          ? (unbilled ? 0 : crossModalCapFloorMicros(slot, maxTokens, reservedInputTokens, usage, overrides))
          : priceCrossModalCallMicros(slot.model, usage, overrides);
      if (settled !== null && settled > reserved) remainingMicros -= settled - reserved;
    },
  });
}

async function runBatchMode(parsed: ParsedArgs, opts: RunCrossModalOpts): Promise<number> {
  // Defaults specific to batch mode.
  const DEFAULT_BATCH_LIMIT = 10;
  const limit = parsed.limit ?? DEFAULT_BATCH_LIMIT;
  const concurrent = parsed.concurrent ?? 3;
  const cycles = parsed.cycles ?? 1; // default 1 in batch to bound cost
  const dimensions = parsed.dimensions ?? DEFAULT_DIMENSIONS;
  const maxTokens = parsed.maxTokens ?? 4000;
  const maxUsd = parsed.maxUsd ?? 5.0;

  const pins = await readSlotPins(parsed, opts.slotConfig);
  let slots: SlotConfig[] = resolveSlotModels(parsed, pins);

  // v0.40.1.0 Track D (codex CDX-2): --limit must be >= 1. Passing
  // --limit 0 would let an empty result fall through to PASS with
  // total:0 — a direct CI bypass. Fail fast.
  if (limit < 1) {
    process.stderr.write(
      `Error: --limit must be >= 1 (got ${limit}). --limit 0 would bypass the gate.\n`,
    );
    return 1;
  }
  if (cycles < 1 || cycles > 3) {
    process.stderr.write(
      `Error: --cycles must be between 1 and 3 (got ${cycles}).\n`,
    );
    return 1;
  }

  // Read rows BEFORE configuring the gateway so a malformed batch file
  // fails fast without spending any setup time.
  let rows: BatchRow[];
  let upstreamErrors: UpstreamErrorRow[];
  let malformedCount: number;
  try {
    const result = readBatchRows(parsed.batch!);
    rows = result.rows;
    upstreamErrors = result.upstream_errors;
    malformedCount = result.malformed_count;
  } catch (err) {
    process.stderr.write(`Error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  // Total usable inputs = scored rows + upstream errors (CDX-1: both count
  // in the denominator). Zero usable inputs means there's nothing to do
  // AND nothing to flag — the upstream eval produced no output at all.
  if (rows.length === 0 && upstreamErrors.length === 0) {
    process.stderr.write(`Error: --batch file has zero usable rows\n`);
    return 1;
  }

  // Configure gateway (same path as single-task mode). When runEval is
  // injected (test mode), skip the gateway availability gate — the injected
  // function handles its own backend, so requiring an API key here would
  // make hermetic unit tests impossible — unless the caller configured the
  // gateway itself (useConfiguredGateway), whose gate and substitution
  // still run. Runs BEFORE the cost estimate so the #4636 slot
  // substitution below prices what actually runs.
  if (!opts.runEval || opts.useConfiguredGateway) {
    if (!opts.useConfiguredGateway) configureGatewayForCli();
    if (!isAvailable('chat')) {
      process.stderr.write(
        'Error: AI gateway has no usable chat provider. ' +
        'Configure one of OPENAI_API_KEY / ANTHROPIC_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY.\n',
      );
      return 1;
    }
    // #4636: swap unusable frontier defaults for the configured chat model.
    slots = await resolveAvailableDefaultSlots(slots, {
      A: parsed.slotAModel ?? pins.A, B: parsed.slotBModel ?? pins.B, C: parsed.slotCModel ?? pins.C,
    });
  }

  const batchOverrides = await resolveBatchPricingOverrides(opts, maxUsd, parsed.yes);
  if (!batchOverrides.ok) return 1;
  const pricingOverrides = batchOverrides.overrides;
  if (!parsed.yes) {
    const missing = slots.find(slot => priceFor(slot.model, 'chat', pricingOverrides) === null);
    if (missing) {
      process.stderr.write(`Error: ${unpricedCrossModalCapMessage(missing.model, maxUsd)}\n`);
      return 1;
    }
  }

  // Pre-flight cost estimate. When --limit and --yes are both omitted, fit the
  // implicit batch size under --max-usd (keeping the $5 default guard intact,
  // while explicit --limit and --yes runs such as the nightly probe keep 10).
  const maxMicros = Math.floor(maxUsd * 1e6 + 1e-6);
  const quotes: BatchQuote[] = [];
  let enforcedTotalMicros = 0;
  for (const row of rows.slice(0, limit)) {
    const quote = quoteBatchRow(row, dimensions, slots, cycles, maxTokens, pricingOverrides);
    if (parsed.limit === undefined && !parsed.yes && quotes.length && enforcedTotalMicros + quote.enforcedMicros > maxMicros) {
      process.stderr.write(
        `[eval cross-modal batch] capping implicit --limit from ${limit} to ${quotes.length} to fit --max-usd $${maxUsd.toFixed(2)} ` +
        `(pass --limit ${limit} --yes or raise --max-usd to score all ${Math.min(limit, rows.length)}).\n`,
      );
      break;
    }
    enforcedTotalMicros += quote.enforcedMicros;
    quotes.push(quote);
  }
  rows = rows.slice(0, quotes.length);

  const estTotal = Math.round(enforcedTotalMicros) / 1e6;
  process.stderr.write(
    `[eval cross-modal batch] estimated cost: ~$${estTotal.toFixed(2)} ` +
    `for ${rows.length} questions x ${cycles} cycle(s) x 3 slots ` +
    `(per-question ~$${(estTotal / Math.max(1, rows.length)).toFixed(2)}, concurrent=${concurrent})\n`,
  );
  for (const note of quotes[0]?.notes ?? []) {
    process.stderr.write(`[eval cross-modal batch] note: ${note}\n`);
  }
  if (enforcedTotalMicros > maxMicros && !parsed.yes) {
    process.stderr.write(
      `Error: estimated cost $${estTotal.toFixed(2)} exceeds --max-usd $${maxUsd.toFixed(2)}; ` +
      `pass --yes to proceed or lower --limit / --cycles.\n`,
    );
    return 1;
  }

  // Per-question receipts land in a tempdir; we delete the tempdir at the
  // end of the batch (per D10 — keeps ~/.gbrain/eval-receipts/ clean).
  const batchTempDir = mkdtempSync(join(tmpdir(), 'gbrain-batch-receipts-'));
  const runEvalFn = opts.runEval ?? runEval;
  const gate = parsed.yes ? undefined : makeBatchBudgetGate(maxMicros, quotes, maxTokens, pricingOverrides);

  try {
    const results = await runWithLimit({
      items: rows,
      limit: concurrent,
      fn: async (row, idx) => {
        process.stderr.write(`[eval cross-modal batch] ${idx + 1}/${rows.length} ${row.question_id} starting...\n`);
        return await runEvalFn({
          // With a gold answer the judges can actually verify correctness;
          // without one they see only {question, hypothesis} and cannot.
          task: quotes[idx]!.task,
          output: row.hypothesis,
          slug: row.question_id,
          dimensions,
          slots,
          cycles,
          receiptDir: batchTempDir,
          maxTokens,
          ...(!parsed.yes ? { maxRetries: 0 } : {}),
          ...gate?.(quotes[idx]!.inputTokens),
        });
      },
    });

    // Aggregate verdicts.
    let pass = 0, fail = 0, inconclusive = 0, errored = 0;
    const perQuestionResults: BatchSummary['per_question'] = [];
    const slotScoredQuestions = slots.map(() => 0);
    for (let i = 0; i < results.length; i++) {
      const r = results[i]!;
      const qid = rows[i]!.question_id;
      if (!r.ok) {
        errored++;
        // Helper's error field is `unknown` (was `Error` pre-v0.41.15);
        // narrow at the use site.
        const errMsg = r.error instanceof Error ? r.error.message : String(r.error);
        perQuestionResults.push({ question_id: qid, verdict: 'error', error: errMsg });
        continue;
      }
      const v = r.value.finalAggregate.verdict;
      if (v === 'pass') pass++;
      else if (v === 'fail') fail++;
      else inconclusive++;
      lastCycleScoredSlots(r.value).forEach((scored, idx) => {
        if (scored && idx < slotScoredQuestions.length) slotScoredQuestions[idx]!++;
      });
      const slotScores = lastCycleSlotScores(r.value);
      perQuestionResults.push({
        question_id: qid,
        verdict: v,
        final_aggregate: r.value.finalAggregate,
        ...(slotScores ? { slot_scores: slotScores } : {}),
      });
    }

    // v0.40.1.0 Track D (codex CDX-1): upstream errors from the upstream
    // eval are folded into per_question with verdict 'upstream_error' so
    // the audit trail is complete. They count in the ERROR exit precedence.
    for (const ue of upstreamErrors) {
      perQuestionResults.push({
        question_id: ue.question_id,
        verdict: 'upstream_error',
        error: ue.error,
      });
    }

    // v0.40.1.0 Track D (codex CDX-1): malformed rows can't be scored AND
    // can't be cited (no question text). They count toward total + ERROR
    // exit code so a corrupt JSONL can't silently shrink the denominator.

    const upstreamErrorCount = upstreamErrors.length;
    const totalDenom = rows.length + upstreamErrorCount + malformedCount;

    // Exit precedence (fail-loud convention; CDX-1 widens "ERROR" to include
    // upstream and malformed):
    //   any error / upstream_error / malformed → 2
    //   else any FAIL → 1
    //   else any INCONCLUSIVE → 2
    //   else 0 (all PASS)
    let batchVerdict: BatchSummary['verdict'];
    let exitCode: number;
    if (errored > 0 || upstreamErrorCount > 0 || malformedCount > 0) {
      batchVerdict = 'error';
      exitCode = 2;
    } else if (fail > 0) { batchVerdict = 'fail'; exitCode = 1; }
    else if (inconclusive > 0) { batchVerdict = 'inconclusive'; exitCode = 2; }
    else { batchVerdict = 'pass'; exitCode = 0; }

    const judgePanel = describeJudgePanel(slots, slotScoredQuestions);
    const summary: BatchSummary = {
      schema_version: 1,
      kind: 'cross_modal_batch_summary',
      timestamp: new Date().toISOString(),
      total: totalDenom,
      pass_count: pass,
      fail_count: fail,
      inconclusive_count: inconclusive,
      error_count: errored,
      upstream_error_count: upstreamErrorCount,
      malformed_count: malformedCount,
      verdict: batchVerdict,
      est_cost_usd: estTotal,
      slots,
      panel: judgePanel.panel,
      cycles_per_question: cycles,
      concurrent,
      per_question: perQuestionResults,
    };

    // Write summary to --output or default path.
    const summaryPath = parsed.output ??
      join(gbrainPath('eval-receipts'), `cross-modal-batch-${batchSha8(summary)}.json`);
    // Ensure receipts dir exists (the inline ad-hoc default path bypasses
    // the per-cycle runEval mkdir).
    try {
      const summaryDir = summaryPath.substring(0, summaryPath.lastIndexOf('/'));
      if (summaryDir && !existsSync(summaryDir)) {
        mkdirSync(summaryDir, { recursive: true });
      }
    } catch { /* best-effort */ }
    writeFileSync(summaryPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');

    process.stderr.write(
      `\n[eval cross-modal batch] verdict=${batchVerdict} ` +
      `pass=${pass} fail=${fail} inconclusive=${inconclusive} ` +
      `error=${errored} upstream_error=${upstreamErrorCount} malformed=${malformedCount} ` +
      `(total ${totalDenom}) distinct_judge_models=${judgePanel.panel.distinct_models} ` +
      `distinct_judge_providers=${judgePanel.panel.distinct_providers}\n`,
    );
    for (const { model, slotIds } of judgePanel.shared) {
      process.stderr.write(
        `[eval cross-modal batch] judge ${model} holds slots ${slotIds.join(', ')}, ` +
        `so its votes count more than once.\n`,
      );
    }
    for (const { model, id } of judgePanel.silent) {
      process.stderr.write(
        `[eval cross-modal batch] judge ${model} in slot ${id} scored no question, so it did not judge.\n`,
      );
    }
    if (judgePanel.panel.distinct_providers < 3) {
      process.stderr.write(
        `[eval cross-modal batch] fewer than 3 providers judged, so this panel is not cross-modal.\n`,
      );
    }
    process.stderr.write(`[eval cross-modal batch] summary receipt: ${summaryPath}\n`);

    if (parsed.json) {
      process.stdout.write(JSON.stringify(summary, null, 2));
      process.stdout.write('\n');
    }

    return exitCode;
  } finally {
    // Clean up the per-question receipt tempdir (per D10).
    try {
      rmSync(batchTempDir, { recursive: true, force: true });
    } catch (err) {
      process.stderr.write(
        `[eval cross-modal batch] warning: tempdir cleanup failed: ` +
        `${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }
}

function batchSha8(summary: BatchSummary): string {
  return createHash('sha256')
    .update(JSON.stringify({ ts: summary.timestamp, n: summary.total, ids: summary.per_question.map(p => p.question_id) }))
    .digest('hex')
    .slice(0, 8);
}
