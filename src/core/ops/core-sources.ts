/**
 * The sources context_pack's always-loaded core block may read, as a list the session's own sources (`default` plus the home
 * source) are narrowed to; null reads both unnarrowed. A named source reads just that one, and a granted source list is the
 * grant. Every other caller (a local `--as` preview, a remote caller with no source list such as a floor token or a stdio
 * server bound to a member, the trusted local CLI) keeps both sources except the personal sources bound to someone else, the
 * rule a member's own floor read applies (memberFloorScope in access/member-sources.ts): the brain owner, a caller bound to
 * nobody and the trusted local CLI keep both, and `default` stays when nobody owns it, whatever the caller's source is.
 * The source owners are read as the dispatch preamble reads a floor (not remote-marked, outside the caller record): a served
 * client refuses readSharedSourceRows to a remote-marked call, and the rows only narrow this caller's sources, never reach it.
 */
import type { OperationContext } from './contract.ts';
import { boundMemberId, hiddenPersonalSources } from '../access/member-sources.ts';
import { ownerMemberId } from '../access/owner.ts';
import { currentCallerAccess, withoutCallerAccess } from '../search/private-visibility.ts';
import { withRemoteCaller } from '../remote-caller.ts';

export async function coreAllowedSources(ctx: OperationContext, named: boolean, sourceId: string): Promise<string[] | null> {
  if (named) return [sourceId];
  if (ctx.auth?.allowedSources?.length) return ctx.auth.allowedSources;
  const candidates = [...new Set(['default', sourceId || 'default'])];
  const member = boundMemberId(currentCallerAccess().identity);
  if (!member || member === await ownerMemberId(ctx.engine)) return null;
  const hidden = await withoutCallerAccess(() => withRemoteCaller(false, () => hiddenPersonalSources(ctx.engine, candidates, member, false)));
  return hidden.size ? candidates.filter(s => !hidden.has(s)) : null;
}
