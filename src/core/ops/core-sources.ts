/**
 * The sources context_pack's always-loaded core block may read, as a list the session's own sources (`default` plus the home
 * source) are narrowed to; null reads both unnarrowed. A named source reads just that one, and a granted source list is the
 * grant. The trusted local CLI (a read the hidden-citation policy does not apply to) keeps both. Every other caller keeps both
 * sources except the personal sources bound to someone else, the rule a member's own floor read applies (memberFloorScope in
 * access/member-sources.ts), judged by who the read is made as:
 *  - a local `--as` preview: the previewed member (the owner keeps both; a preview bound to nobody keeps neither personal source);
 *  - an attested call (x-qm-actor): the person the actor names, with no owner exemption (attestedReadScope);
 *  - a call that asserts an audience (on_behalf_of): the audience's one member, or nobody for a guest, a group or several members,
 *    so no personal source is kept; the owner exemption is the credential's own and never one an audience names;
 *  - any other remote call: its credential's member (or the stdio member), as the dispatch preamble reads a floor (floorMember in
 *    mcp/session-dispatch.ts); the brain owner and a caller bound to nobody keep both.
 * A source owner lookup that fails keeps neither source (fail closed). The source owners are read as the dispatch preamble reads a
 * floor (not remote-marked, outside the caller record): a served client refuses readSharedSourceRows to a remote-marked call, and
 * the rows only narrow this caller's sources, never reach it.
 */
import type { OperationContext } from './contract.ts';
import { boundMemberId, hiddenPersonalSources } from '../access/member-sources.ts';
import { boundIdentity } from '../access/caller.ts';
import { ownerMemberId } from '../access/owner.ts';
import { appliesHiddenCitationPolicy, currentCallerAccess, withoutCallerAccess } from '../search/private-visibility.ts';
import { withRemoteCaller } from '../remote-caller.ts';

export async function coreAllowedSources(ctx: OperationContext, named: boolean, sourceId: string): Promise<string[] | null> {
  if (named) return [sourceId];
  if (ctx.auth?.allowedSources?.length) return ctx.auth.allowedSources;
  if (!appliesHiddenCitationPolicy(ctx)) return null;
  const candidates = [...new Set(['default', sourceId || 'default'])];
  try {
    const member = await readingMember(ctx);
    if (member === null) return null;
    const hidden = await withoutCallerAccess(() => withRemoteCaller(false, () => hiddenPersonalSources(ctx.engine, candidates, member, false)));
    return hidden.size ? candidates.filter(s => !hidden.has(s)) : null;
  } catch { return []; }
}

/** The member the call reads as; '' reads as nobody (every personal source is hidden); null reads unnarrowed (the owner, or a caller bound to nobody). */
async function readingMember(ctx: OperationContext): Promise<string | null> {
  const access = currentCallerAccess();
  if (ctx.applyRemoteReadPolicy === true || access.applyRemoteReadPolicy) return access.owner ? null : boundMemberId(access.identity) ?? '';
  if (access.actor?.member) return access.actor.member;
  if (access.audience) return access.owner ? null : boundMemberId(access.identity) ?? '';
  const bound = await withoutCallerAccess(() => withRemoteCaller(false, async () =>
    boundMemberId(await boundIdentity(ctx.engine, ctx.auth, ctx.transport, ctx.transport === 'stdio' && !ctx.auth ? ctx.stdioMember : undefined))));
  return !bound || bound === await ownerMemberId(ctx.engine) ? null : bound;
}
