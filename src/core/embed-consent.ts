/**
 * Consent for explicit embedding backfills (agent operator contract v1, A4).
 *
 * An explicit backfill (`gbrain embed --stale|--all|--catch-up|<slug>|--facts|--images`,
 * `gbrain jobs submit embed|embed-backfill|embed-catch-up`, `gbrain features --auto-fix`)
 * spends money with the embedding provider, so a CLI handler calls
 * `requireEmbedBackfillConsent()` first. A run that starts at once and is estimated at or below
 * `sync.cost_gate_min_usd` (ask-above.ts) needs no question; it checks once more with
 * `stillBelowAskAmount()` when everything it will embed is marked. Otherwise `--yes`, `--max-usd`,
 * `spend.posture=tokenmax` or a per-run preapproval authorize it, and a non-interactive run
 * without one exits 3. `--all`, `--held` and queued jobs always ask.
 *
 * Out of scope on purpose (no silent flip): the library paths autopilot, cycles and
 * queued jobs already run unattended under their configured budget (`runEmbedCore`,
 * job handlers), and write-path embedding of new content (put_page, import, sync,
 * timeline-add) under a configured key, which is the configured feature, not a
 * separate paid action. See docs/protocol/AGENT_OPERATOR_v1.md "Consent and preapproval".
 */
import type { BrainEngine } from './engine.ts';
import type { Action } from './agent-output.ts';
import { askAboveFor, askAboveUsd, runsWithoutAsking } from './ask-above.ts';
import { splitProviderModelId } from './model-id.ts';
import { getRecipe } from './ai/recipes/index.ts';
import { getEmbeddingDimensions, getEmbeddingModel, getImageOcrModel, isAvailable } from './ai/gateway.ts';
import { MULTIMODAL_IMAGE_TOKEN_CEILING, OCR_MAX_OUTPUT_TOKENS, ocrInputTokenCeiling } from './ai/image-token-ceilings.ts';
import { multimodalEmbeddingModel } from './ai/multimodal-model.ts';
import { embeddingsDisabled } from './embedding-disabled.ts';
import { currentEmbeddingSignature } from './embedding.ts';
import { savedEmbedAllRun, type EmbedAllMark } from './embed-all-run.ts';
import { embedAllClock, readEmbedAllRemainingText, type EmbedAllTextRow } from './engine-sql/embed-all-run.ts';
import { planStaleImageWork, type StaleImagePlan } from './embed-stale-images.ts';
import { isMultimodalEnabled } from './sync.ts';
import { currentSpaceChunkPredicate, splitEmbeddingSignature } from './embedding-invalidation.ts';
import { estimateCostFromChars } from './embedding-pricing.ts';
import { embeddablePageFilter } from './page-size-policy.ts';
import { EMBED_SKIP_FILTER_FRAGMENT } from './embed-skip.ts';
import { quoteIdentifier, resolveActiveEmbeddingColumnFromEngine } from './search/embedding-column.ts';
import { RELEASED_REASON, RELEASE_STARTED_PREFIX } from './page-embedding-budget.ts';
import { chunkGenerationFilter } from './search/safe-chunks.ts';
import { buildContextualPrefix, modeRequiresWrapper } from './embedding-context.ts';
import { loadPricingOverrides, type PricingOverrides } from './budget/budget-tracker.ts';
import { effectiveEmbeddingRatePerMTok, overrideFor, priceChatUsage } from './budget/reservation-cost.ts';
import { formatUsdAmount } from './budget/format-usd.ts';
import { parseConsentFlags, requireConsent, type Authorization } from './consent.ts';
import { opError } from './ops/contract.ts';

/** Job names whose handler is an embedding backfill (an explicit `jobs submit` of one is paid work). */
export const EMBED_BACKFILL_JOB_NAMES: ReadonlySet<string> = new Set(['embed', 'embed-backfill', 'embed-catch-up']);

export interface EmbedBackfillScope {
  /** Every chunk is re-embedded (`--all`); otherwise only chunks without a vector (and chunkless pages). */
  all?: boolean;
  /** `--start-over`: with `all`, price every page even when a stopped run is saved. */
  startOver?: boolean;
  /** `--continue-run`: the run whose rest an earlier answer to this question approved. */
  continueRun?: string;
  sourceId?: string;
  /** Slug lists, facts and images have no cheap pre-flight estimate. */
  unestimated?: boolean;
  /** `--images`: the run spends with the multimodal embedding model and, when OCR is on, the OCR model. */
  images?: boolean;
  noImages?: boolean;
  /** `--held`: releases pages that wait for the user's approval. */
  held?: boolean;
  /** `--include-null-signature`: pages without a recorded embedding signature are re-embedded too. */
  includeNullSignature?: boolean;
}

/**
 * The doctor-side fix for an embedding backlog: the catch-up drain, `paid`
 * (so `next` renders `ask_user`), with `--yes` so it runs verbatim once the
 * user agrees, and the read-only `--dry-run` preview.
 */
export function embedBackfillFix(opts: { backlog: number; verifyCheck: string }): Action {
  const run = ['gbrain', 'embed', '--stale', '--catch-up'];
  return {
    argv: [...run, '--yes'],
    preview_argv: [...run, '--dry-run'],
    consent: ['paid'],
    actor: 'agent',
    why: `${opts.backlog} chunk(s) have no embedding, so vector search cannot see them. The catch-up drain embeds them until the backlog is empty; it sends page text to the embedding provider and costs money.`,
    user_message: `${opts.backlog} piece(s) of your notes are not indexed for meaning-based search yet. Indexing them sends the text to your embedding provider and costs a little money. OK to run it?`,
    verify: { argv: ['gbrain', 'doctor', '--only', opts.verifyCheck, '--json'] },
    requires_exclusive: false,
  };
}

/** A local embedding provider whose recipe bills nothing (ollama, llama-server, lmstudio): no spend, no egress. */
export async function embeddingProviderIsFree(model?: string): Promise<boolean> {
  try {
    const provider = splitProviderModelId(model ?? getEmbeddingModel()).provider?.toLowerCase() ?? '';
    return getRecipe(provider)?.touchpoints?.embedding?.cost_per_1m_tokens_usd === 0;
  } catch {
    return false;
  }
}

function ocrPrice(modelId: string, overrides: PricingOverrides) {
  return priceChatUsage({ modelId, overrides, uncachedInputTokens: ocrInputTokenCeiling(), outputTokens: OCR_MAX_OUTPUT_TOKENS });
}

function activeOcr() {
  if (process.env.GBRAIN_EMBEDDING_IMAGE_OCR !== 'true') return null;
  const model = getImageOcrModel();
  return isAvailable('expansion', model) ? model : null;
}

export async function embedWouldSpend(engine: BrainEngine, opts: {
  images?: boolean; implicitImages?: boolean; sourceId?: string; imagePlan?: StaleImagePlan; pricingOverrides?: PricingOverrides;
} = {}): Promise<boolean> {
  if (await embeddingsDisabled(engine)) return false;
  const overrides = opts.pricingOverrides ?? await loadPricingOverrides(engine) ?? {};
  try {
    if (isAvailable('embedding') && effectiveEmbeddingRatePerMTok(engine, getEmbeddingModel(), overrides) !== 0) return true;
    if (!opts.images && !opts.implicitImages) return false;
    const plan = opts.imagePlan ?? (opts.images ? undefined : await planStaleImageWork(engine, opts));
    if (!opts.images && !plan?.candidates) return false;
    const model = multimodalEmbeddingModel();
    if (model && effectiveEmbeddingRatePerMTok(engine, model, overrides) !== 0) return true;
    const ocr = activeOcr();
    return !!ocr && (!!opts.images || !!plan?.ocrCount) && ocrPrice(ocr, overrides) !== 0;
  } catch {
    return !!opts.images || !!opts.implicitImages;
  }
}

/**
 * The chunks `--stale` embeds, as embedAllStale picks them: without a vector in the active column, or embedded under
 * another model signature (a restamp costs nothing). Held large pages and `embed_skip` pages are left out, as the run does.
 */
async function staleTextFilter(engine: BrainEngine, scope: EmbedBackfillScope, params: unknown[]): Promise<string> {
  const column = quoteIdentifier((await resolveActiveEmbeddingColumnFromEngine(engine, { fallbackToLegacy: true })).name);
  const signature = currentEmbeddingSignature();
  let drifted = '';
  if (signature) {
    const { model, dims } = splitEmbeddingSignature(signature);
    const at = params.push(signature, model, dims);
    drifted = ` OR ((p.embedding_signature <> $${at - 2}${scope.includeNullSignature ? ' OR p.embedding_signature IS NULL' : ''})
          AND NOT ${currentSpaceChunkPredicate(column, at - 1, at, 'c')})`;
  }
  return ` AND (c.${column} IS NULL${drifted}) AND ${chunkGenerationFilter('p', 'c')}
        AND ${sentPageFilter(scope)}`;
}

/**
 * A page the stale run opened already passed the amount that needs no question (embedding-release.ts), so `--stale` does
 * not ask about it again: asking here would stop a scheduled run, new notes included. That holds only for what already
 * waited when it opened (`waited`): text added since, and a vector to be made again, count like any other. A page cut into
 * passages only after it opened still has the text it opened with: it hasn't changed since and was never embedded. Another
 * model than the page opened for (`signature`) counts in full.
 */
const releasedSql = (waited: string, signature: number) => `EXISTS (SELECT 1 FROM page_embedding_budget b WHERE b.page_id = p.id AND b.state = 'open' AND (b.embedding_signature = $${signature}::text) IS NOT FALSE AND CASE
    WHEN b.reason = '${RELEASED_REASON}' THEN ${waited} <= b.updated_at OR (p.embedding_signature IS NULL AND p.updated_at <= b.updated_at)
    WHEN b.reason LIKE '${RELEASE_STARTED_PREFIX}%' THEN ${waited} <= to_timestamp(0) + substr(b.reason, ${RELEASE_STARTED_PREFIX.length + 1})::bigint * interval '1 microsecond'
    ELSE false END)`;

/** The pages the run sends: never one marked `embed_skip`, and a held one only with `--held`. */
function sentPageFilter(scope: EmbedBackfillScope): string {
  return scope.held ? EMBED_SKIP_FILTER_FRAGMENT : embeddablePageFilter('p');
}

async function textWork(engine: BrainEngine, scope: EmbedBackfillScope, saved: EmbedAllMark | null) {
  const params = scope.sourceId ? [scope.sourceId] : [];
  const bySource = scope.sourceId ? ' AND p.source_id = $1' : '';
  const chunkParams: unknown[] = [...params];
  const picked = scope.all ? ` AND ${chunkGenerationFilter('p', 'c')} AND ${sentPageFilter(scope)}` : await staleTextFilter(engine, scope, chunkParams);
  const column = quoteIdentifier((await resolveActiveEmbeddingColumnFromEngine(engine, { fallbackToLegacy: true })).name);
  const signature = currentEmbeddingSignature();
  const chunks = saved ? await readEmbedAllRemainingText(engine, saved, scope.sourceId) : await engine.executeRaw<EmbedAllTextRow>(
    `SELECT p.title, p.contextual_retrieval_mode AS mode, COUNT(*) AS n, COALESCE(SUM(length(c.chunk_text)), 0)::bigint AS chars,
        COALESCE(SUM(CASE WHEN c.chunk_source IS DISTINCT FROM 'fenced_code' THEN 1 ELSE 0 END), 0)::bigint AS wrappable, c.${column} IS NULL AND ${releasedSql('c.embedding_pending_since', chunkParams.push(signature))} AS released
      FROM content_chunks c JOIN pages p ON p.id = c.page_id
      WHERE p.deleted_at IS NULL${picked}${bySource}
      GROUP BY p.id, p.title, p.contextual_retrieval_mode, released`, chunkParams);
  const chunkless = scope.all ? [] : await engine.executeRaw<{ n: number | string; chars: number | string; released: number | string }>(
    `SELECT COUNT(*) AS n, COALESCE(SUM(COALESCE(p.body_bytes, length(p.compiled_truth) + length(p.timeline))), 0)::bigint AS chars,
        COALESCE(SUM(COALESCE(p.body_bytes, length(p.compiled_truth) + length(p.timeline))) FILTER (WHERE ${releasedSql('p.updated_at', params.length + 1)}), 0)::bigint AS released FROM pages p
      WHERE p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id) AND ${sentPageFilter(scope)}${bySource}`, [...params, signature]);
  const charsOf = (rows: typeof chunks) => rows.reduce((sum, row) => {
    const prefix = row.mode && modeRequiresWrapper(row.mode) ? buildContextualPrefix(row.title ?? '', null) : null;
    return sum + Number(row.chars ?? 0) + (prefix ? prefix.length * Number(row.wrappable ?? 0) : 0);
  }, 0);
  const chunkChars = charsOf(chunks), released = charsOf(chunks.filter(row => row.released === true)) + Number(chunkless[0]?.released ?? 0);
  // The takes pass that follows the pages of an `embed --stale`.
  const { takesAutoEmbedEnabled } = await import('./embed-takes.ts');
  const takes = !scope.all && currentEmbeddingSignature() && await takesAutoEmbedEnabled(engine)
    ? await engine.listStaleTakes({ model: getEmbeddingModel(), dims: getEmbeddingDimensions(), ...(scope.sourceId ? { sourceId: scope.sourceId } : {}) }) : [];
  const chars = chunkChars + Number(chunkless[0]?.chars ?? 0) + takes.reduce((sum, take) => sum + take.claim.length, 0);
  return { chars, released, chunks: chunks.reduce((sum, row) => sum + Number(row.n ?? 0), 0), pages: Number(chunkless[0]?.n ?? 0), takes: takes.length };
}

export function describeModelRate(model: string, overrides: PricingOverrides, chat = false): string {
  const rate = overrideFor(model, overrides);
  if (!rate) return model;
  const output = chat ? ` input, ${formatUsdAmount(rate.output)} output` : '';
  return `${model} (custom rate ${formatUsdAmount(rate.input)}${output} per million tokens)`;
}

export function previewCap(args: readonly string[]) {
  const { maxUsd } = parseConsentFlags(args);
  return maxUsd === null ? 'no limit set' : `cap ${formatUsdAmount(maxUsd)}`;
}

export async function planEmbedBackfill(engine: BrainEngine, scope: EmbedBackfillScope) {
  const pricingOverrides = Object.freeze(await loadPricingOverrides(engine) ?? {});
  const images = scope.images === true;
  const implicitImages = !images && !scope.noImages && !scope.all && !scope.unestimated && isMultimodalEnabled();
  const imagePlan = images || implicitImages ? await planStaleImageWork(engine, scope) : undefined;
  const paid = await embedWouldSpend(engine, { ...scope, implicitImages, imagePlan, pricingOverrides });
  const parts: string[] = [];
  const costs: Array<number | null> = [];
  let releasedUsd = 0;
  let continues: string | null = null;
  let continue_run = scope.continueRun ?? null;
  const asked_at = scope.all && engine.capabilities?.has('raw_sql') !== false ? await embedAllClock(engine).catch(() => undefined) : undefined;
  if (!images) {
    try {
      const model = getEmbeddingModel();
      const rate = effectiveEmbeddingRatePerMTok(engine, model, pricingOverrides);
      const saved = scope.all && !scope.unestimated && !scope.startOver ? await savedEmbedAllRun(engine, { sourceId: scope.sourceId, signature: currentEmbeddingSignature(), continueRun: scope.continueRun }) : null;
      const work = scope.unestimated ? null : await textWork(engine, scope, saved?.mark ?? null);
      continues = saved?.note ?? null;
      continue_run ??= saved?.mark.startedAt ?? null;
      costs.push(rate === 0 ? 0 : work && rate !== null ? estimateCostFromChars(work.chars, rate) : null);
      if (work && rate) releasedUsd = estimateCostFromChars(work.released, rate);
      const count = work ? `${work.chunks} text chunks and ${work.pages} chunkless pages${work.takes ? ` and ${work.takes} takes` : ''}` : 'selected text';
      parts.push(`${count} with ${describeModelRate(model, pricingOverrides)}`);
    } catch {
      costs.push(null);
      parts.push('selected text (count or model unavailable)');
    }
  }
  if (imagePlan && (images || imagePlan.candidates > 0)) {
    const model = multimodalEmbeddingModel();
    parts.push(`${imagePlan.candidates} stale images${model ? ` with ${describeModelRate(model, pricingOverrides)}` : ''}`);
    if (model) {
      const rate = effectiveEmbeddingRatePerMTok(engine, model, pricingOverrides);
      costs.push(rate === null ? null : imagePlan.imageEmbedCount * MULTIMODAL_IMAGE_TOKEN_CEILING * rate / 1_000_000);
    }
    const ocr = activeOcr();
    if (ocr && imagePlan.ocrCount > 0) {
      const price = ocrPrice(ocr, pricingOverrides);
      costs.push(price === null ? null : imagePlan.ocrCount * price);
      parts.push(`${imagePlan.ocrCount} OCR images with ${describeModelRate(ocr, pricingOverrides, true)}`);
    }
  }
  const est_usd = scope.unestimated || costs.includes(null) ? null : costs.reduce<number>((sum, v) => sum + (v ?? 0), 0);
  return { pricingOverrides, imagePlan, paid, est_usd, ask_usd: est_usd === null ? null : est_usd - releasedUsd, continues, continue_run, asked_at, work: parts.join('; ') };
}

export type EmbedBackfillPlan = Awaited<ReturnType<typeof planEmbedBackfill>> & {
  /** The arguments of `gbrain embed` with the run an approval covers named. */
  continue_argv?: string[];
};

export async function estimateEmbedBackfillUsd(engine: BrainEngine, scope: EmbedBackfillScope): Promise<number | null> {
  try { return (await planEmbedBackfill(engine, scope)).est_usd; } catch { return null; }
}

/** The amount the question is about; the whole estimate for an owner who wants to be asked every time. */
function amountToAsk(plan: Pick<EmbedBackfillPlan, 'est_usd' | 'ask_usd'>, askAbove: number): number | null {
  return askAbove > 0 ? plan.ask_usd : plan.est_usd;
}

/** For a run that started without a question: is what it will embed now still at or below the amount? */
export async function stillBelowAskAmount(engine: BrainEngine, scope: EmbedBackfillScope): Promise<boolean> {
  const usd = await askAboveUsd(engine, 0), plan = await planEmbedBackfill(engine, scope).catch(() => null);
  return runsWithoutAsking({ usd }, plan && amountToAsk(plan, usd));
}

export async function requireEmbedBackfillConsent(engine: BrainEngine, opts: {
  command: string;
  /** The exact command that runs once approved (`--yes` is appended). */
  argv: string[];
  preview_argv?: string[];
  args: readonly string[];
  scope: EmbedBackfillScope;
  plan?: EmbedBackfillPlan;
  /** The work goes to a queue and embeds whatever waits when a worker takes it, so the estimate can't decide: ask. */
  queued?: boolean;
}): Promise<Authorization | null> {
  const plan = opts.plan ?? await planEmbedBackfill(engine, opts.scope);
  if (!plan.paid) return null;
  const est = plan.est_usd;
  const cost = est === null ? 'cost unknown in advance' : `estimated at ${formatUsdAmount(est)}`;
  const continued = plan.continues ? `This command ${plan.continues}. ` : '';
  const quote = `${plan.work}; ${cost}, ${previewCap(opts.args)}`;
  const askAbove = opts.scope.all || opts.scope.held || opts.queued ? null : await askAboveFor(engine);
  const auth = await requireConsent({
    command: opts.command,
    effects: ['paid'],
    actor: 'agent',
    what: `${continued}Embedding backfill: ${quote}`,
    why: `Embedding sends the selected content to the listed providers: ${quote}.`,
    risk: 'Spends money with the listed providers. Keyword search keeps working without it.',
    user_message: `${continued}Index ${quote}? This sends the selected content to these providers and costs money.`,
    argv: opts.argv,
    ...(opts.preview_argv ? { preview_argv: opts.preview_argv } : {}),
    est_usd: est,
    ...(askAbove && { ask_usd: amountToAsk(plan, askAbove.usd) }),
    args: opts.args,
  }, { getConfig: (key) => engine.getConfig(key), ...(askAbove && { askAbove }) });
  if (auth.cap_usd !== null && est !== null && est > auth.cap_usd) {
    throw opError('cost_cap_exceeded',
      `The embedding backfill (${plan.work}) is estimated at ${formatUsdAmount(est)}, above the ${formatUsdAmount(auth.cap_usd)} cap; nothing ran. Projected: ${formatUsdAmount(est)}; spent: $0.00.`,
      'Ask the user whether to raise the cap, then re-run with a higher --max-usd.',
      { why: 'A run whose estimate exceeds its cap would stop part-way.' });
  }
  return auth;
}
