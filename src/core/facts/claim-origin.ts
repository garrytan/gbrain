/**
 * The note that keeps who made a claim in the `## Facts` table (TRUST-295706).
 *
 * The database knows a claim an agent saved from someone else's text is untrusted; the page's file did not, so a brain
 * rebuilt from its files took it for the user's own note. The writers of a row end its `context` cell with one of three
 * fixed notes, after ` | ` when the cell holds other text. A reader takes the note only as the last part, in these exact
 * words, and it can only lower what the row's page earns. A row without one reads as it always did.
 *
 * Only types are imported: the fence parser uses this module and stays free of engine code (facts-fence.ts).
 */
import type { TrustTier } from '../trust/tier.ts';

/** `outside`: text from a transcript, email, web page or tool. `agent`: the agent's own conclusion. `user_said`: what the user told an agent. */
export type ClaimOrigin = 'outside' | 'agent' | 'user_said';

export const CLAIM_ORIGIN_NOTES: Readonly<Record<ClaimOrigin, string>> = Object.freeze({
  outside: 'origin: outside text',
  agent: 'origin: agent',
  user_said: 'origin: user, told to an agent',
});
const ORIGINS = Object.keys(CLAIM_ORIGIN_NOTES) as ClaimOrigin[];
const SEPARATOR = ' | ';

/**
 * The origin to write for a claim stored at `tier` with this declared `content_origin`; undefined for the owner's own.
 * An `unknown` tier reads as outside text, so no claim comes back more trusted than it was stored.
 */
export function claimOriginOf(tier: TrustTier, contentOrigin?: unknown): ClaimOrigin | undefined {
  if (tier === 'user_confirmed' || tier === 'operator_curated') return undefined;
  if (tier === 'external_untrusted' || tier === 'unknown') return 'outside';
  return tier === 'agent_written' && contentOrigin === 'user_said' ? 'user_said' : 'agent';
}

/** The origin of a stored facts row, from its `trust_tier` and `write_origin`; undefined for a row stored before tiers existed. */
export function storedClaimOrigin(row: { trust_tier?: unknown; write_origin?: unknown }): ClaimOrigin | undefined {
  if (typeof row.trust_tier !== 'string' || row.trust_tier === 'unknown') return undefined;
  const origin = typeof row.write_origin === 'string' ? JSON.parse(row.write_origin) as unknown : row.write_origin;
  return claimOriginOf(row.trust_tier as TrustTier, (origin as { content_origin?: unknown } | null | undefined)?.content_origin);
}

/** The most a row with this note is trusted when it is read as new. */
export const claimOriginTier = (origin: ClaimOrigin): TrustTier => origin === 'outside' ? 'external_untrusted' : 'agent_written';

/** A `context` cell's own text and the note it ends with. */
export function splitClaimOrigin(cell: string | undefined): { context: string | undefined; origin?: ClaimOrigin } {
  if (!cell) return { context: cell };
  const at = cell.lastIndexOf(SEPARATOR);
  const last = at === -1 ? cell : cell.slice(at + SEPARATOR.length);
  const origin = ORIGINS.find(o => CLAIM_ORIGIN_NOTES[o] === last);
  return origin ? { context: at === -1 ? undefined : cell.slice(0, at), origin } : { context: cell };
}

/** The `context` cell that holds `context` and, last, the note of `origin`. */
export function joinClaimOrigin(context: string | null | undefined, origin: ClaimOrigin | undefined): string {
  return origin ? [context, CLAIM_ORIGIN_NOTES[origin]].filter(Boolean).join(SEPARATOR) : context ?? '';
}
