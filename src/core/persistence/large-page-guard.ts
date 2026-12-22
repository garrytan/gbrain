/**
 * Large pages (Wave A): put_page / capture / upload guard against replacing a
 * large page with a window of it. Above the active inline read size a get_page
 * read returns an outline and windows, not the body, so a replacement must name
 * the revision it read (force does not stand in for it) and may not be much
 * smaller than the caller-visible body unless the caller says so with
 * allow_shrink: true (via put_page). Stored sizes are measured on the caller's
 * remote read projection so hidden takes fences, non-world facts, and held rows
 * never lock out round-trips or leak stored byte volume.
 */
import { DEFAULT_INLINE_BODY_BYTES, inlineBodyBytes } from '../ops/get-page-body.ts';
import { opError, OperationError, type OperationContext } from '../ops/contract.ts';
import { readHolders } from '../ops/context.ts';
import { fenceBody, isSegmentedPage, pageBodyBytes } from '../page-body/page-shape.ts';
import { confirmBodyPin, openSegmentedBody } from '../page-body/read-range.ts';
import { segmentedReadDocument } from '../page-window/segmented.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { heldRowsForCaller, loadFenceChunkOverlay } from '../eligibility/fence-overlay.ts';
import { ownerFenceView, storedFactsShown, worldOnlyFacts } from '../search/private-visibility.ts';
import { storedWriterReadsHeld } from './page-visibility.ts';
import { readLargePageRefusalDetail } from './publication-failure.ts';
import type { GBrainConfig } from '../config.ts';
import { PAGE_CHANGED_DURING_PREPARATION_MESSAGE, type PageSnapshot } from '../page-state/types.ts';
import type { BrainEngine } from '../engine.ts';
import type { WriteAuthority, WriteRequest } from './model.ts';

/** A replacement under this fraction of the stored visible body counts as a shrink. */
export const SHRINK_REFUSE_FRACTION = 0.5;
export type LargePageGuardOp = 'put_page' | 'capture';

const sizeFix = (slug: string, sourceId: string) => ({ argv: ['gbrain', 'get', '--source', sourceId, '--', slug],
  mcp: { tool: 'get_page', arguments: { slug, source_id: sourceId, body: 'none' } },
  consent: [], actor: 'agent' as const, requires_exclusive: false, why: "Returns the page's revision and size without its body." });

const forceSuggestion = (op: LargePageGuardOp): string => op === 'capture'
  ? "Read the revision with get_page body: 'none' and change the part you mean with edit_page, or send the complete page with that expected_revision (use put_page on starter surfaces where capture omits expected_revision)."
  : "Read the revision with get_page body: 'none' and change the part you mean with edit_page, or send the complete page with that expected_revision.";

const shrinkSuggestion = (op: LargePageGuardOp): string => op === 'capture'
  ? "A window or outline sent back as the page would delete the unread rest. Change part of the page with edit_page (revision from get_page body: 'none'); use put_page with allow_shrink: true and expected_revision only when the smaller content is the intended complete page."
  : "A window or outline sent back as the page would delete the unread rest. Change part of the page with edit_page (revision from get_page body: 'none'); pass allow_shrink: true only when the smaller content is the intended complete page.";

/** Active large-page write guard threshold: min(256 KB, mcp.inline_body_bytes), fail-closed on DB errors. */
async function effectiveLargePageThreshold(
  engine: Pick<BrainEngine, 'getConfig'>,
  config?: GBrainConfig,
): Promise<number> {
  return Math.min(DEFAULT_INLINE_BODY_BYTES, await inlineBodyBytes({ engine, config }, { failClosed: true }));
}

function assertNotForcedLargeReplace(
  slug: string,
  sourceId: string,
  intent: Record<string, unknown>,
  stored: number,
  threshold: number,
  operation: LargePageGuardOp,
): void {
  if (intent.expected_revision !== undefined || intent.force !== true) return;
  const e = new OperationError('revision_required', `Page ${slug} is ${stored} bytes, over the ${threshold}-byte inline read size; replacing it needs expected_revision (force does not apply). Nothing was written.`,
    forceSuggestion(operation));
  e.detail = JSON.stringify({ stored_bytes: stored, inline_body_bytes: threshold });
  e.fix = sizeFix(slug, sourceId);
  e.contractVersion = 1;
  throw e;
}

function assertNotShrunk(
  slug: string,
  sourceId: string,
  stored: number,
  next: number,
  threshold: number,
  operation: LargePageGuardOp,
): void {
  if (next >= stored * SHRINK_REFUSE_FRACTION) return;
  throw opError('page_shrink_refused',
    `Refusing to replace ${slug} (${stored} bytes, over the ${threshold}-byte inline read size) with ${next} bytes: under ${Math.round(SHRINK_REFUSE_FRACTION * 100)}% of the stored body. Nothing was written.`,
    shrinkSuggestion(operation),
    { detail: JSON.stringify({ stored_bytes: stored, content_bytes: next, min_bytes: Math.ceil(stored * SHRINK_REFUSE_FRACTION), inline_body_bytes: threshold }), fix: sizeFix(slug, sourceId) });
}

/** Empty-body overwrite refusal for put_page and capture, redirecting capture callers to put_page allow_empty. */
export function emptyOverwriteRefusal(slug: string, operation: LargePageGuardOp = 'put_page'): OperationError {
  if (operation === 'capture') {
    return new OperationError('invalid_params',
      `Refusing to overwrite existing non-empty page '${slug}' with empty content. Use capture --file PATH --slug SLUG for file input, or use put_page with allow_empty:true and expected_revision to intentionally clear it.`,
      'Use capture --file PATH --slug SLUG for file input, or use put_page with allow_empty:true and expected_revision to intentionally clear it.');
  }
  return new OperationError('invalid_params',
    `Refusing to overwrite existing non-empty page '${slug}' with empty content. Use capture --file PATH --slug SLUG for file input; set allow_empty:true to intentionally clear it.`,
    'Use capture --file PATH --slug SLUG for file input, or pass allow_empty:true with the expected revision to intentionally clear it.');
}

/** Reconstruct bounded detail, suggestion, and fix for a terminal preparation-time large-page refusal receipt. */
export function storedLargePageRefusal(row: Pick<WriteRequest, 'error_code' | 'error_detail' | 'operation' | 'slug' | 'source_id'>): { detail: string; suggestion: string; fix: ReturnType<typeof sizeFix> } | undefined {
  const d = readLargePageRefusalDetail(row.error_detail);
  if (!d) return undefined;
  const op: LargePageGuardOp = row.operation === 'capture' ? 'capture' : 'put_page';
  const payload = row.error_code === 'page_shrink_refused' && d.content_bytes !== undefined && d.min_bytes !== undefined
    ? { stored_bytes: d.stored_bytes, content_bytes: d.content_bytes, min_bytes: d.min_bytes, inline_body_bytes: d.inline_body_bytes }
    : { stored_bytes: d.stored_bytes, inline_body_bytes: d.inline_body_bytes };
  return {
    detail: JSON.stringify(payload),
    suggestion: row.error_code === 'page_shrink_refused' ? shrinkSuggestion(op) : forceSuggestion(op),
    fix: sizeFix(row.slug, row.source_id),
  };
}

/**
 * Admission against an already-loaded snapshot (used after authorization and
 * replay for put_page, put_pages, capture, and commit_page_upload). Measures
 * the caller's remote read projection so hidden takes/private facts/held rows
 * never leak raw stored bytes or block round-trip edits.
 */
function segmentedDriftConflict(): OperationError {
  return new OperationError('revision_conflict', PAGE_CHANGED_DURING_PREPARATION_MESSAGE, 'Read its current revision and submit the updated intent with a new request_id.');
}

async function segmentedProjectionBytes(engine: BrainEngine, snapshot: PageSnapshot, hideHeld: boolean): Promise<number> {
  try {
    const body = await openSegmentedBody(engine, {
      pageId: snapshot.page.id,
      pin: { revision: snapshot.revision, generation: snapshot.bodyGeneration },
      hideHeld,
    });
    const total = (await segmentedReadDocument(engine, body)).total;
    await confirmBodyPin(engine, body);
    return total;
  } catch (error) {
    if (error instanceof OperationError && (error.canonical ?? error.code) === 'revision_changed') throw segmentedDriftConflict();
    if (error instanceof OperationError && (error.code === 'page_body_rows_unreadable' || error.code === 'page_projection_stale') && snapshot.bodyGeneration !== undefined) {
      const live = await engine.readPageSnapshot(snapshot.page.slug, { sourceId: snapshot.page.source_id, includeDeleted: true });
      if (live && live.page.id === snapshot.page.id && live.bodyGeneration === snapshot.bodyGeneration) throw error;
      throw segmentedDriftConflict();
    }
    if (error instanceof Error && /^Page \d+ is not a segmented page\.$/.test(error.message)) throw segmentedDriftConflict();
    throw error;
  }
}

/** What a stored write's caller read of a page: held rows, the owner's own view, a segmented page as stored. */
export async function storedAuthorityView(
  engine: BrainEngine,
  authority: WriteAuthority,
  keepHiddenRows: boolean,
  segmented: boolean,
): Promise<{ readsHeld: boolean; owner: { keepTakes: boolean } | undefined; segmentedFull: boolean }> {
  const readsHeld = !keepHiddenRows && await storedWriterReadsHeld(engine, authority);
  const widened = readsHeld && authority.ownerWidened === true;
  const owner = widened ? { keepTakes: authority.ownerTakesKept === true } : undefined;
  return { readsHeld, owner, segmentedFull: segmented && widened && authority.ownerTakesKept === true };
}

export async function assertLargePageSnapshotAdmission(
  ctx: OperationContext,
  slug: string,
  sourceId: string,
  intent: Record<string, unknown>,
  snapshot: PageSnapshot | null,
  operation: LargePageGuardOp = 'put_page',
  authority?: WriteAuthority,
): Promise<void> {
  if (!snapshot || snapshot.page.deleted_at) return;
  const ref = intent.body_ref as { bytes?: unknown } | undefined;
  if (typeof intent.content !== 'string' && !Number.isSafeInteger(ref?.bytes)) return;
  const threshold = await effectiveLargePageThreshold(ctx.engine, ctx.config);
  const segmented = isSegmentedPage(snapshot.page);
  const replayView = ctx.replayAuthority && authority
    ? await storedAuthorityView(ctx.engine, authority, intent.keep_hidden_rows === true, segmented) : null;
  const holders = replayView ? undefined : readHolders(ctx);
  const owner = replayView ? replayView.owner : ownerFenceView(holders);
  const segmentedFull = replayView ? replayView.segmentedFull : (segmented && storedFactsShown(holders, true));
  const hideHeld = replayView ? !replayView.readsHeld : worldOnlyFacts(ctx.remote);
  let stored: number;
  if (segmented) {
    stored = segmentedFull
      ? pageBodyBytes(snapshot.page)
      : await segmentedProjectionBytes(ctx.engine, snapshot, hideHeld);
  } else {
    const omitRows = replayView
      ? (replayView.readsHeld ? undefined : (await loadFenceChunkOverlay(ctx.engine, { sourceId, slug, ...fenceBody(snapshot.page) }, { hideHeld: true }))?.held)
      : await heldRowsForCaller(ctx.engine, ctx.remote, { sourceId, slug, ...fenceBody(snapshot.page) });
    const sanitize = (text: string) => sanitizeRemoteBody(text, { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows, owner });
    stored = pageBodyBytes(snapshot.page, { transform: sanitize });
  }
  if (stored <= threshold) return;
  const nextOwner = segmented ? (segmentedFull ? owner : undefined) : owner;
  const next = typeof intent.content === 'string'
    ? Buffer.byteLength(sanitizeRemoteBody(intent.content, { includeWithdrawn: true, keepMaterializedMarkers: true, owner: nextOwner }), 'utf8')
    : Number(ref!.bytes);
  assertNotForcedLargeReplace(slug, sourceId, intent, stored, threshold, operation);
  if (intent.allow_shrink !== true) assertNotShrunk(slug, sourceId, stored, next, threshold, operation);
}

/** Preparation: the same revision and shrink rules on the visible parsed body, against the locked snapshot. */
export async function assertLargePageReplacement(
  engine: BrainEngine,
  row: Pick<WriteRequest, 'slug' | 'source_id' | 'operation' | 'intent' | 'authority'>,
  snapshot: PageSnapshot,
  incoming: { compiled_truth: string; timeline?: string | null },
  config?: GBrainConfig,
): Promise<void> {
  const intent = (row.intent ?? {}) as Record<string, unknown>;
  const operation: LargePageGuardOp = row.operation === 'capture' ? 'capture' : 'put_page';
  const threshold = await effectiveLargePageThreshold(engine, config);
  const segmented = isSegmentedPage(snapshot.page);
  const { readsHeld, owner, segmentedFull } = await storedAuthorityView(engine, row.authority, intent.keep_hidden_rows === true, segmented);
  let stored: number;
  if (segmented) {
    stored = segmentedFull
      ? pageBodyBytes(snapshot.page)
      : await segmentedProjectionBytes(engine, snapshot, !readsHeld);
  } else {
    const omitRows = readsHeld ? undefined
      : (await loadFenceChunkOverlay(engine, { sourceId: row.source_id, slug: row.slug, ...fenceBody(snapshot.page) }, { hideHeld: true }))?.held;
    const sanitize = (text: string) => sanitizeRemoteBody(text, { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows, owner });
    stored = pageBodyBytes(snapshot.page, { transform: sanitize });
  }
  if (stored <= threshold) return;
  assertNotForcedLargeReplace(row.slug, row.source_id, intent, stored, threshold, operation);
  if (intent.allow_shrink === true) return;
  const nextOwner = segmented ? (segmentedFull ? owner : undefined) : owner;
  const next = pageBodyBytes(incoming, { transform: text => sanitizeRemoteBody(text, { includeWithdrawn: true, keepMaterializedMarkers: true, owner: nextOwner }) });
  assertNotShrunk(row.slug, row.source_id, stored, next, threshold, operation);
}
