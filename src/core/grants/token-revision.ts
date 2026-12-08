/**
 * A legacy grant's public revision is the revision its conversion would produce, even when that write is skipped or
 * refused. It is NOT a storage fence: conversion and a real first rescope can both move stored revision 0 to 1.
 * Keep the exact observed revision on the verifier's principal identity, without changing serialized AuthInfo. Existing
 * auth spreads preserve that identity. Never reconstruct it before handing verified auth to a session or freshness check.
 */
import type { PrincipalGrant } from './model.ts';

const observed = new WeakMap<object, number>();

/** Record the row revision before giving a convertible fallback its conversion-equivalent public revision. */
export function tokenGrantWithObservedRevision(grant: PrincipalGrant, logicalRevision = grant.revision): PrincipalGrant {
  observed.set(grant.principal, grant.revision);
  return logicalRevision === grant.revision ? grant : { ...grant, revision: logicalRevision };
}

/** Exact storage fence for verified token auth; older callers and OAuth grants retain their existing revision. */
export function observedGrantRevision(principal: object | null | undefined, revision: number | undefined): number | undefined {
  return (principal && observed.get(principal)) ?? revision;
}

/** Revision for internal freshness checks and caches, never the public conversion-equivalent revision. */
export function authGrantRevision(auth: { principal?: object | null; grantRevision?: number } | null | undefined): number | undefined {
  return observedGrantRevision(auth?.principal, auth?.grantRevision);
}

/**
 * Whether a recheck's grant `now` holds the storage fence that `was` was served under (MUST-2). Equal stored revisions
 * hold it. So does the one move a skipped conversion makes: `was` carried the in-memory conversion (stored revision r,
 * public revision r + 1) and `now` is the converted row (stored revision r + 1). Any other move breaks the fence. A real
 * rescope that lands in that same step still differs in the grant itself, which every caller also compares.
 */
export function sameGrantFence(was: { principal?: object | null; grantRevision?: number } | null | undefined, now: { principal?: object | null; grantRevision?: number } | null | undefined): boolean {
  const before = authGrantRevision(was), after = authGrantRevision(now);
  return before === after || (before !== undefined && was?.grantRevision === before + 1 && after === was.grantRevision);
}
