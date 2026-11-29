/**
 * The brain server's scope for a remote caller's member call whose privacy and sources come from arguments the client
 * chose (lane L3, slices h0 and g0; coordinator rulings EMBER-L3-a1-hand and EMBER-L3-a1-guards). The server does not
 * trust those arguments. Before the member runs, it sets them to what an in-process remote caller would send:
 *  - the page privacy flag (`excludePrivate`) is the remote read policy of this brain for this caller
 *    (`resolveExcludePrivatePages(engine, true)`, under the caller access record the served session set), whatever the
 *    client sent or left out;
 *  - the sources are narrowed to the source grant of the call's member claim (member-claim.ts), read as in process
 *    (ops/context.ts sourceScopeOpts): a non-empty allowlist is the grant, else the claim's scalar source is. A call
 *    with no claim names no grant, so nothing is read (a remote operation on the client sends its caller's claim, on
 *    the served wire and on the owner socket alike: operation-load.ts, member-claim.ts memberClaimOf). A scope that names no granted source answers the member's empty answer, and nothing is read.
 * A local caller's call runs unchanged. remote-member-policy.ts routes the members of ARG_SCOPES here on both served
 * call paths (a call frame and a call in a transaction the caller holds).
 */
import { currentMemberClaim } from '../../member-claim.ts';
import { resolveExcludePrivatePages } from '../../search/private-visibility.ts';
import type { BrainEngine } from '../../engine.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
type Raw = Record<string, unknown>;

/** The source grant of the current claim: its non-empty allowlist, else its scalar source; null with no claim. */
function grantedSources(): ReadonlySet<string> | null {
  const claim = currentMemberClaim();
  if (!claim) return null;
  const allowed = claim.allowedSources;
  return new Set(allowed && allowed.length > 0 ? allowed : [claim.sourceId]);
}

/**
 * The `sourceId` / `sourceIds` of `opts` narrowed to the grant, or null when no granted source is left (or the call
 * has no claim). A scope with neither reads every source, so it is given the grant.
 */
function narrowSources(opts: Raw): Raw | null {
  const grant = grantedSources();
  if (!grant) return null;
  const ids = Array.isArray(opts.sourceIds) && opts.sourceIds.length > 0 ? (opts.sourceIds as unknown[]) : null;
  if (ids) {
    const kept = ids.filter((id): id is string => typeof id === 'string' && grant.has(id));
    return kept.length > 0 ? { ...opts, sourceIds: kept } : null;
  }
  if (typeof opts.sourceId === 'string') return grant.has(opts.sourceId) ? opts : null;
  return { ...opts, sourceIds: [...grant] };
}

/** One member's scope: it runs the member with the server's arguments, or answers `empty` when nothing may be read. */
interface ArgScope { opts: number; empty: unknown }

/** The closed table: members whose options argument (at index `opts`) carries a page privacy flag and sources. */
const ARG_SCOPES: Readonly<Record<string, ArgScope>> = {
  getPage: { opts: 1, empty: null },
};

/** The member wrapped in its scope for a remote caller, or undefined when the member is not in the table. */
export function remoteArgScope(engine: object, member: string, plain: Member, isRemote: () => boolean): Member | undefined {
  const scope = Object.hasOwn(ARG_SCOPES, member) ? ARG_SCOPES[member]! : undefined;
  if (!scope) return undefined;
  return async (...args) => {
    if (!isRemote()) return plain(...args);
    const given = args[scope.opts];
    const opts: Raw = typeof given === 'object' && given !== null && !Array.isArray(given) ? { ...(given as Raw) } : {};
    const narrowed = narrowSources(opts);
    if (!narrowed) return scope.empty;
    narrowed.excludePrivate = await resolveExcludePrivatePages(engine as BrainEngine, true);
    const next = [...args];
    while (next.length < scope.opts) next.push(undefined);
    next[scope.opts] = narrowed;
    return plain(...next);
  };
}
