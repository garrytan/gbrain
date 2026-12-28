/** Which credentials bound to nobody may read. requester-scope.ts refuses the others; engine-sql/libraries.ts repeats the rule in its access digests. */
import type { ServesPolicy } from '../search/private-visibility.ts';

/** How long a credential bound to nobody keeps reading after the brain starts serving several people (requesterScopeGate). */
export const REQUESTER_SCOPE_GRACE_DAYS = 14;

/** Which credentials bound to nobody may read now, by requesterScopeGate's rules: any of them, or those made before `madeBefore` (epoch seconds; null is none). */
export function unboundReadRule(serves: ServesPolicy, nowMs = Date.now()): { any: boolean; madeBefore: number | null } {
  const inGrace = serves.since !== null && Math.floor(nowMs / 1000) < serves.since + REQUESTER_SCOPE_GRACE_DAYS * 24 * 3600;
  return { any: !serves.several || !serves.enforce, madeBefore: inGrace ? serves.since : null };
}
