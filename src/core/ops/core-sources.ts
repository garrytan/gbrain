/**
 * The sources context_pack's always-loaded core block may read, as a list the session's own sources (`default` plus the home
 * source) are narrowed to; null reads both unnarrowed. A named source reads just that one; a granted source list is the
 * grant; a local `--as` preview reads the member's floor. A remote caller with no source list (a stdio server bound to a
 * member, a token with no grant) reads the floor its context carries, which already dropped every personal source bound to
 * someone else, so `default` leaves the block when `default` is another member's personal source. A remote caller whose
 * context carries no floor is not narrowed, as before.
 */
import type { OperationContext } from './contract.ts';
import { previewSourceIds } from './context.ts';
import { appliesHiddenCitationPolicy } from '../search/private-visibility.ts';

export function coreBlockSources(ctx: OperationContext, named: boolean, sourceId: string): string[] | null {
  if (named) return [sourceId];
  if (ctx.auth?.allowedSources?.length) return ctx.auth.allowedSources;
  const preview = previewSourceIds(ctx);
  if (preview) return preview;
  return appliesHiddenCitationPolicy(ctx) && ctx.localFederatedSourceIds?.length ? ctx.localFederatedSourceIds : null;
}
