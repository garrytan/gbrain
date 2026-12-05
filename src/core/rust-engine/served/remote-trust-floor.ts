/**
 * The caller credential's trust floor on a remote caller's fact reads over the served wire (multi-user trunk follow-up
 * D; coordinator ruling EMBER-mu2-startD:1150-PST).
 *
 * A credential minted or set with `min_trust` (`gbrain auth set-min-trust`) reads no fact below that tier. In process
 * the bearer check carries it (`AuthInfo.minTrust`) into each read's eligibility (eligibility/policy.ts
 * resolveReadEligibility). Over the served wire a client builds the fact reads' scope itself, so the brain server never
 * takes the floor from the arguments: it reads the floor from the call's member claim (member-claim.ts `minTrust`), which
 * the server builds from the stored grant for a member key (served/auth.ts memberPrincipal) and parses strictly from the
 * frame for the owner's floor, and it runs each fact read with the strictest of the floor the arguments name and the
 * credential's. A call with no claim floor runs unchanged.
 *
 * TRUST_FLOORS lists the fact reads a remote caller reaches whose trust floor is an argument: the fact pool reads (a
 * `FactPoolScope`, engine-sql/facts-trust.ts, as the first argument or the `scope` of a query object) and the newest
 * entity facts read (its query's `minTrust`). The fact-id guard (served/remote-fact-guard.ts) reads `credentialFloor`
 * itself. remote-member-policy.ts applies the table before every other guard, on both served call paths (an ordinary call
 * frame and a call in a transaction the caller holds). A local caller's call runs unchanged.
 */
import { currentMemberClaim } from '../../member-claim.ts';
import { opError } from '../../ops/contract.ts';
import { strictestFloor } from '../../eligibility/policy.ts';
import { isTrustTier, type TrustTier } from '../../trust/tier.ts';

type Member = (...args: unknown[]) => Promise<unknown>;
/** The call's arguments with the trust floor `floor` raised in place of the one they name. */
type Floor = (args: unknown[], floor: TrustTier, member: string) => unknown[];

/** The current call's credential trust floor: the member claim's, else none. */
export function credentialFloor(): TrustTier | undefined {
  const floor = currentMemberClaim()?.minTrust;
  return isTrustTier(floor) ? floor : undefined;
}

/** A floored call whose floor argument has no shape the floor can be raised in: refused, never run unfloored. */
function unfloorable(member: string, why: string): Error {
  return opError('permission_denied', `${member} was refused: ${why}, so the credential's trust floor cannot apply and nothing was read.`,
    'A remote caller reads only facts at or above its credential\'s trust floor; this is a client bug if it repeats.',
    { reason: 'read_out_of_scope', retryable: false, detail: `member=${member} via=served floor=credential read=nothing` });
}

/**
 * `value` (an object with a `minTrust` field) with that field raised to at least `floor`. An absent floor (the field
 * missing or undefined) becomes `floor`. A value that is not an object, or a floor that names no trust tier (null and
 * the empty string included: no caller sends one, and the wire keeps undefined apart from null), is refused (fail
 * closed): the member's own reading of a malformed scope is never trusted to keep the floor.
 */
function raised(value: unknown, floor: TrustTier, member: string): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw unfloorable(member, 'its trust scope is not an object');
  const sent = (value as { minTrust?: unknown }).minTrust;
  if (sent !== undefined && !isTrustTier(sent)) throw unfloorable(member, 'its trust floor names no trust tier');
  return { ...value, minTrust: strictestFloor(isTrustTier(sent) ? sent : undefined, floor) };
}

/** The floor is in the first argument (a pool scope, or the newest entity facts query). */
const first: Floor = ([head, ...rest], floor, member) => [raised(head, floor, member), ...rest];
/** The floor is in the `scope` of the query object the first argument is. */
const inScope: Floor = ([q, ...rest], floor, member) => {
  if (!q || typeof q !== 'object' || Array.isArray(q)) throw unfloorable(member, 'its query is not an object');
  const query = q as { scope?: unknown };
  return [{ ...query, scope: raised(query.scope, floor, member) }, ...rest];
};

/** The closed table: fact reads a remote caller reaches whose trust floor is an argument the client chose. */
const TRUST_FLOORS: Readonly<Record<string, Floor>> = {
  listFactsForRelevance: inScope,
  listNearestFacts: inScope,
  countUncomparableFacts: inScope,
  listPooledFactRows: first,
  listPoolEntityPairs: first,
  listPoolUnbackedKeys: first,
  listSlotRows: first,
  listCallOffCueFacts: first,
  readEntityNewestFacts: first,
};

/** The members TRUST_FLOORS covers, for the tests that pin the table. */
export const TRUST_FLOOR_MEMBERS: readonly string[] = Object.freeze(Object.keys(TRUST_FLOORS));

/**
 * `target` with the credential's floor raised into its arguments for a remote caller, or `target` itself for a member
 * off the table. The floor is read per call, from the claim the served session set for it.
 */
export function remoteTrustFloor(member: string, target: Member, isRemote: () => boolean): Member {
  const floorArgs = Object.hasOwn(TRUST_FLOORS, member) ? TRUST_FLOORS[member]! : undefined;
  if (!floorArgs) return target;
  return (...args) => {
    const floor = isRemote() ? credentialFloor() : undefined;
    return floor ? target(...floorArgs(args, floor, member)) : target(...args);
  };
}
