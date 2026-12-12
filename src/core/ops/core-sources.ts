/**
 * The sources context_pack's always-loaded core block may read, as a list the session's own sources (`default` plus the home
 * source) are narrowed to; null reads both unnarrowed. A named source reads just that one, and a granted source list is the
 * grant. Every other caller (a local `--as` preview, a remote caller with no source list such as a floor token or a stdio
 * server bound to a member, the trusted local CLI) keeps both sources except the personal sources bound to someone else, the
 * rule a member's own floor read applies (memberFloorScope in access/member-sources.ts): the brain owner, a caller bound to
 * nobody and the trusted local CLI keep both, and `default` stays when nobody owns it, whatever the caller's source is.
 */
import type { OperationContext } from './contract.ts';
import { boundMemberId, hiddenPersonalSources } from '../access/member-sources.ts';
import { ownerMemberId } from '../access/owner.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';

export async function coreAllowedSources(ctx: OperationContext, named: boolean, sourceId: string): Promise<string[] | null> {
  if (named) return [sourceId];
  if (ctx.auth?.allowedSources?.length) return ctx.auth.allowedSources;
  const candidates = [...new Set(['default', sourceId || 'default'])];
  const member = boundMemberId(currentCallerAccess().identity);
  if (!member || member === await ownerMemberId(ctx.engine)) return null;
  const hidden = await hiddenPersonalSources(ctx.engine, candidates, member, false);
  return hidden.size ? candidates.filter(s => !hidden.has(s)) : null;
}
