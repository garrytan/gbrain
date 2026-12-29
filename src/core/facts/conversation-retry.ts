import { readSwitch } from '../config-switches.ts';
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { Page } from '../types.ts';
import { StructuredAgentError } from '../errors.ts';
import { opError } from '../ops/contract.ts';
import { classifyPgAccessError } from '../pg-access-classify.ts';
import { resolveModel, resolveTierDefault } from '../model-config.ts';
import { providerItemRefusal } from '../ai/errors.ts';
import { readExtractionReceiptsChecked, setExtractionReceiptChecked, type InputTruncated } from '../extraction-watermark.ts';
import { AGENT_NOISE_SCRUBBER_RULES_VERSION, type AgentNoiseScrubberMode } from '../transcripts/agent-noise-scrubber.ts';
import { CONVERSATION_EXTRACTOR_VERSION } from './audit-sources.ts';
import { unfinishedSections } from './conversation-page-progress.ts';
import { conversationOwner, ownerOf, sourceIdentity } from './conversation-owner-guard.ts';
import { resolveDefaultVisibility, tightenToStoredPage } from './visibility.ts';
import { renderSegmentForExtraction } from './conversation-windows.ts';
import type { ConversationSegment } from './conversation-types.ts';
import { buildExtractorSystem, getExtractorVariant, getFactsExtractionMaxTokens, getFactsExtractionModel,
  getFactsExtractionPromptAppendix, getMissingConfidence, isJunkFilterEnabled } from './extract.ts';

const limit = 3;
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
const digest = (value: unknown) => hash(JSON.stringify(value));
const reasons = ['malformed_output', 'non_terminal_stop', 'truncated_output', 'provider_item_refusal', 'all_windows_declined'] as const;
type Reason = typeof reasons[number];
type Window = { ordinal: number; start: string; end: string };
type Context = ReturnType<typeof makeContext>;

export interface RetryReceipt extends InputTruncated {
  kind: 'extraction_retry_pending' | 'extraction_retry_paused';
  pipeline: 'conversation_facts';
  processed_chars: 0;
  version_token: string;
  context_hash: string;
  page_context_hash: string;
  context_summary: Context['summary'];
  revision: number;
  window_counts: Record<string, number>;
  attempts: number;
  limit: 3;
  paused_window_key?: string;
  last_error_code: Reason;
  last_error_detail?: 'content_rejected' | 'request_too_large';
  last_window: Window | null;
  first_failed_at: string;
  last_failed_at: string;
  pending_request_id?: string;
  preserved_tail_receipt?: InputTruncated;
}

export type RetryPage = Pick<RetryReceipt, 'attempts' | 'limit' | 'last_error_code' | 'last_window' | 'first_failed_at' | 'last_failed_at' | 'context_summary'> &
  { source_id: string; slug: string; sections_saved?: number; sections_total?: number; action: 'paused' | 'would_skip_retry_paused' | 'would_bypass_retry_pause' };
export interface RetryCounts {
  pages_skipped_retry_paused?: number;
  pages_retry_paused?: number;
  retry_paused_pages?: RetryPage[];
}

function makeContext(summary: Record<string, string | number | boolean | null>) {
  return { summary, hash: digest(summary) };
}

export async function conversationFallbackModel(engine: BrainEngine) {
  return await readSwitch(engine, 'conversation_parser.llm_fallback_enabled', false)
    ? resolveModel(engine, { tier: 'utility', fallback: resolveTierDefault('utility') }) : null;
}

export async function retrySettings(engine: BrainEngine, sourceId: string, mode: AgentNoiseScrubberMode, fallback: string | null, injected: boolean) {
  const [model, maxTokens, appendix, variant, junkFilter, missingConfidence, identity, visibility] = await Promise.all([
    injected ? 'injected' : getFactsExtractionModel(engine), getFactsExtractionMaxTokens(engine),
    getFactsExtractionPromptAppendix(engine), getExtractorVariant(engine), isJunkFilterEnabled(engine),
    getMissingConfidence(engine), sourceIdentity(engine, sourceId), resolveDefaultVisibility(engine),
  ]);
  const summary = {
    policy_version: 1, extractor_version: CONVERSATION_EXTRACTOR_VERSION, model, max_tokens: maxTokens,
    prompt_template_sha: hash(`${buildExtractorSystem(true, variant)}\n${buildExtractorSystem(false, variant)}`).slice(0, 16),
    prompt_appendix_sha: appendix ? hash(appendix).slice(0, 16) : null,
    date_grounding: !!variant.dateGrounding, attribution: !!variant.attribution,
    junk_filter_enabled: junkFilter, missing_confidence: missingConfidence,
    scrubber_mode: mode, scrubber_version: mode === 'on' ? AGENT_NOISE_SCRUBBER_RULES_VERSION : null,
    source_owner_sha: digest(ownerOf(identity, sourceId)), llm_fallback_model: fallback,
  };
  return { ...makeContext(summary), visibility };
}

export interface RetryRun {
  engine: BrainEngine;
  sourceId: string;
  signal?: AbortSignal;
  /** Aborts when the page lock is lost. */
  lease?: AbortSignal;
  dryRun: boolean;
  force?: boolean;
  retryPaused?: boolean;
  includeCron?: boolean;
  full: boolean;
  result: RetryCounts;
  settings: () => ReturnType<typeof retrySettings>;
}

export interface RetryGate {
  corrupt: boolean;
  page: Page;
  version: string;
  pageHash: string;
  context: Awaited<ReturnType<typeof retrySettings>>;
  observed: InputTruncated | null;
  prior: RetryReceipt | null;
  tail?: InputTruncated;
}

export function isRetry(receipt?: InputTruncated | null): receipt is RetryReceipt {
  return receipt?.kind === 'extraction_retry_pending' || receipt?.kind === 'extraction_retry_paused';
}

function valid(receipt: RetryReceipt) {
  const counts = receipt.window_counts;
  const sha = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
  const window = receipt.last_window;
  return receipt.pipeline === 'conversation_facts' && receipt.limit === limit && Number.isSafeInteger(receipt.revision)
    && receipt.revision > 0 && Number.isSafeInteger(receipt.attempts) && receipt.attempts > 0
    && typeof receipt.version_token === 'string' && /^(page|sidecar)-/.test(receipt.version_token)
    && !!receipt.context_summary && sha(receipt.page_context_hash) && sha(receipt.context_hash)
    && (window === null || (window && Number.isSafeInteger(window.ordinal) && typeof window.start === 'string' && typeof window.end === 'string'))
    && (receipt.pending_request_id === undefined || /^[0-9a-f-]{36}$/i.test(receipt.pending_request_id))
    && reasons.includes(receipt.last_error_code) && !!counts && Object.keys(counts).length > 0 && Object.keys(counts).length <= 64
    && Object.entries(counts).every(([key, n]) => /^(?:page:all_windows_declined|w:\d+:[a-f0-9]{16})$/.test(key) && Number.isSafeInteger(n) && n > 0)
    && (receipt.kind === 'extraction_retry_pending' ? Object.values(counts).every(n => n < limit)
      : !!receipt.paused_window_key && counts[receipt.paused_window_key] >= limit);
}

export async function clearCompletedRetry(run: RetryRun, page: Page, receipt: InputTruncated | null | undefined, version?: string) {
  if (!run.full || !isRetry(receipt) || version !== receipt.version_token) return;
  try {
    await setExtractionReceiptChecked(run.engine, page.id, 'conversation_facts', receipt.preserved_tail_receipt ?? null, receipt);
  } catch (error) {
    process.stderr.write(`[extract-conversation-facts] ${run.sourceId}:${page.slug}: outcome committed; retry cleanup failed (${classifyPgAccessError(error).reason}). Run gbrain doctor --json.\n`);
  }
}

export async function retryReceipts(engine: BrainEngine, pages: readonly Pick<Page, 'id' | 'slug' | 'source_id'>[]) {
  try {
    return await readExtractionReceiptsChecked(engine, pages.map(p => p.id), 'conversation_facts');
  } catch (error) {
    const reason = typeof engine.executeRaw === 'function' ? classifyPgAccessError(error).reason : 'unsupported raw_sql';
    throw new StructuredAgentError({ class: 'ExtractionReceiptError', code: 'extraction_receipt_unreadable',
      message: `${engine.kind} ${pages[0]?.source_id}:${pages[0]?.slug}: cannot read retry status (${reason}); side_effects: none. Check GBRAIN_DATABASE_URL or DATABASE_URL and run gbrain doctor --json before retrying.` });
  }
}

export async function retryGate(run: RetryRun, page: Page, version: string, observed: InputTruncated | null, sidecar: boolean): Promise<RetryGate> {
  const corrupt = observed !== null && (isRetry(observed) ? !valid(observed)
    : !['head', 'tail_window', 'skipped_too_large', 'no_messages', 'detection_ambiguous', 'grammar_chosen'].includes(observed.kind));
  const [context, owner] = await Promise.all([run.settings(), conversationOwner(run.engine, run.sourceId, page)]);
  const visibility = await tightenToStoredPage(run.engine, run.sourceId, context.visibility, page);
  const pageHash = digest({ input_kind: sidecar ? 'sidecar' : 'page', owner, visibility });
  const prior = !corrupt && isRetry(observed) && observed.version_token === version && observed.context_hash === context.hash
    && observed.page_context_hash === pageHash ? observed : null;
  return { page, version, pageHash, context, observed, prior, corrupt };
}

/** Refuses a page whose receipt cannot be read, except for a paid retry of that one page (`repair`), which replaces the receipt. */
export function refuseCorruptReceipt(run: RetryRun, slug: string, repair: boolean) {
  if (repair && !run.dryRun) return;
  const message = `${run.sourceId}:${slug}: invalid extraction receipt; no model calls`;
  const argv = ['gbrain', 'extract-conversation-facts', '--source-id', run.sourceId, '--slug', slug, '--retry-paused'];
  if (repair) throw opError('extraction_retry_paused', message, 'Ask before retrying this page because it may incur model charges.', {
    detail: 'extraction_receipt_corrupt',
    fix: { argv, ask_user: true, actor: 'user', consent: ['paid'], requires_exclusive: false,
      preview_argv: [...argv, '--dry-run', '--json'], why: 'A new extraction replaces the invalid receipt and may incur model charges.' },
  });
  throw new StructuredAgentError({ class: 'ExtractionReceiptError', code: 'extraction_receipt_corrupt',
    message: `${message}. Preview this page with gbrain extract-conversation-facts --source-id ${run.sourceId} --slug ${slug} --retry-paused --dry-run.` });
}

/** Skips a --since run of an unfinished page whose sections another run already saved. */
export function skipSavedSections(run: RetryRun & { result: { pages_skipped_since: number } }, slug: string): { newEndIso: null } {
  run.result.pages_skipped_since++;
  process.stderr.write(`[extract-conversation-facts] SKIP ${slug}: earlier runs saved sections of this unfinished page, which a --since run would discard; nothing was extracted. Continue it without --since: gbrain extract-conversation-facts --source-id ${run.sourceId} --slug ${slug}${run.retryPaused ? ' --retry-paused' : ''}${run.includeCron ? ' --include-cron' : ''}\n`);
  return { newEndIso: null };
}

export function notePaused(run: RetryRun, slug: string, receipt: RetryReceipt, skipped: boolean) {
  const r = run.result;
  const { attempts, last_error_code, last_window, first_failed_at, last_failed_at, context_summary } = receipt;
  const action = run.dryRun ? run.retryPaused || run.force ? 'would_bypass_retry_pause' : 'would_skip_retry_paused' : 'paused';
  const pages = r.retry_paused_pages ??= [];
  if (pages.length < 50) pages.push({ source_id: run.sourceId, slug, action, attempts, limit, last_error_code,
    last_window, first_failed_at, last_failed_at, context_summary });
  if (!skipped) return;
  r.pages_skipped_retry_paused = (r.pages_skipped_retry_paused ?? 0) + 1;
  if (r.pages_skipped_retry_paused <= 20) process.stderr.write(`[extract-conversation-facts] SKIP ${run.sourceId}:${slug}: extraction_retry_paused (attempts=${attempts}/${limit}, last_error=${last_error_code}, window=${last_window?.ordinal ?? 'all'}); prior facts kept, 0 model calls. Auto-reopens when page/sidecar or extractor settings change. Try again (may cost money; add --dry-run to preview): gbrain extract-conversation-facts --source-id ${run.sourceId} --slug ${slug} --retry-paused${run.includeCron ? ' --include-cron' : ''} (docs/operations/conversation-backfill-outcomes.md#retry-paused-pages)\n`);
}

/** Adds how many sections are already saved to the run's paused pages, once its last batch published. */
export async function noteSavedSections(engine: BrainEngine, result: RetryCounts) {
  const pages = result.retry_paused_pages;
  if (!pages?.length) return;
  try {
    const rows = await unfinishedSections(engine, pages.length, pages.map(p => `${p.source_id}:${p.slug}`));
    for (const row of rows) Object.assign(pages.find(p => p.source_id === row.source_id && p.slug === row.slug)!, { sections_saved: row.saved, sections_total: row.total });
  } catch (error) {
    process.stderr.write(`[extract-conversation-facts] could not read the saved sections of paused pages (${classifyPgAccessError(error).reason})\n`);
  }
}

export async function recordWindowFailure(run: RetryRun, gate: RetryGate, stillCurrent: () => Promise<boolean>,
  failure: { seg: ConversationSegment; ordinal: number; error: unknown } | null): Promise<boolean> {
  const stopped = () => run.signal?.aborted || run.lease?.aborted;
  if (!run.full || stopped()) return false;
  const error = failure?.error as { extractionReason?: string; cause?: unknown } | undefined;
  const detail = error?.extractionReason === 'provider_error' ? providerItemRefusal(error.cause) : null;
  const reason = error?.extractionReason;
  if (failure && !detail && reason !== 'malformed_output' && reason !== 'truncated_output' && reason !== 'non_terminal_stop') return false;
  const code = !failure ? 'all_windows_declined' : detail ? 'provider_item_refusal' : reason as Reason;
  const { page, prior, context, observed } = gate;
  const last = failure ? { ordinal: failure.ordinal, start: failure.seg.startIso, end: failure.seg.endIso } : null;
  const key = failure ? `w:${failure.ordinal}:${hash(renderSegmentForExtraction(page.title || page.slug, failure.seg)).slice(0, 16)}`
    : 'page:all_windows_declined';
  const counts = { ...prior?.window_counts };
  const count = counts[key] = (counts[key] ?? 0) + 1;
  const sticky = prior?.kind === 'extraction_retry_paused';
  const paused = sticky || count >= limit;
  const keys = Object.keys(counts);
  if (keys.length > 64) delete counts[keys.find(k => k !== key && k !== prior?.paused_window_key)!];
  const now = new Date().toISOString();
  const next: RetryReceipt = {
    kind: paused ? 'extraction_retry_paused' : 'extraction_retry_pending', pipeline: 'conversation_facts', processed_chars: 0,
    version_token: gate.version, context_hash: context.hash, context_summary: context.summary, page_context_hash: gate.pageHash,
    revision: (prior?.revision ?? 0) + 1, window_counts: counts, attempts: sticky ? prior.attempts + 1 : count, limit,
    paused_window_key: sticky ? prior.paused_window_key : paused ? key : undefined,
    last_error_code: code, last_error_detail: detail ?? undefined, last_window: last,
    first_failed_at: prior?.first_failed_at ?? now, last_failed_at: now, preserved_tail_receipt: gate.tail,
  };
  try {
    if (!await stillCurrent() || stopped()) return false;
    if (!await setExtractionReceiptChecked(run.engine, page.id, 'conversation_facts', next, observed)) return false;
  } catch (error) {
    process.stderr.write(`[extract-conversation-facts] ${run.sourceId}:${page.slug}: extraction_receipt_write_failed (${classifyPgAccessError(error).reason}); facts not published; another run may incur model charges. Run gbrain doctor --json.\n`);
    return false;
  }
  if (paused) {
    if (!sticky) run.result.pages_retry_paused = (run.result.pages_retry_paused ?? 0) + 1;
    notePaused(run, page.slug, next, false);
  }
  return paused;
}
