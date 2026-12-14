/**
 * The segmented-page owner-only rule.
 *
 * A page stored in segments cannot be cut to hide what a non-owner may not see, and every answer that depends on its
 * stored text (a partial window, a length, a tail digest, a diff, an edit that matches or does not) is a way to read it.
 * So a caller who reads as a non-owner (a remote member credential, and a local `--as` member preview; see
 * readsAsNonOwner) is refused every read, edit and append of such a page, with one refusal that never looks at the text:
 * it is the same for a page that cites a hidden page and a page that cites nothing. The brain owner and the trusted local
 * CLI are unchanged.
 */
import { opError, type OperationError } from '../ops/contract.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { readsAsNonOwner, type ReadAudienceContext } from './read-audience.ts';

export const SEGMENTED_OWNER_ONLY = 'segmented_page_owner_only';

/** The refusal. Its words depend on the slug and source only: no length, no hint of what the page holds. */
export function segmentedOwnerOnlyError(slug: string, sourceId: string): OperationError {
  return opError(SEGMENTED_OWNER_ONLY, `Page ${slug} (source ${sourceId}) is stored in segments; its body is read and changed only by the brain owner, not through this connection.`,
    'Do not retry through this connection. Ask the brain owner to read or change this page, or work on the pages this connection can open in full.');
}

/** Throws the refusal when this read or write acts as a non-owner on a page stored in segments. */
export function assertSegmentedOwnerOnly(ctx: ReadAudienceContext, page: { slug: string; source_id?: string | null; body_storage?: BodyStorage | null }): void {
  if (isSegmentedPage(page) && readsAsNonOwner(ctx)) throw segmentedOwnerOnlyError(page.slug, page.source_id ?? 'default');
}
