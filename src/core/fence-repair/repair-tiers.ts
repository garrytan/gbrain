/**
 * #6188 fence repair tiers for one candidate: the free tiers (Tier 1 rules,
 * Tier 2 verified holders) decide a proposal or what is left, and Tier 3 (the
 * chat model) runs only for residual rows a model can realign, under the
 * per-page cap, the daily USD ledger and the attempt memo.
 *
 * Tier 2 (E12): each `holder_unresolved` cell is looked up with
 * `resolveStrictEntityReference` (no same-name arm), accepting only a
 * `people/` or `companies/` page, with private pages excluded on a world
 * page. A miss stays residual and, being manual-only after Tier 2, is never
 * sent to the model.
 *
 * Every proposal, whichever tier made it, passes `validateFenceRepair`
 * gates (a)-(g) against the bytes as read and is a Tier 1 fixed point (a
 * model answer that is not is normalized once and checked again, E14).
 * Messages and stored verdicts carry reason codes, gate letters and row
 * numbers only.
 */
import type { BrainEngine } from '../engine.ts';
import { isAIInvocationPolicyError } from '../ai/invocation-guard.ts';
import { BackgroundChatRefusedError, withBackgroundChatPreflight } from '../background-chat-policy.ts';
import { resolveStrictEntityReference } from '../entities/resolve.ts';
import { measuredInputTokens } from '../budget/chat-usage.ts';
import { estimateChatCallUsd, settleChatCallUsd, type DailyLedger } from '../budget/daily-ledger.ts';
import type { PricingOverrides } from '../budget/reservation-cost.ts';
import type { NoPricingGuidance } from '../budget/no-pricing.ts';
import type { CapSource } from '../consent.ts';
import { attemptMemoKey, type AttemptClaim, type AttemptStore } from './attempts.ts';
import { storedFenceRows } from './import-step.ts';
import { safeNormalizeFences, FENCE_RULES_VERSION } from './normalize.ts';
import { extractRawRows } from './raw-rows.ts';
import { scanCanonicalFences } from './refusal.ts';
import { GATE_REASONS, renderFenceFix, type FenceMessageLocation } from './reasons.ts';
import { residualLocation } from './tier1.ts';
import { quoteMarkerStep } from './quote-markers.ts';
import { validateFenceRepair } from './validate.ts';
import { callTier3, correctionMessage, FENCE_REPAIR_PROMPT_VERSION, spliceTier3, tier3Requests, tier3TokenBudget, TIER3_REASONS, type Tier3Request, type Tier3Table } from './llm.ts';
import { callTailClassifier, TAIL_PROMPT_VERSION, tailRequest, tailTokenBudget, type TailRequest } from './llm-tail.ts';
import type { FenceCtx, FenceFix, FenceIssue, FencePage, FenceReason, GateLetter } from './types.ts';
import type { FenceTarget } from './repair-io.ts';

export type FenceAnalysis =
  | { status: 'clean' }
  | { status: 'proposal'; tier: 'deterministic' | 'resolver'; after: FencePage; fixes: FenceFix[]; ctx: FenceCtx }
  | { status: 'llm'; base: FencePage; fixes: FenceFix[]; residual: FenceIssue[]; requests: Tier3Request[];
    /** #6377: unclosed fences whose tail holds a pipe; the classifier runs before the row requests. */
    tails: TailRequest[]; ctx: FenceCtx }
  | { status: 'manual'; reason: FenceReason; location: FenceMessageLocation; resolution: string; gate?: GateLetter; rows?: number[] };

/** The holder text of the row an issue names, read from the bytes as written. */
function holderAt(page: FencePage, issue: FenceIssue): string | null {
  const text = issue.section === 'body' ? page.compiled_truth : page.timeline;
  for (const fence of extractRawRows(text ?? '', issue.section).fences) {
    if (fence.kind !== issue.fence) continue;
    const row = fence.rows.find(r => r.line === issue.line);
    const who = row?.byColumn.get('who')?.text.trim();
    if (who) return who;
  }
  return null;
}

/** Tier 2: the verified `people/` / `companies/` slug for each unresolved holder text that resolves strictly. */
async function verifyHolders(engine: BrainEngine, sourceId: string, page: FencePage, issues: readonly FenceIssue[], ctx: FenceCtx): Promise<Map<string, string>> {
  const verified = new Map<string, string>();
  const texts = new Set(issues.filter(i => i.reason === 'holder_unresolved').map(i => holderAt(page, i)).filter((t): t is string => !!t));
  for (const text of texts) {
    const found = await resolveStrictEntityReference(engine, sourceId, text, { excludePrivate: ctx.pageVisibility === 'world' });
    if (found.slug && /^(people|companies)\//.test(found.slug)) verified.set(text, found.slug);
  }
  return verified;
}

function manual(issues: readonly FenceIssue[], extra: { gate?: GateLetter; rows?: number[]; reason?: FenceReason } = {}): FenceAnalysis {
  const location = residualLocation(issues);
  const at = extra.reason ? { ...location, reason: extra.reason, rows: extra.rows ?? location.rows } : location;
  return { status: 'manual', reason: at.reason, location: at, resolution: renderFenceFix(at), ...(extra.gate ? { gate: extra.gate } : {}), ...(extra.rows ? { rows: extra.rows } : {}) };
}

/** A page whose output is a Tier 1 fixed point that compiles. */
function settled(page: FencePage, ctx: FenceCtx): boolean {
  const again = safeNormalizeFences(page, ctx);
  return !again.fixes.length && !again.residual.length && !scanCanonicalFences(page).defects.length;
}

/**
 * The free tiers over a candidate's current bytes: `clean` (nothing to do),
 * a validated `proposal`, `llm` (only Tier 3 residuals are left, with the
 * model requests), or `manual` with the exact location-only edit.
 */
export interface AnalyzeOpts {
  pageId: number | null;
  /** #6377: the caller holds the user's hash-bound approval to close fences ahead of trailing text on a world page (explicit previews and `--expect` applies). */
  approveTailExposure?: boolean;
  /** #6377: fences (`<section>:<kind>`, or `*`) whose tail the classifier judged prose. */
  tailProse?: ReadonlySet<string>;
}

export async function analyzeFences(engine: BrainEngine, target: FenceTarget, opts: AnalyzeOpts): Promise<FenceAnalysis> {
  const plain = await analyzePage(engine, target, target.page, opts);
  if (plain.status === 'clean' || plain.status === 'proposal') return plain;
  // #8059: a page held for a marker quoted in prose is analyzed again with the mentions wrapped in backticks. The quote edit
  // carries its own row and privacy proof (quote-markers.ts), the rest is validated against the quoted page, and only a
  // free proposal replaces the plain verdict: a page that would still need a person or the model keeps it.
  const quoted = quoteMarkerStep(target.page);
  if (!quoted.fixes.length) return plain;
  const rest = await analyzePage(engine, target, quoted.page, opts);
  if (rest.status === 'proposal') return { ...rest, fixes: [...quoted.fixes, ...rest.fixes] };
  const ctx = { ...target.ctx, ...(opts.approveTailExposure ? { approveTailExposure: true } : {}) };
  return rest.status === 'clean' && settled(quoted.page, ctx) ? { status: 'proposal', tier: 'deterministic', after: quoted.page, fixes: quoted.fixes, ctx } : plain;
}

async function analyzePage(engine: BrainEngine, target: FenceTarget, page: FencePage, opts: AnalyzeOpts): Promise<FenceAnalysis> {
  if (!scanCanonicalFences(page).defects.length) return { status: 'clean' };
  let ctx: FenceCtx = { ...target.ctx, ...(opts.approveTailExposure ? { approveTailExposure: true } : {}), ...(opts.tailProse ? { tailProse: opts.tailProse } : {}) };
  let base = safeNormalizeFences(page, ctx);
  if (base.fixes.some(f => f.class === 'renumber')) {
    ctx = { ...ctx, storedRows: await storedFenceRows(engine, target.sourceId, target.slug, opts.pageId) };
    base = safeNormalizeFences(page, ctx);
  }
  let tier: 'deterministic' | 'resolver' = 'deterministic';
  if (base.residual.some(i => i.reason === 'holder_unresolved')) {
    const verified = await verifyHolders(engine, target.sourceId, page, base.residual, ctx);
    if (verified.size) {
      ctx = { ...ctx, verifiedHolders: verified };
      base = safeNormalizeFences(page, ctx);
      tier = 'resolver';
    }
  }
  if (!base.residual.length) {
    if (!base.fixes.length) return manual([{ row: null, column: null, ...scanIssue(page) }]);
    const verdict = validateFenceRepair(page, base.page, { ...ctx, tier, issues: base.fixes });
    if (!verdict.ok) return manual(base.fixes.map(f => ({ ...f, reason: verdict.reason })), { gate: verdict.gate, rows: verdict.rows, reason: verdict.reason });
    if (!settled(base.page, ctx)) return manual(base.fixes.map(f => ({ ...f, reason: 'normalizer_failed' as const })), { reason: 'normalizer_failed' });
    return { status: 'proposal', tier, after: base.page, fixes: base.fixes, ctx };
  }
  // #6377: a tail the classifier must judge is its own request; row issues of that still-unclosed fence wait for the close.
  const tailIssues = base.residual.filter(i => i.reason === 'unclosed_trailing_content');
  const rowIssues = base.residual.filter(i => i.reason !== 'unclosed_trailing_content');
  const manualIssues = rowIssues.filter(i => !TIER3_REASONS.has(i.reason));
  if (manualIssues.length) return manual(manualIssues);
  const tails = tailIssues.map(i => tailRequest(base.page, i, ctx.pageVisibility)).filter((t): t is TailRequest => t !== null);
  if (tails.length !== tailIssues.length) return manual(tailIssues);
  const { requests, ineligible } = tier3Requests(base.page, rowIssues, ctx.pageVisibility);
  const blocking = ineligible.filter(x => !(x.why === 'no_end_marker' && tails.some(t => t.kind === x.kind && t.section === x.section)));
  if (blocking.length || (!requests.length && !tails.length)) return manual(base.residual);
  return { status: 'llm', base: base.page, fixes: base.fixes, residual: base.residual, requests, tails, ctx };
}

function scanIssue(page: FencePage): Pick<FenceIssue, 'fence' | 'section' | 'reason' | 'line'> {
  const defect = scanCanonicalFences(page).defects[0]!;
  return { fence: defect.fence, section: defect.section, reason: defect.reason, line: defect.line };
}

/** The first call's worst-case estimate for every request of a page. */
export function tier3Estimate(requests: readonly Tier3Request[], pricing: { model: string; overrides?: PricingOverrides; capSource: CapSource }, tails: readonly TailRequest[] = []):
  { ok: true; usd: number; estimated: boolean } | { ok: false; reason: 'no_pricing'; guidance: NoPricingGuidance } {
  let usd = 0;
  let estimated = false;
  const budgets = [...tails.map(req => tailTokenBudget(req, pricing.model)), ...requests.map(req => tier3TokenBudget(req, pricing.model))];
  for (const budget of budgets) {
    const quote = estimateChatCallUsd({ model: pricing.model, inputTokens: budget.inputTokens, maxOutputTokens: budget.maxOutputTokens, overrides: pricing.overrides, capSource: pricing.capSource });
    if (!quote.ok) return quote;
    usd += quote.quote.usd;
    estimated ||= quote.quote.estimated;
  }
  return { ok: true, usd, estimated };
}

export interface Tier3Deps {
  ledger: DailyLedger;
  store: AttemptStore;
  model: string;
  overrides?: PricingOverrides;
  capSource: CapSource;
  perPageUsd: number;
  perDayUsd: number;
  /** What is left of the run's own paid-model allowance (`--max-usd`, doctor); undefined = none. */
  allowanceUsd?: number;
  /** Per-call provider timeout. */
  timeoutMs: number;
  now: () => Date;
  /** #6377: re-run the analysis once the classifier judged tails prose (the fences it names may close). */
  reanalyze?: (tailProse: ReadonlySet<string>) => Promise<FenceAnalysis>;
  engine?: BrainEngine;
  unattended?: boolean;
}

export type Tier3Outcome =
  | { ok: true; after: FencePage; spentUsd: number; claim: AttemptClaim; cleared: FenceReason[] }
  | { ok: false; reason: FenceReason | 'claimed_elsewhere' | 'source_background_chat_off'; spentUsd: number; message: string; gate?: GateLetter; rows?: number[];
    /** The whole run should stop (the daily ledger refused the call). */
    stop?: boolean; resetsAt?: string; memoHit?: boolean; guidance?: NoPricingGuidance };

/** The attempt-store candidate of a target: one per file path, else per page slug. */
export function attemptCandidate(target: FenceTarget, incarnation: string) {
  return { sourceId: target.sourceId, incarnation, key: target.path ? `path:${target.path}` : `slug:${target.slug}` };
}

export function tier3Memo(target: FenceTarget, model: string): string {
  return attemptMemoKey({ contentSha256: target.before, model, fenceVersion: FENCE_RULES_VERSION, promptVersion: `${FENCE_REPAIR_PROMPT_VERSION}.${TAIL_PROMPT_VERSION}` });
}

/**
 * Tier 3 for one candidate: claim the attempt (a rejected memo returns its
 * stored verdict and spends nothing), call the model per fence under the
 * ledger, splice, normalize, validate, and re-ask once after a structural
 * failure (gate (a) or (e)); any other gate, or a HOLD, is final.
 * On success the claim is left `settled`: the caller publishes it after the
 * write lands, or marks it transient when the write could not run.
 */
export async function runTier3(target: FenceTarget, initial: Extract<FenceAnalysis, { status: 'llm' }>, incarnation: string, deps: Tier3Deps): Promise<Tier3Outcome> {
  let analysis = initial;
  const claimed = await deps.store.claim(attemptCandidate(target, incarnation), tier3Memo(target, deps.model));
  if (!claimed.ok) {
    if (claimed.reason === 'claimed_elsewhere') return { ok: false, reason: 'claimed_elsewhere', spentUsd: 0, message: 'Another repair run holds this candidate; it is left to that run.' };
    if (claimed.reason === 'store_unavailable') return { ok: false, reason: 'ledger_unavailable', spentUsd: 0, message: 'The repair attempt store could not be read, so no model call was made.' };
    const record = claimed.record;
    const reason = (record.reason ?? 'still_invalid') as FenceReason;
    return { ok: false, reason, spentUsd: 0, memoHit: true, ...(record.gate ? { gate: record.gate as GateLetter } : {}), ...(record.rows ? { rows: record.rows } : {}),
      message: `The model's repair of these exact bytes was already rejected (${reason}${record.gate ? `, gate ${record.gate}` : ''}); no new call is made until the file, the model or the rules change.` };
  }
  let claim = claimed.claim;
  let spent = 0;
  const tables = new Map<number, { table: Tier3Table; text: string }>();
  const transient = async (reason: FenceReason, message: string, extra: Partial<Extract<Tier3Outcome, { ok: false }>> = {}): Promise<Tier3Outcome> => {
    await deps.store.transient(claim, reason);
    return { ok: false, reason, spentUsd: spent, message, ...extra };
  };
  const reject = async (reason: FenceReason, message: string, gate?: GateLetter, rows?: number[]): Promise<Tier3Outcome> => {
    await deps.store.reject(claim, { reason, ...(gate ? { gate } : {}), ...(rows ? { rows } : {}) });
    return { ok: false, reason, spentUsd: spent, message, ...(gate ? { gate } : {}), ...(rows ? { rows } : {}) };
  };
  // #6377: the tail classifier first. A prose verdict lets the structural rule close the fence (private page, or the
  // caller's approval); the re-analysis then decides whether rows still need the model.
  if (analysis.tails.length) {
    const prose = new Set<string>();
    for (const req of analysis.tails) {
      const budget = tailTokenBudget(req, deps.model);
      const quote = estimateChatCallUsd({ model: deps.model, inputTokens: budget.inputTokens, maxOutputTokens: budget.maxOutputTokens, overrides: deps.overrides, capSource: deps.capSource });
      if (!quote.ok) return transient('no_pricing', `A spend cap is set but gbrain has no price for ${deps.model}; no call was made.`, { guidance: quote.guidance });
      const estimate = quote.quote.usd;
      if (spent + estimate > deps.perPageUsd + 1e-9) return transient('budget_exhausted', `The estimated model cost ($${estimate.toFixed(4)}) exceeds fences.repair.max_usd_per_page ($${deps.perPageUsd.toFixed(2)}).`);
      if (deps.allowanceUsd !== undefined && spent + estimate > deps.allowanceUsd + 1e-9) {
        return transient('budget_exhausted', `This run's paid-model allowance ($${deps.allowanceUsd.toFixed(4)} left) cannot cover the estimate ($${estimate.toFixed(4)}).`, { stop: true });
      }
      const reserved = await deps.ledger.reserve(estimate, { capUsd: deps.perDayUsd });
      if (!reserved.ok) {
        if (reserved.reason === 'ledger_unavailable') return transient('ledger_unavailable', 'The spend ledger could not be read, so no model call was made; the next run retries.');
        return transient('budget_exhausted', `The daily fence-repair budget is spent ($${(reserved.committedUsd + reserved.reservedUsd).toFixed(4)} of $${reserved.capUsd.toFixed(2)} committed or reserved today; `
          + `this call needs $${reserved.estimateUsd.toFixed(4)}). It resets at ${reserved.resetsAt}.`, { stop: true, resetsAt: reserved.resetsAt });
      }
      const moved = await deps.store.dispatched(claim, reserved.reservation.id);
      if (!moved.ok) {
        await deps.ledger.release(reserved.reservation.id);
        if (moved.reason === 'lost_claim') return { ok: false, reason: 'claimed_elsewhere', spentUsd: spent, message: 'Another repair run took over this candidate.' };
        return reject('llm_malformed', 'The attempt reached its call limit.');
      }
      claim = moved.claim;
      if (!await deps.ledger.dispatch(reserved.reservation.id)) {
        await deps.ledger.release(reserved.reservation.id);
        await deps.store.settled(claim).then(r => { if (r.ok) claim = r.claim; });
        return transient('ledger_unavailable', 'The spend ledger refused to dispatch the reservation, so no model call was made.');
      }
      const runTail = () => callTailClassifier(req, { model: deps.model, timeoutMs: deps.timeoutMs });
      let answer: Awaited<ReturnType<typeof callTailClassifier>>;
      try {
        answer = deps.unattended && deps.engine ? await withBackgroundChatPreflight(deps.engine, [target.sourceId], runTail) : await runTail();
      } catch (error) {
        if (isAIInvocationPolicyError(error)) {
          await deps.ledger.settle(reserved.reservation.id, 0);
          await deps.store.settled(claim).then(r => { if (r.ok) claim = r.claim; });
          await deps.store.transient(claim, error instanceof BackgroundChatRefusedError ? 'source_background_chat_off' : 'invocation_refused');
          if (error instanceof BackgroundChatRefusedError) {
            return { ok: false, reason: 'source_background_chat_off', spentUsd: spent, message: error.message };
          }
        }
        throw error;
      }
      const actual = settleChatCallUsd(deps.model, answer.result?.usage, estimate, deps.overrides, budget).usd;
      const settle = await deps.ledger.settle(reserved.reservation.id, actual);
      spent += settle.settled ? settle.actualUsd : actual;
      const done = await deps.store.settled(claim);
      if (done.ok) claim = done.claim;
      if (!answer.ok && answer.reason === 'llm_unavailable') return transient('llm_unavailable', `The repair model was unavailable (${answer.error ?? 'provider error'}); the next run retries.`);
      if (!answer.ok && answer.reason === 'llm_declined') return reject('unclosed_ambiguous_tail', 'The repair model could not tell the lines after the table from rows; the fence needs a person to close it.');
      if (!answer.ok) return reject(answer.reason, `The repair model's answer was unusable (${answer.reason}).`);
      if (answer.tail !== 'prose') return reject('unclosed_ambiguous_tail', `The repair model read the lines after the table as ${answer.tail === 'rows' ? 'table rows' : 'unclear'}; the fence needs a person to close it.`);
      prose.add(`${req.section}:${req.kind}`);
    }
    if (!deps.reanalyze) return reject('still_invalid', 'The tail was judged prose but the run cannot re-analyze the page.');
    const next = await deps.reanalyze(prose);
    if (next.status === 'clean') return reject('still_invalid', 'The page came back clean after the tail verdict, so there was nothing to close.');
    if (next.status === 'manual') return reject(next.reason, next.resolution, next.gate, next.rows);
    if (next.status === 'proposal') return { ok: true, after: next.after, spentUsd: spent, claim, cleared: ['unclosed_trailing_content'] };
    if (next.tails.length) return reject('still_invalid', 'The fence did not close after the tail verdict.');
    analysis = { ...next, requests: next.requests };
  }
  let correction: { index: number; gate: GateLetter; rows: number[] } | null = null;
  const measuredInputByRequest = new Map<number, number>();
  for (let round = 0; round < 2; round++) {
    const indexes = correction ? [correction.index] : analysis.requests.map((_, i) => i);
    for (const index of indexes) {
      const req = analysis.requests[index]!;
      const prior = correction ? tables.get(index)!.text : undefined;
      const baseBudget = tier3TokenBudget(req, deps.model);
      const rawBudget = prior !== undefined ? tier3TokenBudget(req, deps.model, { answer: prior }) : baseBudget;
      const measuredBase = correction ? (measuredInputByRequest.get(index) ?? 0) : 0;
      const corrSuffix = correction
        ? Math.max(1, rawBudget.inputTokens - baseBudget.inputTokens,
            Math.ceil((prior!.length + correctionMessage(correction.gate, correction.rows).length) / 3) + 16)
        : 0;
      const budget = measuredBase > 0
        ? { ...rawBudget, inputTokens: Math.max(rawBudget.inputTokens, measuredBase + corrSuffix) }
        : rawBudget;
      const quote = estimateChatCallUsd({ model: deps.model, inputTokens: budget.inputTokens, maxOutputTokens: budget.maxOutputTokens, overrides: deps.overrides, capSource: deps.capSource });
      if (!quote.ok) return transient('no_pricing', `A spend cap is set but gbrain has no price for ${deps.model}; no call was made.`, { guidance: quote.guidance });
      const estimate = quote.quote.usd;
      if (spent + estimate > deps.perPageUsd + 1e-9) {
        if (correction) return reject(GATE_REASONS[correction.gate], `The model's repair failed gate ${correction.gate} and a corrective re-ask would exceed the per-page cap.`, correction.gate, correction.rows);
        return transient('budget_exhausted', `The estimated model cost ($${estimate.toFixed(4)}) exceeds fences.repair.max_usd_per_page ($${deps.perPageUsd.toFixed(2)}).`);
      }
      if (deps.allowanceUsd !== undefined && spent + estimate > deps.allowanceUsd + 1e-9) {
        if (correction) return reject(GATE_REASONS[correction.gate], `The model's repair failed gate ${correction.gate} and this run's allowance cannot cover a corrective re-ask.`, correction.gate, correction.rows);
        return transient('budget_exhausted', `This run's paid-model allowance ($${deps.allowanceUsd.toFixed(4)} left) cannot cover the estimate ($${estimate.toFixed(4)}).`, { stop: true });
      }
      const reserved = await deps.ledger.reserve(estimate, { capUsd: deps.perDayUsd });
      if (!reserved.ok) {
        if (reserved.reason === 'ledger_unavailable') return transient('ledger_unavailable', 'The spend ledger could not be read, so no model call was made; the next run retries.');
        return transient('budget_exhausted', `The daily fence-repair budget is spent ($${(reserved.committedUsd + reserved.reservedUsd).toFixed(4)} of $${reserved.capUsd.toFixed(2)} committed or reserved today; `
          + `this call needs $${reserved.estimateUsd.toFixed(4)}). It resets at ${reserved.resetsAt}.`, { stop: true, resetsAt: reserved.resetsAt });
      }
      const moved = await deps.store.dispatched(claim, reserved.reservation.id);
      if (!moved.ok) {
        await deps.ledger.release(reserved.reservation.id);
        if (moved.reason === 'lost_claim') return { ok: false, reason: 'claimed_elsewhere', spentUsd: spent, message: 'Another repair run took over this candidate.' };
        return reject(correction ? GATE_REASONS[correction.gate] : 'llm_malformed', 'The attempt reached its call limit.', correction?.gate, correction?.rows);
      }
      claim = moved.claim;
      if (!await deps.ledger.dispatch(reserved.reservation.id)) {
        await deps.ledger.release(reserved.reservation.id);
        await deps.store.settled(claim).then(r => { if (r.ok) claim = r.claim; });
        return transient('ledger_unavailable', 'The spend ledger refused to dispatch the reservation, so no model call was made.');
      }
      const runCall = () => callTier3(req, { model: deps.model, timeoutMs: deps.timeoutMs, ...(correction ? { correction: { answer: prior!, gate: correction.gate, rows: correction.rows } } : {}) });
      let answer: Awaited<ReturnType<typeof callTier3>>;
      try {
        answer = deps.unattended && deps.engine ? await withBackgroundChatPreflight(deps.engine, [target.sourceId], runCall) : await runCall();
      } catch (error) {
        if (isAIInvocationPolicyError(error)) {
          await deps.ledger.settle(reserved.reservation.id, 0);
          await deps.store.settled(claim).then(r => { if (r.ok) claim = r.claim; });
          await deps.store.transient(claim, error instanceof BackgroundChatRefusedError ? 'source_background_chat_off' : 'invocation_refused');
          if (error instanceof BackgroundChatRefusedError) {
            return { ok: false, reason: 'source_background_chat_off', spentUsd: spent, message: error.message };
          }
        }
        throw error;
      }
      const measuredIn = measuredInputTokens(answer.result?.usage);
      if (!correction && measuredIn > 0) measuredInputByRequest.set(index, Math.max(measuredInputByRequest.get(index) ?? 0, measuredIn));
      const actual = settleChatCallUsd(deps.model, answer.result?.usage, estimate, deps.overrides, budget).usd;
      const settle = await deps.ledger.settle(reserved.reservation.id, actual);
      spent += settle.settled ? settle.actualUsd : actual;
      const done = await deps.store.settled(claim);
      if (done.ok) claim = done.claim;
      if (!answer.ok && answer.reason === 'llm_unavailable') return transient('llm_unavailable', `The repair model was unavailable (${answer.error ?? 'provider error'}); the next run retries.`);
      if (!answer.ok && answer.reason === 'llm_declined') return reject('llm_declined', 'The repair model declined: a row has more than one reasonable reading, so it needs a person.');
      if (!answer.ok && answer.reason !== 'row_count_changed') return reject(answer.reason, `The repair model's answer was unusable (${answer.reason}).`);
      tables.set(index, { table: answer.table, text: answer.text });
    }
    let current: FencePage | null = analysis.base;
    for (const [index, req] of analysis.requests.entries()) current = current && spliceTier3(current, req, tables.get(index)!.table);
    let failure: { gate: GateLetter; rows: number[]; index: number } | null = null;
    let after: FencePage | null = null;
    if (!current) {
      const index = analysis.requests.findIndex((req, i) => tables.get(i)!.table.rows.length !== req.rows.length);
      failure = { gate: 'e', rows: [], index: Math.max(0, index) };
    } else {
      const final = safeNormalizeFences(current, analysis.ctx);
      const verdict = final.residual.length ? { ok: false as const, gate: 'a' as GateLetter, rows: final.residual.flatMap(i => i.row === null ? [] : [i.row]), fence: final.residual[0]!.fence, section: final.residual[0]!.section }
        : validateFenceRepair(target.page, final.page, { ...analysis.ctx, tier: 'llm', issues: [...analysis.fixes, ...analysis.residual] });
      if (verdict.ok && settled(final.page, analysis.ctx)) after = final.page;
      else {
        const v = verdict.ok ? { gate: 'a' as GateLetter, rows: [] as number[], fence: null, section: null } : verdict;
        const index = analysis.requests.findIndex(req => req.kind === v.fence && req.section === v.section);
        failure = { gate: v.gate, rows: v.rows, index: index < 0 ? 0 : index };
      }
    }
    if (after) {
      const cleared = [...new Set([...initial.residual, ...analysis.residual].map(i => i.reason))].sort();
      return { ok: true, after, spentUsd: spent, claim, cleared };
    }
    // Only a structural failure earns the re-ask: naming gate (f) steers a model toward whatever placement the gates allow.
    if (round === 0 && (failure!.gate === 'a' || failure!.gate === 'e')) { correction = failure; continue; }
    return reject(GATE_REASONS[failure!.gate], `LLM repair rejected by gate ${failure!.gate}; needs a manual edit${failure!.rows.length ? ` at row(s) ${failure!.rows.join(', ')}` : ''}.`, failure!.gate, failure!.rows);
  }
  return reject('still_invalid', 'LLM repair did not settle.');
}
