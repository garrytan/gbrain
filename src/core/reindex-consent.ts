/**
 * Consent for the paid markdown reindex (wave 12 W4.5).
 *
 * `gbrain reindex --markdown` re-chunks every page whose chunker version or
 * contextual-retrieval state lags and re-embeds it, which bills the embedding
 * provider per token (and, under a contextual-retrieval mode that writes
 * per-chunk synopses, a chat model per chunk). It used to start without
 * asking. One gate, `requireReindexConsent`, now runs inside `runReindex`
 * for every caller: the CLI (`--yes`, `--max-usd`, a TTY prompt, a per-run
 * preapproval or `spend.posture=tokenmax`; otherwise exit 3), the `reindex`
 * Minion job handler (authorized only by the spend record stored on the job
 * at submit time, never by a prompt in the worker) and `jobs submit reindex`.
 * `--dry-run`, `--no-embed` and a keyless or free-provider brain spend
 * nothing and never ask.
 */
import { estimateCostFromChars } from './embedding-pricing.ts';
import { getEmbeddingModel } from './ai/gateway.ts';
import { embedWouldSpend, describeModelRate, previewCap } from './embed-consent.ts';
import { formatUsdAmount } from './budget/format-usd.ts';
import { effectiveEmbeddingRatePerMTok } from './budget/reservation-cost.ts';
import { loadPricingOverrides, type PricingOverrides } from './budget/budget-tracker.ts';
import type { BrainEngine } from './engine.ts';
import { requireConsent, type Authorization } from './consent.ts';
import { opError } from './ops/contract.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { MARKDOWN_CHUNKER_VERSION } from './chunkers/recursive.ts';

export interface ReindexSpendPlan {
  /** Pages the run would re-embed (after `--limit`). */
  pages: number;
  model?: string;
  /** Embedding cost estimate for those pages; null when the model has no known price. */
  est_usd: number | null;
}

/** Pre-flight estimate from the text of the pages the run would re-embed (the `countPending` predicate, embedding on). */
export async function estimateReindexSpend(engine: BrainEngine, opts: { type: string | null; target: number }, overrides?: PricingOverrides): Promise<ReindexSpendPlan> {
  try {
    const rates = overrides ?? await loadPricingOverrides(engine) ?? {};
    const id = getEmbeddingModel();
    const model = describeModelRate(id, rates);
    const rate = effectiveEmbeddingRatePerMTok(engine, id, rates);
    if (rate === null) return { pages: opts.target, model, est_usd: null };
    // The typed read (engine-sql/part7b-74-c2.ts reindexSpend), so a Rust brain estimates too.
    const found = await engine.readReindexSpendInputs(MARKDOWN_CHUNKER_VERSION, opts.type);
    const chars = found.chars * (found.pages > 0 ? Math.min(1, opts.target / found.pages) : 1);
    return { pages: opts.target, model, est_usd: estimateCostFromChars(chars, rate) };
  } catch (err) {
    rethrowCapabilityRefusal(err); // null means "no known price": a refused read must not ask consent without an estimate
    return { pages: opts.target, est_usd: null };
  }
}

/**
 * Null when the run cannot spend (embedding disabled, no credentials, a free
 * local provider); otherwise the Authorization, or throws the exit-3
 * `confirmation_required` refusal (`isConsentRefusal`) carrying the page
 * count and estimate. `interactive: false` (the job handler) never prompts.
 * A user cap below the estimate refuses up front with `cost_cap_exceeded`.
 */
export async function requireReindexConsent(engine: BrainEngine, opts: {
  args: readonly string[];
  type: string | null;
  target: number;
  interactive?: boolean;
  /** The approved command without `--yes` (default `gbrain reindex <args>`), and its free preview. */
  argv?: string[];
  preview_argv?: string[];
}): Promise<{ auth: Authorization; plan: ReindexSpendPlan; pricingOverrides: PricingOverrides } | null> {
  const pricingOverrides = await loadPricingOverrides(engine) ?? {};
  if (opts.target <= 0 || !(await embedWouldSpend(engine, { pricingOverrides }))) return null;
  const plan = await estimateReindexSpend(engine, opts, pricingOverrides);
  const cost = plan.est_usd === null ? 'cost unknown in advance' : `about ${formatUsdAmount(plan.est_usd)}`;
  const quote = `${plan.pages} page(s) with ${plan.model ?? 'the configured provider'}, ${cost}, ${previewCap(opts.args, plan.est_usd)}`;
  const base = ['gbrain', 'reindex', ...opts.args.filter((a) => a !== '--yes' && a !== '--json')];
  const plain: string[] = [];
  for (let i = 0; i < opts.args.length; i++) {
    const a = opts.args[i]!;
    if (a === '--yes' || a === '--json' || a.startsWith('--max-usd=') || a.startsWith('--max-cost=')) continue;
    if (a === '--max-usd' || a === '--max-cost') { i++; continue; }
    plain.push(a);
  }
  const auth = await requireConsent({
    command: 'reindex',
    effects: ['paid'],
    actor: 'agent',
    what: `Re-embed ${quote}`,
    why: `Re-chunking a page re-embeds it with the configured embedding provider, which bills per token (${quote}); a contextual-retrieval mode that writes per-chunk synopses also calls a chat model per chunk.`,
    risk: 'Spends money with the embedding provider (and the chat provider under per-chunk contextual retrieval). Search keeps working on the old chunks until the reindex runs.',
    user_message: `Rebuilding the search index re-embeds ${quote} and costs money. OK to run it?`,
    argv: opts.argv ?? base,
    preview_argv: opts.preview_argv ?? ['gbrain', 'reindex', ...plain, '--dry-run'],
    est_usd: plan.est_usd,
    args: opts.args,
  }, { getConfig: (key) => engine.getConfig(key), ...(opts.interactive === false ? { interactive: false } : {}) });
  if (auth.cap_usd !== null && plan.est_usd !== null && plan.est_usd > auth.cap_usd) {
    throw opError('cost_cap_exceeded',
      `The reindex of ${quote} exceeds the ${formatUsdAmount(auth.cap_usd)} cap; nothing ran. Projected: ${formatUsdAmount(plan.est_usd)}; spent: $0.00.`,
      'Ask the user whether to raise the cap, then re-run with a higher --max-usd, or narrow the run with --limit or --type.',
      { why: 'A run whose estimate exceeds its cap would stop part-way.' });
  }
  return { auth, plan, pricingOverrides };
}
