/**
 * The identity a remote caller's side write acts for, carried beside its engine member call.
 *
 * A remote-serving gbrain process talks to the brain owner over one connection that many OAuth clients share. A side
 * write that is attributed to a client (the retrieval event a remote search records, keyed by `client_id`) therefore
 * needs to say which client it is for. The process names it here, per call: `withMemberClaim` sets it, the served
 * client puts it on the call frame (served/client.ts), the brain server parses it strictly (`parseMemberClaim`) and sets
 * it again around the call (owner-ipc/server.ts, served/session-calls.ts), and the member policy
 * (served/remote-member-policy.ts) refuses a write that names any other client.
 *
 * Neutral location, like remote-caller.ts: it imports nothing from the engine layers. A claim is an assertion by the
 * connected process, not a credential: it narrows what a write may name, it does not prove who the end user is.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { isTrustTier, type TrustTier } from './trust/tier.ts';

export interface MemberClaim {
  /** The OAuth client (or `local`) the write is attributed to. */
  clientId: string;
  /** The source the caller acts in. */
  sourceId: string;
  /** The caller's source allowlist, or null when it names none. */
  allowedSources: readonly string[] | null;
  /**
   * The caller credential's trust floor (`AuthInfo.minTrust`, `gbrain auth set-min-trust`), absent when it has none. The
   * brain server reads a remote caller's facts at or above it, whatever floor a call's arguments name
   * (served/remote-fact-guard.ts, served/remote-trust-floor.ts).
   */
  minTrust?: TrustTier;
}

const MAX_ID = 256;
/**
 * The most sources a claim may name. A federated or bound caller's allowlist can be wide, so the bound is far above
 * any real brain; a frame whose claim is over it (or not the claim shape) is refused by name where it is parsed
 * (owner-ipc/routes.ts frameMemberClaim), never read as no claim.
 */
export const MAX_CLAIM_SOURCES = 4096;
const store = new AsyncLocalStorage<MemberClaim | null>();

/** Runs `fn` with `claim` as the ambient claim; null clears any outer claim, so a call never inherits another's. */
export function withMemberClaim<T>(claim: MemberClaim | null, fn: () => T): T {
  return store.run(claim, fn);
}

/** The ambient claim, or null outside one. */
export function currentMemberClaim(): MemberClaim | null {
  return store.getStore() ?? null;
}

const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;

/**
 * The claim a frame carries, or null when it is absent or not exactly the claim shape (never partially trusted). A
 * caller that parses a frame refuses a present claim this returns null for, so an unreadable claim never reads as none.
 */
export function parseMemberClaim(raw: unknown): MemberClaim | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (Object.keys(o).some(k => k !== 'clientId' && k !== 'sourceId' && k !== 'allowedSources' && k !== 'minTrust')) return null;
  if (!text(o.clientId) || !text(o.sourceId)) return null;
  if (o.minTrust !== undefined && !isTrustTier(o.minTrust)) return null;
  const floor = o.minTrust !== undefined ? { minTrust: o.minTrust as TrustTier } : {};
  const sources = o.allowedSources;
  if (sources !== null && sources !== undefined) {
    if (!Array.isArray(sources) || sources.length > MAX_CLAIM_SOURCES || !sources.every(text)) return null;
    return { clientId: o.clientId, sourceId: o.sourceId, allowedSources: Object.freeze([...sources]), ...floor };
  }
  return { clientId: o.clientId, sourceId: o.sourceId, allowedSources: null, ...floor };
}

/** The operation-context fields a claim reads (ops/contract.ts OperationContext). */
interface ClaimContext {
  auth?: { clientId?: string; allowedSources?: readonly string[]; minTrust?: TrustTier } | undefined;
  sourceId?: string;
  localFederatedSourceIds?: readonly string[];
  explicitReadBinding?: { sourceIds: readonly string[] };
}

/**
 * The claim of an operation caller: its client id (`local` without an OAuth client), its source, and the sources it may
 * read in process (ops/context.ts): a non-empty token grant; else, when no grant governs (no `allowedSources` at all),
 * its source plus the transport-approved sources an unqualified or named read may span (a bound connection's set, else
 * the federated set). A caller with only its own source names no allowlist. A credential trust floor rides along.
 */
export function memberClaimOf(ctx: ClaimContext): MemberClaim {
  const allowed = ctx.auth?.allowedSources;
  const sourceId = ctx.sourceId ?? 'default';
  const floor = isTrustTier(ctx.auth?.minTrust) ? { minTrust: ctx.auth.minTrust } : {};
  if (allowed && allowed.length > 0) return { clientId: ctx.auth?.clientId ?? 'local', sourceId, allowedSources: allowed, ...floor };
  const extra = allowed === undefined ? (ctx.explicitReadBinding?.sourceIds ?? ctx.localFederatedSourceIds ?? []) : [];
  const readable = [...new Set([sourceId, ...extra])];
  return { clientId: ctx.auth?.clientId ?? 'local', sourceId, allowedSources: readable.length > 1 ? readable : null, ...floor };
}
