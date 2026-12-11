import type { Page } from '../types.ts';
import type { OperationContext } from './contract.ts';
import { readHolders } from './context.ts';
import { withoutHiddenSourceBullets } from './timeline-quote.ts';
import { sanitizeRemoteBody } from '../remote-body.ts';
import { appliesHiddenCitationPolicy, ownerFenceView } from '../search/private-visibility.ts';
import { heldRowsForCaller } from '../eligibility/fence-overlay.ts';

/**
 * Root A (EMBER-mu-r17): whether this caller reads a page body's privacy fences (the takes fence and every facts row) as
 * stored. Only the trusted local caller does: a remote reader and an operator's local `--as <member>` preview (which runs
 * with `remote` false) read the stripped body the member's own key gets. Every inline-body read decides here, never on
 * the bare `remote` flag.
 */
export function readsFencesAsStored(ctx: Pick<OperationContext, 'remote' | 'applyRemoteReadPolicy'>): boolean {
  return !appliesHiddenCitationPolicy(ctx);
}

/**
 * #3625: strip the takes/private-facts fences from BOTH compiled_truth and
 * timeline before a page reaches an untrusted reader. Pre-#3625 this only
 * covered compiled_truth — a `## Facts` fence written below the
 * `<!-- timeline -->` sentinel lands in the `timeline` column (splitBody's
 * split boundary), which get_page/fetch_page returned verbatim, unstripped.
 * A private fact fence misplaced there was fully readable by any remote MCP
 * caller. Same stripping rule as compiled_truth: takes fence dropped
 * entirely, facts fence keeps only `world`-visibility rows, less those held from a world-only caller (GST-2891).
 * GST-3058 (R94): a caller bound to the brain owner speaking for itself keeps the facts fence as stored, and the takes
 * fence too when it reads every holder (ownerFenceView), the way the local CLI reads the page.
 */
export async function stripPrivacyFencesForRemoteReader(ctx: OperationContext, page: Page): Promise<Page> {
  const omitRows = await heldRowsForCaller(ctx.engine, ctx.remote, { sourceId: page.source_id, slug: page.slug, compiled_truth: page.compiled_truth, timeline: page.timeline });
  const opts = { includeWithdrawn: true, keepMaterializedMarkers: true, omitRows, owner: ownerFenceView(readHolders(ctx)) }; // #5567: markers round-trip remote edits
  const visible = (text: string) => withoutHiddenSourceBullets(ctx, page.source_id, sanitizeRemoteBody(text, opts)); return { ...page, compiled_truth: await visible(page.compiled_truth), timeline: await visible(page.timeline ?? '') };
}

/** The inline page body this caller reads: as stored for the trusted local caller, else with its privacy fences and hidden citation bullets stripped. */
export async function readerVisibleBody(ctx: OperationContext, page: Page): Promise<Page> {
  return readsFencesAsStored(ctx) ? page : stripPrivacyFencesForRemoteReader(ctx, page);
}
