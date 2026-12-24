/**
 * The user's own preferences, which keep places on the startup list whatever their age (meta-hook.ts,
 * selectHotMemoryFacts). A preference counts when its save marks it as the user's own: the owner confirmed it, or an
 * agent saved it through `remember` as `content_origin: user_said`. A content change by any other writer replaces
 * `write_origin` (trust/schema.ts), so the mark never outlives the words it was given for. `attributed_to: user` does
 * not count: `extract_facts` takes page bodies too, and an edit of a page's facts table can set it.
 *
 * On a brain that has or had a member besides its owner (a group chat too), or was ever set to serve several people, a
 * mark does not say whose preference it is, so none counts there.
 */
import { ACTIVATION_REASON_FAMILIES } from '../eligibility/sql.ts';
import { OWNER_MEMBER_KEY, SERVES_SINCE_KEY } from '../search/private-visibility.ts';
import { detectInstructionLike } from '../write-gate.ts';
import type { FactRow } from '../engine.ts';

/** Which preferences a read returns; the startup list places them in this order. */
export type OwnPreferenceRead = 'confirmed' | 'said' | 'unmarked_before_marks';
/**
 * Until this moment a default agent setup didn't show `content_origin`, so a missing mark says nothing about a preference
 * saved through `remember` before it: it may take a kept place no marked one needs, shown as what an agent saved and never
 * as the user's words. Compared with `created_at`, which the database
 * sets on every insert and no caller can choose; `valid_from` is the caller's and plays no part.
 */
export const MARKS_SHOWN_FROM = '2026-12-26T00:00:00Z';
/** Places the startup list keeps for the user's own preferences. */
export const OWN_PREFERENCE_PLACES = 2;

const REMEMBERED = `facts.write_origin->>'channel' IN ('mcp:remember','cli:remember')`;
const ONLY_THE_OWNER = `NOT EXISTS (SELECT 1 FROM config own_c WHERE own_c.key = '${SERVES_SINCE_KEY}')
  AND NOT EXISTS (SELECT 1 FROM access_members own_m
    WHERE own_m.id IS DISTINCT FROM (SELECT btrim(own_c.value) FROM config own_c WHERE own_c.key = '${OWNER_MEMBER_KEY}'))`;
const IS_OWN: Record<OwnPreferenceRead, string> = {
  confirmed: `facts.trust_tier = 'user_confirmed'`,
  said: `(${REMEMBERED} AND facts.write_origin->>'content_origin' = 'user_said')`,
  unmarked_before_marks: `(${REMEMBERED} AND NOT facts.write_origin ? 'content_origin' AND facts.attributed_to IS NULL
    AND facts.created_at < '${MARKS_SHOWN_FROM}'::timestamptz)`,
};

/** SQL condition on `facts`: an own preference of this kind. */
export function ownPreferenceSql(read: OwnPreferenceRead): string {
  return `(facts.kind = 'preference' AND facts.trust_tier <> 'external_untrusted' AND ${IS_OWN[read]} AND ${ONLY_THE_OWNER})`;
}

const INSTRUCTION_FAMILIES: readonly string[] = ACTIVATION_REASON_FAMILIES;

/** Whether the text is worded like an order, for a fact saved before the write gate checked it; the owner's confirmation settles it. */
export function wordedLikeAnOrder(fact: Pick<FactRow, 'fact' | 'trust_tier'>): boolean {
  return fact.trust_tier !== 'user_confirmed' && detectInstructionLike([['fact', fact.fact]]).some(h => INSTRUCTION_FAMILIES.includes(h.family));
}
