/**
 * gbrain#13603: `gbrain facts catch-up` makes the facts that were skipped:
 * while fact extraction was off, for a conversation that was excluded then, or
 * because a page had no write authority. A page's record says why (engine-sql/
 * derived-coverage.ts); `since` also takes pages changed since then that have
 * no record. Nothing here runs by itself: without `apply` it only counts, and
 * every page goes through the conversation exclusions, before it is counted
 * and again right before each call.
 */
import { findFreshExtractionOutcomes, runExtractConversationFactsCore } from '../../commands/extract-conversation-facts.ts';
import { withBudgetTracker } from '../ai/gateway.ts';
import { CHAT_INPUT_CHARS_PER_TOKEN } from '../ai/chat-input-estimate.ts';
import { BudgetExhausted, BudgetTracker, loadPricingOverrides } from '../budget/budget-tracker.ts';
import { pricingSetCommand } from '../budget/no-pricing.ts';
import { usageCostUsd } from '../budget/reservation-cost.ts';
import { readDurableFactsOfferStateSql } from '../engine-sql/derived-coverage.ts';
import { listCatchUpPagesSql, type CatchUpRow } from '../engine-sql/facts-catch-up.ts';
import type { BrainEngine } from '../engine.ts';
import { guestSourceSkip } from '../guests/derived.ts';
import { opError } from '../ops/contract.ts';
import { pageBodyBytes, isSegmentedPage } from '../page-body/page-shape.ts';
import { truthLead } from '../page-body/segment-blocks.ts';
import type { Page } from '../types.ts';
import { runFactsBackstop } from './backstop.ts';
import { conversationRunEstimate, OUTPUT_TOKENS_PER_SEGMENT } from './conversation-budget.ts';
import { detectExcludedCronPage, resolveConversationNoisePolicy } from './conversation-noise-policy.ts';
import { isConversationFactsEligiblePage, requireParseableConversationFlag } from './conversation-types.ts';
import { CONVERSATION_PIPELINE_TYPES, isFactsBackstopEligible } from './eligibility.ts';
import { computeExtractableContentHash, computeExtractableWatermarkSha256, computeExtractableWatermarkSha256Variants, computeFactsPolicyHash, markUnmanagedInProcessFactsPending, recordFactsSkip, runInProcessQueuedExtractionWithCoverage } from './durable-coverage.ts';
import { pageSendCheck, isFactsHold, recordedOrigins } from './exclusions.ts';
import { isConversationPage } from '../cycle/conversation-exclusions.ts';
import { buildExtractorSystem, getExtractorVariant, getFactsExtractionModel, isFactsExtractionEnabled, MAX_TURN_TEXT_CHARS } from './extract.ts';
import { resolvePageWriteNotabilityFilter } from './notability-filter.ts';
import { connectorFactsSession } from './retire.ts';
import { resolveDefaultVisibility } from './visibility.ts';

/** A page this command started and then left for want of budget. */
const STOPPED = 'catch_up_stopped';
export const CATCH_UP_REASONS = ['extraction_disabled', 'excluded_conversation', 'missing_write_authority', 'stale_write_authority', STOPPED] as const;
export const CATCH_UP_DEFAULT_LIMIT = 100;
const NO_RECORD = 'changed_since';
const LEAD_CHARS = 8_000;
const BATCH = 200;

export interface CatchUpOptions { sourceId: string; since?: Date; limit?: number; apply?: boolean; maxUsd?: number }

export interface CatchUpReport {
  source_id: string;
  applied: boolean;
  /** Pages this run takes, by the reason their facts are missing (`changed_since`: no record, found by date). */
  pages: number;
  conversations: number;
  by_reason: Record<string, number>;
  /** Excluded conversations among the pages looked at; never sent. */
  excluded: number;
  /** Pages of this run that aren't conversations and don't say what they were made from, so nothing can tell whether it was an excluded one. */
  origin_not_recorded: number;
  has_more: boolean;
  model: string;
  /** Upper estimate for this run's pages; null when the model has no price. */
  estimated_usd: number | null;
  done: number;
  facts_inserted: number;
  spent_usd: number;
  /** What the caller said a paid run may spend at most; null when they named no amount. */
  limit_usd: number | null;
  failed: Array<{ slug: string; error: string }>;
  stopped: 'budget' | null;
}

interface Picked { row: CatchUpRow; page: Page }
type Lane = { pipeline: 'facts_backstop' | 'conversation_facts'; types: readonly string[] | null; takes: (page: Page) => Promise<boolean> };

/**
 * The two ways a page is read. Each page takes one of them, so nothing is paid
 * for twice: a conversation goes to the conversation extractor, whichever step
 * skipped it, and everything else (and a conversation without readable speaker
 * lines) to the page-write pipeline, if that would read it. A page that
 * either of them has done as it is now takes neither, also when the other one
 * skipped it.
 */
async function catchUpLanes(engine: BrainEngine, sourceId: string): Promise<{ notes: Lane; conversations: Lane }> {
  const policy = await resolveConversationNoisePolicy(engine);
  const strict = await requireParseableConversationFlag(engine);
  const isTalk = (page: Page) => isConversationFactsEligiblePage(page, CONVERSATION_PIPELINE_TYPES, strict) && !detectExcludedCronPage(page, policy).excluded;
  const outcomeOf = async (page: Page) => (await readDurableFactsOfferStateSql(engine, Number(page.id), isSegmentedPage(page) ? '' : computeExtractableContentHash(page.compiled_truth), page.knowledge_revision)).covered ? 'complete'
    : (await findFreshExtractionOutcomes(engine, sourceId, [page], { scrubberMode: policy.scrubberMode })).get(page.slug);
  return {
    notes: { pipeline: 'facts_backstop', types: null, takes: async page => {
      // A body stored in segments is never too short; the other rules still apply to it.
      if (!isFactsBackstopEligible(page.slug, isSegmentedPage(page) ? { type: page.type, frontmatter: page.frontmatter ?? {}, compiled_truth: 'x'.repeat(1000) } : page).ok) return false;
      const outcome = await outcomeOf(page);
      return outcome === 'non_extractable' || (outcome === undefined && !isTalk(page));
    } },
    conversations: { pipeline: 'conversation_facts', types: CONVERSATION_PIPELINE_TYPES, takes: async page => isTalk(page) && await outcomeOf(page) === undefined },
  };
}

/** Up to `limit` pages of one lane that may be sent, with the excluded ones counted beside them. */
async function pick(engine: BrainEngine, opts: CatchUpOptions, lane: Lane, limit: number): Promise<{ picked: Picked[]; excluded: string[]; more: boolean }> {
  const picked: Picked[] = [];
  const excluded: string[] = [];
  for (let afterId = 0; ;) {
    const rows = await listCatchUpPagesSql(engine, { sourceId: opts.sourceId, pipeline: lane.pipeline, reasons: CATCH_UP_REASONS, since: opts.since ?? null, types: lane.types, afterId, limit: BATCH });
    for (const row of rows) {
      afterId = Number(row.page_id);
      const page = await engine.getPage(row.slug, { sourceId: opts.sourceId });
      if (!page || Number(page.id) !== afterId || !await lane.takes(page)) continue;
      const decision = await pageSendCheck(engine, opts.sourceId, { slug: page.slug, type: page.type, title: page.title, frontmatter: page.frontmatter, texts: [] })();
      if (decision === 'exclusions_unreadable') {
        throw opError('config_error', 'The conversation exclusions cannot be read, so no page was sent.', 'Correct the setting named above, then run the command again.');
      }
      if (decision === 'excluded_conversation') { excluded.push(page.slug); continue; }
      if (picked.length === limit) return { picked, excluded, more: true };
      picked.push({ row, page });
    }
    if (rows.length < BATCH) return { picked, excluded, more: false };
  }
}

async function notesEstimate(engine: BrainEngine, model: string, notes: Picked[]): Promise<number | null> {
  const system = buildExtractorSystem(true, await getExtractorVariant(engine)).length;
  const overrides = await loadPricingOverrides(engine);
  let usd = 0;
  for (const { page } of notes) {
    const chars = pageBodyBytes(page);
    const calls = isSegmentedPage(page) ? Math.ceil(chars / MAX_TURN_TEXT_CHARS) : 1;
    const price = usageCostUsd(model, Math.ceil((system + Math.min(chars, MAX_TURN_TEXT_CHARS)) / CHAT_INPUT_CHARS_PER_TOKEN), OUTPUT_TOKENS_PER_SEGMENT, 'chat', overrides);
    if (price === null) return null;
    usd += calls * price;
  }
  return usd;
}

const exhausted = (err: unknown): boolean => {
  for (let e = err, i = 0; e && i < 6; e = (e as { cause?: unknown }).cause, i++) if (e instanceof BudgetExhausted) return true;
  return false;
};

/** One page through the page-write pipeline, under the policy its write had, with the outcome recorded as for any other run. */
async function extractPage(engine: BrainEngine, sourceId: string, { row, page }: Picked): Promise<{ inserted: number; error?: string }> {
  const segmented = isSegmentedPage(page);
  const policy = row.write_policy;
  const source = row.connector_page ? 'sync:import' : 'mcp:put_page';
  const sessionId = policy?.session_key ?? (row.connector_page ? connectorFactsSession(sourceId, page.slug) : `put_page:${page.slug}`);
  const notabilityFilter = policy?.notability_filter ?? (row.connector_page ? 'high-only' : await resolvePageWriteNotabilityFilter(engine));
  const visibility = await resolveDefaultVisibility(engine);
  const policyHash = computeFactsPolicyHash({ notabilityFilter, visibility, originKind: source });
  const text = segmented ? await truthLead(engine, Number(page.id), LEAD_CHARS) : page.compiled_truth;
  const hash = segmented ? null : computeExtractableContentHash(text);
  const pending = await markUnmanagedInProcessFactsPending(engine, { slug: page.slug, sourceId, compiledTruth: text, source, notabilityFilter, visibility, remote: false, sessionId, policyHash });
  if (pending.skipReason === 'body_unchanged') return { inserted: 0 };
  if (pending.skipReason === 'held') return { inserted: 0, error: 'held after earlier failures; see gbrain facts retry-dead --list' };
  let result: Awaited<ReturnType<typeof runFactsBackstop>> | undefined;
  await runInProcessQueuedExtractionWithCoverage(engine, {
    unmanaged: pending.unmanaged, slug: page.slug, sourceId, policyHash, queuedExtractableHash: hash,
    queuedBodySha256: segmented ? null : computeExtractableWatermarkSha256(text),
    queuedBodySha256Candidates: segmented ? null : computeExtractableWatermarkSha256Variants(text),
    matchesSnapshot: snap => segmented ? isSegmentedPage(snap.page) : !isSegmentedPage(snap.page) && computeExtractableContentHash(snap.page.compiled_truth) === hash,
    execute: async hooks => {
      result = await runFactsBackstop({ slug: page.slug, type: page.type, compiled_truth: text, frontmatter: page.frontmatter ?? {}, revision: page.knowledge_revision, ...(segmented ? { segmentedPageId: Number(page.id) } : {}) },
        { engine, sourceId, sessionId, source, mode: 'inline', notabilityFilter, visibility, remote: false, policyHash, ...hooks });
      if (result.mode !== 'inline') throw new Error('the facts pipeline did not run inline');
      const { mode: _mode, ...rest } = result;
      return rest;
    },
  });
  if (!result || result.mode !== 'inline') return { inserted: 0, error: 'the page changed while it was read; run the command again' };
  const why = result.skipped_reason ?? result.skipped;
  return { inserted: result.inserted, ...(why && !isFactsHold(why) ? { error: why } : {}) };
}

export async function runFactsCatchUp(engine: BrainEngine, opts: CatchUpOptions): Promise<CatchUpReport> {
  if (await guestSourceSkip(engine, 'facts_backstop', opts.sourceId)) throw opError('invalid_params', `${opts.sourceId} is a guest source; facts are never made from it.`, 'Pass another source with --source.');
  const maxUsd = opts.maxUsd;
  if (maxUsd !== undefined && !(Number.isFinite(maxUsd) && maxUsd > 0)) throw opError('invalid_params', 'The spending limit must be an amount in dollars above 0.', 'Pass --max-usd <amount>; the preview shows the estimated cost.');
  if (opts.apply && !await isFactsExtractionEnabled(engine)) {
    throw opError('config_error', 'Fact extraction is switched off, so nothing was sent.', 'Switch it on first: gbrain config set facts.extraction_enabled true. New pages and saved sessions then give facts again, too.');
  }
  const limit = opts.limit ?? CATCH_UP_DEFAULT_LIMIT;
  const lanes = await catchUpLanes(engine, opts.sourceId);
  const notes = await pick(engine, opts, lanes.notes, limit);
  const talks = await pick(engine, opts, lanes.conversations, limit - notes.picked.length);
  const model = await getFactsExtractionModel(engine);
  const slugs = talks.picked.map(({ page }) => page.slug);
  const preview = slugs.length ? await runExtractConversationFactsCore(engine, { sourceId: opts.sourceId, slugs, dryRun: true, overrideDisabled: true, sleepMs: 0 }) : null;
  const [notesUsd, talksUsd] = [await notesEstimate(engine, model, notes.picked), (await conversationRunEstimate(engine, preview?.segments_processed ?? 0)).usd];
  const byReason: Record<string, number> = {};
  for (const { row } of [...notes.picked, ...talks.picked]) byReason[row.reason ?? NO_RECORD] = (byReason[row.reason ?? NO_RECORD] ?? 0) + 1;
  const report: CatchUpReport = { source_id: opts.sourceId, applied: opts.apply === true, pages: notes.picked.length, conversations: slugs.length, by_reason: byReason,
    excluded: notes.excluded.length + talks.excluded.length, has_more: notes.more || talks.more, model,
    origin_not_recorded: notes.picked.filter(({ page }) => !isConversationPage(page) && recordedOrigins(page.frontmatter).length === 0).length,
    estimated_usd: notesUsd === null || talksUsd === null ? null : notesUsd + talksUsd, done: 0, facts_inserted: 0, spent_usd: 0, limit_usd: maxUsd ?? null, failed: [], stopped: null };
  if (!opts.apply) return report;
  if (maxUsd !== undefined && report.estimated_usd === null) throw opError('no_pricing', `No price is known for ${model}, so the limit of $${maxUsd} can't be kept and nothing was sent.`, `Register its price first: ${pricingSetCommand(model, 'chat')}. Without --max-usd the run needs no price.`);

  for (const [lane, list] of [[lanes.notes, notes.excluded], [lanes.conversations, talks.excluded]] as const) for (const slug of list) await recordFactsSkip(engine, opts.sourceId, slug, 'excluded_conversation', lane.pipeline);
  const tracker = new BudgetTracker({ maxCostUsd: maxUsd, worstCaseInput: true, label: 'facts-catch-up', pricingOverrides: await loadPricingOverrides(engine) });
  await withBudgetTracker(tracker, async () => {
    for (const picked of notes.picked) {
      try {
        const { inserted, error } = await extractPage(engine, opts.sourceId, picked);
        report.facts_inserted += inserted;
        if (error) report.failed.push({ slug: picked.page.slug, error }); else report.done++;
      } catch (err) {
        if (exhausted(err)) {
          report.stopped = 'budget';
          await recordFactsSkip(engine, opts.sourceId, picked.page.slug, picked.row.reason ?? STOPPED);
          return;
        }
        report.failed.push({ slug: picked.page.slug, error: err instanceof Error ? err.message : String(err) });
      }
    }
    if (!slugs.length) return;
    const run = await runExtractConversationFactsCore(engine, { sourceId: opts.sourceId, slugs, budgetTracker: tracker });
    report.done += run.pages_processed;
    report.facts_inserted += run.facts_inserted;
    report.failed.push(...(run.failed_pages ?? []).map(page => ({ slug: page.slug, error: page.error })));
    if (run.budget_exhausted) report.stopped = 'budget';
  });
  report.spent_usd = tracker.totalSpent;
  return report;
}
