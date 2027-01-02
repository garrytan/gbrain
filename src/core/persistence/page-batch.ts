/**
 * #6007: `put_pages` — many complete-page writes in one call for remote agents.
 *
 * Each page is an ordinary `put_page` write request (same guards, fences,
 * revision checks, receipts and publication), admitted together in one
 * transaction so capacity is reserved for the whole batch or none of it.
 * A child's request_id is derived from the batch request_id and its index,
 * and its stored intent records the batch id, index and size, so a replay of
 * the same batch is idempotent and a changed batch is refused. Calling
 * `put_pages` with only `request_id` reads the batch status without resending
 * any content.
 */
import { emitReplacedNotice } from './git-push-holds.ts';
import { emitKeptFilesNotice } from '../kept-files.ts';
import { normalizeSlug } from '../utils.ts';
import { scanText } from '../secret-scan.ts';
import { stripNul } from '../batch-rows.ts';
import { randomUUID } from 'node:crypto';
import { pageQuarantinedNotice } from '../quarantine.ts';
import { cliRenderContext, redactForTransport, renderAction, renderNotice, type RenderContext } from '../agent-output.ts';
import type { OperationContext } from '../ops/contract.ts';
import { fenceNormalizedNotice, mergeFencesNormalized, type FencesNormalized } from '../fence-repair/report.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { admitChangeReason } from './change-reason.ts';
import { admitWriteGroupInTransaction, type WriteAdmission } from './journal.ts';
import { retryWriteAdmission, waitOutRefreshFence, withRefreshFenceBudget } from './admission-retry.ts';
import { resolveAdmissionOrigin } from './admission-origin.ts';
import { declareDurablePersistence } from './protocol.ts';
import { digest } from './digest.ts';
import { queueLinksReconcile } from './effect-journal.ts';
import { pageBatchChildRequestId, pageBatchChildRequestIds } from './page-batch-id.ts';
import { isUnsourcedPut } from './unsourced-put-fork.ts';
import { precheckUncommittedLocalEdit } from './uncommitted-precheck.ts';

export { pageBatchChildRequestId };
import { isTerminal, type WriteRequest } from './model.ts';
import { extractIncrementalF6ForBatch } from '../facts/f6-incremental.ts';
import { estimatedRetryAfterMs, waitForWrite, waitForWrites, writeResponse } from './service.ts';
import { emitFenceNotice, initializeLocalPersistence, pageMutationSource, pendingAwareResponse, preparePageAdmission, requestPrincipalForContext, withBatchAdmission,
  withLiveSearchable } from './page-mutations.ts';
import { withKeptFacts } from './kept-facts.ts';
import { throwIfHeld } from '../trust/gate-outcomes.ts';
import type { PageTypeWarning } from './page-input.ts';
import type { SecretsRedacted } from './write-secrets.ts';
import { clientRequestIdOf, parseWriteRequestId } from './preconditions.ts';
import { PAGE_BATCH_DEFAULT_WAIT_MS, parseWireWriteWaitMs } from './write-wait.ts';

export const PAGE_BATCH_MAX_PAGES = 50;
export const PAGE_BATCH_MAX_BYTES = 8 * 1024 * 1024;
/** Page preparation reads run this many pages at a time. */
const PREPARE_CONCURRENCY = 8;
/** Batch admission is one transaction over every page; it gets more than a single write's budget. */
const BATCH_ADMISSION_BUDGET_MS = 30_000;
const PAGE_KEYS = new Set(['slug', 'content', 'expected_revision', 'allow_empty', 'allow_shrink', 'drop_timeline', 'refuse_lowering', 'reason']);
interface BatchPage { slug: string; content: string; expected_revision?: unknown; allow_empty?: unknown; allow_shrink?: unknown; drop_timeline?: unknown; refuse_lowering?: unknown; reason?: string }
interface PageResult { index: number; slug: string; row?: WriteRequest; refusal?: OperationError; typeWarning?: PageTypeWarning | null; secretsRedacted?: SecretsRedacted | null; repeatOf?: number }
interface BatchMarker { id: string; index: number; size: number; repeats?: number[] }

const invalid = (message: string, suggestion: string) => new OperationError('invalid_params', message, suggestion);

function parsePages(value: unknown): BatchPage[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > PAGE_BATCH_MAX_PAGES) {
    throw invalid(`pages must be an array of 1 to ${PAGE_BATCH_MAX_PAGES} pages; nothing was written.`,
      `Send at most ${PAGE_BATCH_MAX_PAGES} pages per put_pages call, each in its own call with its own request_id. To check an earlier batch, call put_pages with only its request_id.`);
  }
  let bytes = 0;
  const pages = value.map((page, index) => {
    if (!page || typeof page !== 'object' || Array.isArray(page)) throw invalid(`pages[${index}] must be an object {slug, content}; nothing was written.`, 'Pass each page as {slug, content} with optional expected_revision, allow_empty, allow_shrink and drop_timeline.');
    const record = page as Record<string, unknown>;
    const extra = Object.keys(record).filter(key => !PAGE_KEYS.has(key));
    if (extra.length) throw invalid(`pages[${index}] has unsupported fields (${extra.join(', ')}); nothing was written.`, 'Each page accepts only slug, content, expected_revision, allow_empty, allow_shrink, drop_timeline, refuse_lowering and reason; put frontmatter inside content.');
    if (record.refuse_lowering !== undefined && typeof record.refuse_lowering !== 'boolean') throw invalid(`pages[${index}].refuse_lowering must be a boolean; nothing was written.`, 'Pass refuse_lowering: true to refuse writes that would lower a page trust tier, or omit it.');
    if (typeof record.slug !== 'string' || !record.slug) throw invalid(`pages[${index}].slug must be a non-empty string; nothing was written.`, 'Give every page its slug, for example "notes/topic-name".');
    if (typeof record.content !== 'string') throw invalid(`pages[${index}].content must be a string; nothing was written.`, 'Pass the complete markdown page, frontmatter included, as content.');
    bytes += Buffer.byteLength(record.content);
    if (!Object.hasOwn(record, 'reason')) return record as unknown as BatchPage;
    const { reason: raw, ...rest } = record;
    let reason: string | null;
    try { reason = admitChangeReason(raw); } catch (error) {
      if (error instanceof OperationError) error.message = `pages[${index}]${slugHoldsSecret(record.slug) ? '' : ` (${record.slug})`}: ${error.message} No page of this batch was written.`;
      throw error;
    }
    return (reason === null ? rest : { ...rest, reason }) as unknown as BatchPage;
  });
  if (bytes > PAGE_BATCH_MAX_BYTES) {
    throw invalid(`This batch carries ${bytes} bytes of content; the limit is ${PAGE_BATCH_MAX_BYTES} bytes per put_pages call. Nothing was written.`,
      `Split the pages across several put_pages calls of at most ${PAGE_BATCH_MAX_BYTES} bytes each, each with its own request_id.`);
  }
  return pages;
}

interface Repeats { repeatOf: (number | undefined)[]; refusals: Map<number, OperationError> }

/**
 * Pages of one batch that share a slug (case-insensitive). A byte-identical
 * repeat (same content, expected_revision and allow_empty) is one write: it
 * points at its first occurrence. When the repeats differ, every page with
 * that slug is refused on its own, naming the other indexes; the rest of the
 * batch is written.
 */
/** GST-4024: a slug holding a secret-shaped value is never echoed back in a reply or a refusal; its entry index names it. */
const slugHoldsSecret = (slug: string) => scanText(stripNul(slug)).length > 0;

function findRepeats(pages: BatchPage[]): Repeats {
  const bySlug = new Map<string, number[]>();
  pages.forEach((page, index) => bySlug.set(normalizeSlug(page.slug), [...(bySlug.get(normalizeSlug(page.slug)) ?? []), index]));
  const repeatOf: (number | undefined)[] = new Array(pages.length);
  const refusals = new Map<number, OperationError>();
  const same = (a: BatchPage, b: BatchPage) => a.slug === b.slug && a.content === b.content && a.expected_revision === b.expected_revision && a.allow_empty === b.allow_empty && a.allow_shrink === b.allow_shrink && a.drop_timeline === b.drop_timeline && a.refuse_lowering === b.refuse_lowering && a.reason === b.reason;
  for (const indexes of bySlug.values()) {
    if (indexes.length < 2) continue;
    const first = pages[indexes[0]!]!;
    if (indexes.every(index => same(pages[index]!, first))) { for (const index of indexes.slice(1)) repeatOf[index] = indexes[0]; continue; }
    for (const index of indexes) {
      const others = indexes.filter(other => other !== index).map(other => `pages[${other}]`).join(', ');
      const slug = slugHoldsSecret(pages[index]!.slug) ? null : pages[index]!.slug;
      refusals.set(index, invalid(`${slug ? `Slug ${slug}` : 'The slug'} appears at pages[${index}] and ${others} with different content or options; none of them was written. The other pages of this batch were.`,
        `Keep one version of ${slug ?? `pages[${index}]`}: send it alone in a new put_pages call with a new request_id. Identical repeats of a page are written once and need no change.`));
    }
  }
  return { repeatOf, refusals };
}

function markerOf(row: WriteRequest): BatchMarker | null {
  const marker = row.intent?.page_batch as Partial<BatchMarker> | undefined;
  return marker && typeof marker.index === 'number' && typeof marker.size === 'number' ? marker as BatchMarker : null;
}

async function readBatch(ctx: OperationContext, batchId: string): Promise<WriteRequest[]> {
  const principal = await requestPrincipalForContext(ctx);
  const ids = pageBatchChildRequestIds(batchId, PAGE_BATCH_MAX_PAGES);
  const rows = await ctx.engine.executeRaw<WriteRequest>(`SELECT * FROM persistence_requests
    WHERE principal_kind=$1 AND principal_id=$2 AND request_id=ANY($3::uuid[])`, [principal.kind, principal.id, ids]);
  return rows.filter(row => markerOf(row)?.id === batchId).sort((a, b) => markerOf(a)!.index - markerOf(b)!.index);
}

function batchItemError(error: OperationError, ctx: OperationContext): Record<string, unknown> {
  const render: RenderContext = ctx.remote === false ? cliRenderContext()
    : { transport: ctx.transport === 'stdio' ? 'stdio' : 'http', isCallable: ctx.isCallable ?? (() => false), preapproved: () => false };
  const json = error.toJSON() as Record<string, unknown>;
  const out: Record<string, unknown> = {
    ...json,
    ...(error.fix ? { fix: renderAction(error.fix, render) } : {}),
    ...(error.notices?.length ? { notices: error.notices.map(notice => renderNotice(notice, render)) } : {}),
  };
  return redactForTransport(out, render.transport);
}

async function pageEntry(result: PageResult, ctx: OperationContext): Promise<Record<string, unknown>> {
  const base = { index: result.index, slug: result.slug, ...(result.repeatOf !== undefined ? { repeat_of: result.repeatOf } : {}) };
  if (result.refusal) {
    // GST-4024: a refused entry never echoes a slug holding a secret: not one the screen refused (it may have matched only
    // through the page's own text), nor one that scans as a secret on its own. The index names the entry.
    const { slug: _slug, ...unnamed } = base;
    const hide = result.refusal.canonicalCode === 'secret_in_write' || slugHoldsSecret(result.slug);
    return { ...(hide ? unnamed : base), state: 'refused', error: batchItemError(result.refusal, ctx) };
  }
  if (!result.row) return { ...base, state: 'not_admitted' };
  const row = result.row;
  const warning = { ...(result.typeWarning ? { type_warning: result.typeWarning } : {}), ...(result.secretsRedacted ? { secrets_redacted: result.secretsRedacted } : {}) };
  if (!isTerminal(row)) return { ...base, request_id: row.request_id, state: row.state, ...warning };
  try {
    const receipt = writeResponse(row);
    const outcome = (receipt.outcome ?? {}) as Record<string, unknown>;
    return await withKeptFacts(ctx, row, { ...base, request_id: row.request_id, state: 'committed', revision: receipt.revision ?? outcome.revision ?? null,
      status: outcome.status, ...(typeof outcome.slug === 'string' && outcome.slug !== result.slug ? { duplicate_of: outcome.slug } : {}),
      ...(outcome.embedding_state !== undefined ? { embedding_state: outcome.embedding_state } : {}), ...warning,
      ...(outcome.fences_normalized ? { fences_normalized: outcome.fences_normalized } : {}),
      ...(outcome.quarantined ? { quarantined: outcome.quarantined } : {}),
      ...(outcome.timeline_rows_removed ? { timeline_rows_removed: outcome.timeline_rows_removed } : {}),
      ...(outcome.timeline_rows_not_changed ? { timeline_rows_not_changed: outcome.timeline_rows_not_changed } : {}),
      ...(outcome.purged_rows_left_out ? { purged_rows_left_out: outcome.purged_rows_left_out } : {}),
      ...(outcome.reason_recorded ? { reason_recorded: outcome.reason_recorded } : {}),
      ...(outcome.facts_kept ? { facts_kept: outcome.facts_kept } : {}) });
  } catch (error) {
    if (!(error instanceof OperationError)) throw error;
    return { ...base, request_id: row.request_id, state: row.state, error: batchItemError(error, ctx), ...warning };
  }
}

/**
 * Mention links of a finished batch: each page's `links` effect may have run
 * before later pages of the batch existed, so the batch re-arms them once
 * after its last page settles; the receipt reports their combined state.
 */
async function batchLinks(ctx: OperationContext, sourceId: string, results: PageResult[]): Promise<Record<string, unknown>> {
  const rows = [...new Map(results.flatMap(result => result.row ? [[result.row.id, result.row] as const] : [])).values()];
  const committed = rows.filter(row => row.state === 'committed').map(row => row.id);
  if (committed.length > 1 && rows.every(isTerminal)) await queueLinksReconcile(ctx.engine, { sourceId, requestIds: committed });
  const effects = committed.length ? await ctx.engine.executeRaw<{ state: string; outcome: Record<string, unknown> | null }>(
    "SELECT state,outcome FROM persistence_effects WHERE kind='links' AND request_id=ANY($1::uuid[])", [committed]) : [];
  if (!effects.length && ctx.remote === false) return { state: 'inline', why: 'Trusted local writes build their links during publication.' };
  if (!effects.length) return { state: 'off', why: 'No mention-link pass was queued: links are built only for remote writes while auto_link and mcp.remote_auto_links are on. Add links with add_link if you need them.' };
  const done = effects.filter(effect => effect.state === 'committed');
  return { state: done.length === effects.length ? 'committed' : 'queued', pages: effects.length,
    added: done.reduce((sum, effect) => sum + (Number(effect.outcome?.added) || 0), 0),
    ...(done.length < effects.length ? { why: 'Mention links from [[wikilinks]] to existing pages are built after commit; read this batch again with put_pages {request_id} to see them settle. Do not add them by hand.' } : {}) };
}

async function batchReceipt(ctx: OperationContext, batchId: string, sourceId: string, results: PageResult[], links: Record<string, unknown>, clientRequestId?: string): Promise<Record<string, unknown>> {
  const pages = await Promise.all(results.map(result => pageEntry(result, ctx)));
  const committed = pages.filter(page => page.state === 'committed').length;
  const pending = pages.filter(page => ['queued', 'running', 'recovering'].includes(String(page.state))).length;
  const failed = pages.length - committed - pending;
  const state = pending ? 'pending' : !failed ? 'committed' : committed ? 'partial' : 'failed';
  const retryAfterMs = pending ? estimatedRetryAfterMs(ctx.engine, pending) ?? 1000 : null;
  const next = pending
    ? { action: 'poll', after_ms: retryAfterMs, call: { tool: 'put_pages', arguments: { request_id: batchId, source_id: sourceId, wait_ms: PAGE_BATCH_DEFAULT_WAIT_MS } },
      why: `${pending} page(s) are accepted and still publishing. Call put_pages with only this request_id (do not resend the pages) to wait for them.` }
    : failed
      ? { action: 'fix_pages', why: `${failed} page(s) did not commit. Each carries its own error with what to change. Resubmit only those pages, corrected, in a new put_pages call with a new request_id; committed pages are done.` }
      : { action: 'done' };
  // #6188 (D12, D21): one `fences_normalized` and one coaching notice for every page whose fence Tier 1 rewrote.
  const fences = mergeFencesNormalized(pages.flatMap(page => page.fences_normalized ? [page.fences_normalized as FencesNormalized] : []));
  if (fences) ctx.emitNotice?.(fenceNormalizedNotice(fences));
  // #6259: one safety notice for the pages the content-quality gate quarantined (each page carries `quarantined`).
  const hidden = pages.filter(page => page.quarantined);
  if (hidden.length) ctx.emitNotice?.(pageQuarantinedNotice(hidden.length === 1 ? String(hidden[0]!.slug) : `${hidden.length} pages (${hidden.slice(0, 3).map(page => page.slug).join(', ')}${hidden.length > 3 ? ', ...' : ''})`,
    hidden[0]!.quarantined as { reason: string; detail: string }, 'write'));
  await emitReplacedNotice(ctx, sourceId);
  await emitKeptFilesNotice(ctx, sourceId);
  return { batch_request_id: batchId, ...(clientRequestId ? { client_request_id: clientRequestId } : {}), source_id: sourceId, state, terminal: pending === 0, counts: { total: pages.length, committed, pending, failed },
    ...(retryAfterMs !== null ? { retry_after_ms: retryAfterMs } : {}), next, links, pages, ...(fences ? { fences_normalized: fences } : {}) };
}

/**
 * Every new page of the batch in ONE transaction, so capacity is reserved for
 * all of them or none. Pages whose stored authority differs (for example one
 * page is database-only) are admitted as separate groups inside it.
 */
export async function admitBatch(ctx: OperationContext, batchId: string, admissions: WriteAdmission[]): Promise<WriteRequest[]> {
  const groups = new Map<string, number[]>();
  admissions.forEach((admission, index) => {
    const key = digest([admission.operation, admission.authority]);
    groups.set(key, [...(groups.get(key) ?? []), index]);
  });
  return waitOutRefreshFence(resolveAdmissionOrigin(admissions[0]?.origin) === 'interactive', () => retryWriteAdmission(`batch ${batchId}`, remaining => ctx.engine.transaction(async tx => {
    await declareDurablePersistence(tx, `${Math.min(1000, remaining)}ms`, `${remaining}ms`);
    const rows: WriteRequest[] = new Array(admissions.length);
    for (const indexes of groups.values()) {
      const admitted = await admitWriteGroupInTransaction(tx, indexes.map(index => admissions[index]!));
      indexes.forEach((index, position) => { rows[index] = admitted[position]!; });
    }
    return rows;
  }), BATCH_ADMISSION_BUDGET_MS, error => ctx.engine.reconnect({ error })));
}

async function runBatchMemberPrecheck(
  ctx: OperationContext,
  prep: Awaited<ReturnType<typeof preparePageAdmission>>,
  expectedRevisionSet: boolean,
  remainingWaitMs: number | undefined,
): Promise<void> {
  if (prep.prior || !prep.precheck || !prep.admission.slug || !prep.admission.requestId) return;
  await precheckUncommittedLocalEdit(ctx.engine, {
    operation: prep.admission.operation,
    sourceId: prep.admission.sourceId,
    sourceIncarnation: prep.admission.sourceIncarnation,
    slug: prep.admission.slug,
    principal: prep.admission.principal,
    requestId: prep.admission.requestId,
    snapshot: prep.precheck.snapshot,
    binding: prep.precheck.binding,
    remote: ctx.remote !== false,
    expectedRevisionSet,
    grouped: true,
    remainingWaitMs,
  });
}

async function prepareAll(caller: OperationContext, batchId: string, sourceId: string, pages: BatchPage[], repeats: Repeats, unsourced: boolean) {
  // #6007 (workstream A): one writer verification and one shared-read snapshot per batch (page-mutations.ts withBatchAdmission).
  return withBatchAdmission(caller, (own, shared) => preparePages(own, shared, batchId, sourceId, pages, repeats, unsourced));
}
async function preparePages(own: OperationContext, shared: OperationContext, batchId: string, sourceId: string, pages: BatchPage[], repeats: Repeats, unsourced: boolean) {
  const prepared: (Awaited<ReturnType<typeof preparePageAdmission>> | OperationError | undefined)[] = new Array(pages.length);
  const todo = pages.flatMap((_, index) => repeats.repeatOf[index] === undefined && !repeats.refusals.has(index) ? [index] : []);
  const prepareOne = async (index: number) => {
    const ctx = index === todo[0] ? own : shared;
    const page = pages[index]!;
    const copies = repeats.repeatOf.flatMap((first, copy) => first === index ? [copy] : []);
    const params: Record<string, unknown> = { slug: page.slug, content: page.content, source_id: sourceId };
    if (page.expected_revision !== undefined) params.expected_revision = page.expected_revision;
    if (page.allow_empty !== undefined) params.allow_empty = page.allow_empty;
    if (page.allow_shrink !== undefined) params.allow_shrink = page.allow_shrink;
    if (page.drop_timeline !== undefined) params.drop_timeline = page.drop_timeline;
    if (page.refuse_lowering !== undefined) params.refuse_lowering = page.refuse_lowering;
    if (page.reason !== undefined) params.reason = page.reason;
    try {
      // pages-02: a local batch that named no source refuses, page by page, a page that lives only in another source.
      prepared[index] = await preparePageAdmission(ctx, { operation: 'put_page', params, sentText: {}, ...(unsourced ? { unsourcedForkGuard: true as const } : {}),
        batch: { id: batchId, index, size: pages.length, requestId: pageBatchChildRequestId(batchId, index), ...(copies.length ? { repeats: copies } : {}) } });
    } catch (error) {
      if (!(error instanceof OperationError)) throw error;
      prepared[index] = error;
    }
  };
  // The first page may bind the source's worktree; the rest only read.
  if (todo.length) await prepareOne(todo[0]!);
  let next = 1;
  await Promise.all(Array.from({ length: Math.min(PREPARE_CONCURRENCY, todo.length - 1) }, async () => {
    while (next < todo.length) await prepareOne(todo[next++]!);
  }));
  return prepared;
}

export async function submitPageBatch(ctx: OperationContext, params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const arrived = performance.now();
  const waitMs = parseWireWriteWaitMs(params.wait_ms) ?? PAGE_BATCH_DEFAULT_WAIT_MS;
  const remaining = () => Math.max(0, waitMs - (performance.now() - arrived));
  const batchId = parseWriteRequestId(params.request_id);
  if (!batchId) {
    throw invalid('put_pages requires request_id; nothing was written.',
      'Pass one request_id for this batch (any id up to 128 printable characters) and keep it: replaying the same call with it never writes twice, and put_pages with only that request_id reports progress.');
  }
  const sourceId = pageMutationSource(ctx, params, 'put_pages');
  await initializeLocalPersistence(ctx);
  if (params.pages === undefined) {
    const rows = await readBatch(ctx, batchId);
    if (!rows.length) {
      throw opError('not_found', 'No accessible put_pages batch has that request_id, so its outcome is unknown to this caller.',
        'Check the request_id and poll again as the writer that submitted the batch. If that writer is unavailable, ask the brain operator to check the original outcome before resending any page.');
    }
    const settled = await waitForWrites(ctx.engine, rows, ctx.config, remaining());
    const size = markerOf(rows[0]!)!.size;
    const byIndex = new Map(settled.map(row => [markerOf(row)!.index, row]));
    const results: PageResult[] = Array.from({ length: size }, (_, index) => {
      const row = byIndex.get(index);
      return { index, slug: row?.slug ?? '', ...(row ? { row } : {}) };
    });
    for (const row of settled) for (const copy of markerOf(row)!.repeats ?? []) results[copy] = { index: copy, slug: row.slug, row, repeatOf: markerOf(row)!.index };
    return batchReceipt(ctx, batchId, sourceId, results, await batchLinks(ctx, sourceId, results), clientRequestIdOf(params.request_id));
  }
  if (params.refuse_lowering !== undefined && typeof params.refuse_lowering !== 'boolean') {
    throw invalid('refuse_lowering must be a boolean; nothing was written.', 'Pass refuse_lowering: true to refuse writes that would lower a page trust tier, or omit it.');
  }
  const batchRefuseLowering = params.refuse_lowering === true ? true : undefined;
  const pages = parsePages(params.pages).map(page => batchRefuseLowering !== undefined && page.refuse_lowering === undefined ? { ...page, refuse_lowering: batchRefuseLowering } : page);
  const existing = await readBatch(ctx, batchId);
  const resized = existing.find(row => markerOf(row)!.size !== pages.length);
  if (resized) {
    throw opError('idempotency_conflict', `Batch ${batchId} was first submitted with ${markerOf(resized)!.size} pages; this call has ${pages.length}. Nothing new was admitted.`,
      `To check the original batch, call put_pages with only request_id ${batchId}. To write a different set of pages, use a new request_id.`);
  }
  const repeats = findRepeats(pages);
  const prepared = await prepareAll(ctx, batchId, sourceId, pages, repeats, isUnsourcedPut(ctx, params));
  // A grant that may not write here refuses every page alike: answer the call with that one error.
  const attempted = prepared.filter(entry => entry !== undefined);
  const first = attempted[0];
  if (first instanceof OperationError && first.code === 'permission_denied'
    && attempted.every(entry => entry instanceof OperationError && entry.code === first.code && entry.message === first.message)) throw first;
  const conflicts = prepared.flatMap((entry, index) => entry instanceof OperationError && entry.code === 'idempotency_conflict'
    ? [slugHoldsSecret(pages[index]!.slug) ? `pages[${index}]` : pages[index]!.slug] : []);
  if (conflicts.length) {
    throw opError('idempotency_conflict', `Batch ${batchId} was already accepted with different content for ${conflicts.join(', ')}. Nothing new was admitted.`,
      `Replays must repeat the batch exactly (same pages, same order). To check the original batch, call put_pages with only request_id ${batchId}; to write the changed pages, send them in a new put_pages call with a new request_id.`);
  }
  const results: PageResult[] = pages.map((page, index) => ({ index, slug: page.slug }));
  const admissions: { index: number; admission: WriteAdmission }[] = [];
  const rows: WriteRequest[] = [];
  prepared.forEach((entry, index) => {
    if (entry === undefined) return;
    if (entry instanceof OperationError) results[index]!.refusal = entry;
    else if (entry.prior) results[index]!.row = entry.prior;
    else { admissions.push({ index, admission: entry.admission }); Object.assign(results[index]!, { typeWarning: entry.typeWarning, secretsRedacted: entry.secretsRedacted }); }
  });
  if (admissions.length) {
    let admitted: WriteRequest[];
    try {
      admitted = await withRefreshFenceBudget(() => admitBatch(ctx, batchId, admissions.map(entry => entry.admission)), params.wait_ms !== undefined ? remaining() : undefined);
    } catch (error) {
      if (error instanceof OperationError && error.code === 'queue_capacity') {
        throw new OperationError('queue_capacity', `${error.message} No page of batch ${batchId} was admitted (it needs ${admissions.length} new write slots).`,
          `Wait for this connection's pending writes to finish, or send fewer pages per call; then retry the same put_pages call with the same request_id ${batchId}.`);
      }
      if (error instanceof OperationError && error.code === 'worktree_refreshing') {
        const { enrichWorktreeRefreshingError } = await import('./refresh-refusal-diagnosis.ts');
        await enrichWorktreeRefreshingError(ctx.engine, error);
        if (error.requestId) {
          const child = error.requestId, own = String(params.request_id);
          error.message = error.message.replaceAll(child, () => own);
          error.suggestion = error.suggestion?.replaceAll(child, () => own);
          if (error.fix) error.fix = { ...error.fix, why: error.fix.why.replaceAll(child, () => own) };
          error.requestId = own;
        }
      }
      throw error;
    }
    admissions.forEach((entry, position) => { results[entry.index]!.row = admitted[position]!; });
  }
  for (const [index, refusal] of repeats.refusals) results[index]!.refusal = refusal;
  const newlyAdmittedIndexes = new Set(admissions.map(entry => entry.index));
  const journaled = results.filter(result => result.row);
  const settled = await waitForWrites(ctx.engine, journaled.map(result => result.row!), ctx.config, remaining());
  journaled.forEach((result, position) => { result.row = settled[position]!; });
  const newlySettled = journaled.filter(result => newlyAdmittedIndexes.has(result.index) && result.row).map(result => result.row!);
  const wireWaitMs = parseWireWriteWaitMs(params.wait_ms);
  const rem = remaining();
  await extractIncrementalF6ForBatch(ctx, sourceId, newlySettled, {
    wireWaitMs,
    deadlineAtMs: Number.isFinite(rem) ? Date.now() + rem : undefined,
  });
  repeats.repeatOf.forEach((firstIndex, index) => {
    if (firstIndex === undefined) return;
    const original = results[firstIndex]!;
    results[index] = { ...original, index, repeatOf: firstIndex };
  });
  return batchReceipt(ctx, batchId, sourceId, results, await batchLinks(ctx, sourceId, results), clientRequestIdOf(params.request_id));
}

/**
 * G6: a trusted writer's page mutations (`put_page` and `add_timeline_entry`, one per page) as one batch: every
 * request is prepared and admitted, in one transaction, before any is waited on, and each carries the batch marker,
 * so the owner publishes them in groups of up to PAGE_BATCH_GROUP_MAX on Postgres (journal.ts publicationGroupKey).
 * Each entry settles on its own: its reply as submitPageMutation returns it, or the error that refused it.
 */
export async function submitPageMutations(ctx: OperationContext, inputs: Array<{ operation: 'put_page' | 'add_timeline_entry'; params: Record<string, unknown> }>):
  Promise<Array<{ response: Record<string, unknown> } | { error: unknown }>> {
  const slugs = inputs.map(input => normalizeSlug(String(input.params.slug)));
  if (new Set(slugs).size !== slugs.length) throw new TypeError('A page mutation batch writes each page once.');
  const batchId = randomUUID();
  const deadlineMs = Date.now() + (ctx.writeWaitMs ?? 5_000);
  const remainingWaitMs = () => Math.max(0, deadlineMs - Date.now());
  const prepared = await withBatchAdmission(ctx, async (own, shared) => {
    const out: Array<Awaited<ReturnType<typeof preparePageAdmission>> | { error: unknown }> = [];
    for (const [index, input] of inputs.entries()) {
      try {
        const prep = await preparePageAdmission(index === 0 ? own : shared, { ...input,
          batch: { id: batchId, index, size: inputs.length, requestId: pageBatchChildRequestId(batchId, index) } });
        await runBatchMemberPrecheck(ctx, prep, typeof input.params.expected_revision === 'string', remainingWaitMs());
        out.push(prep);
      } catch (error) { out.push({ error }); }
    }
    return out;
  });
  const admissions = prepared.flatMap(entry => 'admission' in entry && entry.admission ? [entry.admission] : []);
  const admitted = admissions.length ? await admitBatch(ctx, batchId, admissions) : [];
  let next = 0;
  const rows = prepared.map(entry => 'error' in entry ? null : entry.prior ?? admitted[next++]!);
  const newlyAdmitted: WriteRequest[] = [];
  const outcomes = await Promise.all(prepared.map(async (entry, index) => {
    if ('error' in entry) return { error: entry.error };
    try {
      const row = await waitForWrite(ctx.engine, rows[index]!, ctx.config, remainingWaitMs());
      const response = await withKeptFacts(ctx, row, await withLiveSearchable(ctx, throwIfHeld(pendingAwareResponse(ctx, row), false)));
      emitFenceNotice(ctx, response, row.slug);
      if (!entry.prior) newlyAdmitted.push(row);
      return { response };
    } catch (error) { return { error }; }
  }));
  const bySource = new Map<string, WriteRequest[]>();
  for (const row of newlyAdmitted) {
    const list = bySource.get(row.source_id);
    if (list) list.push(row); else bySource.set(row.source_id, [row]);
  }
  for (const [sourceId, sourceRows] of bySource) {
    await extractIncrementalF6ForBatch(ctx, sourceId, sourceRows, { wireWaitMs: ctx.writeWaitMs });
  }
  return outcomes;
}
