/**
 * The owner's check of a served frame's stored-slug claim.
 *
 * The SQL engines' validateSlug keeps the stored-slug scope's spelling, so only the write members that run it read the
 * scope. The claim covers exactly those members (a closed list), each read from its exact parameter slots. Every other
 * member, every read among them, never consults the claim: it is not checked, no page is read, and the call runs
 * unscoped. A claim the check rejects is dropped the same way, so the reply never depends on a page the caller may not
 * address. A claim whose page lookup fails is neither: the call ends with that error.
 */
import { withMemberClaim, type MemberClaim } from '../../member-claim.ts';
import { withRemoteCaller } from '../../remote-caller.ts';
import { normalizeSlug } from '../../utils.ts';
import { withCallerAccess, withoutCallerAccess, type CallerAccess } from '../../search/private-visibility.ts';

/** The write members that read the stored-slug scope (validateSlug on args[0]), with the slot of each one's options record. */
const SCOPED_WRITE_OPTIONS: ReadonlyMap<string, number> = new Map([['putPage', 2], ['upsertChunks', 2], ['sealChunks', 2]]);

/** A record decoded from the wire: no array, no class instance. */
function plainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * The sources a call writes `storedSlug` in, read from the member's own slots, or null when the claim cannot apply:
 * an unlisted member, a target that is not byte-equal, or an options record of the wrong shape. lockPageKeys names
 * each key's source; every key whose slug is `storedSlug` must be a plain record with a string source. An empty source
 * id names no source, so it drops the claim.
 */
function claimedSources(member: string, storedSlug: string, args: unknown[]): string[] | null {
  if (member === 'lockPageKeys') {
    const keys = args[0];
    if (args.length !== 1 || !Array.isArray(keys)) return null;
    const sources = new Set<string>();
    for (const key of keys) {
      if (!plainRecord(key)) return null;
      if (key.slug !== storedSlug) continue;
      if (typeof key.sourceId !== 'string' || key.sourceId.length === 0) return null;
      sources.add(key.sourceId);
    }
    return sources.size ? [...sources] : null;
  }
  const slot = SCOPED_WRITE_OPTIONS.get(member);
  if (slot === undefined || args[0] !== storedSlug) return null;
  const opts = args[slot];
  if (opts === undefined) return ['default'];
  if (!plainRecord(opts)) return null;
  if (opts.sourceId === undefined) return ['default'];
  return typeof opts.sourceId === 'string' && opts.sourceId.length > 0 ? [opts.sourceId] : null;
}

/**
 * Whether a stored-slug scope reaches this call at all: a listed write whose slots name `storedSlug`, where `storedSlug`
 * is not already the normal form (validateSlug gives the same key with or without such a scope). Only such a call sends
 * the scope on the wire; every other call is the same with or without it.
 */
export function storedSlugApplies(member: string, storedSlug: string, args: unknown[]): boolean {
  return storedSlug !== normalizeSlug(storedSlug) && Array.isArray(args) && claimedSources(member, storedSlug, args) !== null;
}

/**
 * Whether the claim holds: the member is a listed write, its target is `storedSlug` byte for byte, every source it
 * writes that slug in is inside the caller's write grant (the member claim's source; no claim: an entitled caller),
 * and in each of them a live page stored under exactly that spelling is one the caller may read. The read runs under
 * the caller's member claim, remote mark and access record. Any negative answer drops the claim (false). A lookup that
 * throws is not a negative answer: it rejects with that error, so the caller ends the call instead of running it under
 * the normalized key, which would write a different page.
 */
export async function storedSlugClaimHolds(engine: unknown, member: string, storedSlug: string, args: unknown[],
  ctx: { access: CallerAccess | null; claim: MemberClaim | null; remote: boolean }): Promise<boolean> {
  if (!Array.isArray(args)) return false;
  const sources = claimedSources(member, storedSlug, args);
  if (!sources) return false;
  if (ctx.claim && sources.some(source => source !== ctx.claim!.sourceId)) return false;
  const reader = engine as { readPageSnapshot?(slug: string, opts: object): Promise<{ page?: { slug?: unknown; source_id?: unknown; deleted_at?: unknown } } | null> };
  if (typeof reader.readPageSnapshot !== 'function') return false;
  for (const sourceId of sources) {
    // A caller with an access record reads under its page policy (a page it may not read is missing); one without is entitled.
    const read = () => reader.readPageSnapshot!(storedSlug, { sourceId, ...(ctx.access ? { excludePrivate: true } : {}) });
    // A lookup that throws is not an answer: it propagates, and the caller ends the call.
    const snapshot = await withRemoteCaller(ctx.remote, () => withMemberClaim(ctx.claim,
      () => (ctx.access ? withCallerAccess(ctx.access, read) : withoutCallerAccess(read))));
    // The page must be the one stored under that spelling in the source asked, not a row another source answered.
    if (snapshot?.page?.slug !== storedSlug || snapshot.page.source_id !== sourceId || (snapshot.page.deleted_at !== null && snapshot.page.deleted_at !== undefined)) return false;
  }
  return true;
}
