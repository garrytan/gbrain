/**
 * When `remember` answers "already knew this". The text alone does not decide it: a saved fact with the same text is the
 * same fact only when it already says everything the caller stated beside the text (the typed claim, the start date, the
 * end date). GBrain reads none of that from the text; what the caller left out is not a difference.
 *
 *   - `repeat`: the saved fact says all of it. Nothing is saved.
 *   - `covers`: the new fact says everything the saved one says and more (a date or a claim it lacked, a later end). It
 *     takes the saved one's place and carries over what the caller left out.
 *   - `differs`: another month, start date, value, or an earlier end. Both facts stay; only `replaces` ends one.
 *
 * A typed claim with no start date is as of the day it was saved, in the bucket its period names (typed-claim.ts). A page
 * cell keeps no save moment, so a figure of a calendar period is written with that day as its start (`figureDate`).
 */
import type { FactRow } from '../engine.ts';
import { claimMarks, normalizeClaimWhitespace } from '../facts-fence.ts';
import { parseDurationShorthandMs } from './ttl-parse.ts';
import { claimBucket, hasCadence, normalizeMetricLabel, storedClaim, type TypedClaim } from './typed-claim.ts';

/** What a fact says beside its text. Undefined: not stated. `valid_until` null: it never ends. */
export interface FactDetails { valid_from?: Date; valid_until?: Date | null; claim?: TypedClaim }
export interface StatedDetails extends FactDetails {
  /** How far the end may lie from a saved end and still be the same one: a `ttl` counts from now, so each repeat ends a little later. */
  endToleranceMs?: number;
  /** What a claim with no stated date is as of: the page's own fact date (#10288), or when it was told. Unset: now. */
  asOf?: Date | null;
}
export type Restatement = 'repeat' | 'covers' | 'differs';
export type SavedFact = Pick<FactRow, 'fact' | 'valid_from' | 'valid_until' | 'created_at' | 'claim_metric' | 'claim_value' | 'claim_unit' | 'claim_period'>;

const DAY_MS = 86_400_000;
/** A facts fence cell holds whole seconds (facts-fence.ts formatFenceDate). */
const second = (d: Date | string) => Math.floor(new Date(d).getTime() / 1000);

/** The start date a saved fact states. Before #10288 a fact saved without one got its save moment, to the millisecond, which is no statement. */
const savedStart = (saved: Pick<SavedFact, 'valid_from' | 'created_at'>): Date | null =>
  saved.valid_from && new Date(saved.valid_from).getTime() !== new Date(saved.created_at).getTime() ? new Date(saved.valid_from) : null;

/** The start a weekly, monthly, quarterly or annual figure with no stated date is written with: the day it is as of. Null for any other fact, or when that day is past its end. */
export const figureDate = (claim: { claim_metric?: string | null; claim_period?: string | null } | null | undefined, asOf: Date | string, end?: Date | string | null): Date | null =>
  claim?.claim_metric && hasCadence(claim.claim_period) && !(end && new Date(end).getTime() <= new Date(asOf).getTime()) ? new Date(asOf) : null;

/**
 * How far two ends may lie apart and still be one `ttl` counted from two moments, when only the saved fact is known. Less
 * than a day, so two calendar dates stay apart. Only for an answer that ends no fact.
 */
export const rollingEndMs = (saved: Pick<SavedFact, 'valid_until' | 'created_at'>): number =>
  saved.valid_until ? Math.max(0, Math.min((new Date(saved.valid_until).getTime() - new Date(saved.created_at).getTime()) / 10, DAY_MS - 1000)) : 0;

/** The details a remember call or its stored intent states (`valid_until` is the parsed `ttl`). */
export function statedDetails(p: Record<string, unknown>, asOf?: Date | null): StatedDetails {
  const claim = storedClaim(p);
  const duration = typeof p.ttl === 'string' ? parseDurationShorthandMs(p.ttl) : null;
  return { ...(p.valid_from ? { valid_from: new Date(p.valid_from as string) } : {}), ...(p.valid_until ? { valid_until: new Date(p.valid_until as string) } : {}),
    ...(claim ? { claim } : {}), ...(duration !== null ? { endToleranceMs: Math.min(duration / 10, DAY_MS) } : {}), asOf };
}

const metricKey = (label: string) => normalizeMetricLabel(normalizeMetricLabel(label));
const periodKey = (period: string) => period.trim().toLowerCase();
const sameMetric = (a: TypedClaim, b: TypedClaim) => metricKey(a.claim_metric) === metricKey(b.claim_metric);

function compareClaims(saved: TypedClaim | null, stated: TypedClaim | undefined): Restatement {
  if (!stated) return 'repeat';
  if (!saved) return 'covers';
  if (!sameMetric(saved, stated)) return 'differs';
  const fields = [[saved.claim_value, stated.claim_value], [saved.claim_unit, stated.claim_unit],
    [saved.claim_period && periodKey(saved.claim_period), stated.claim_period && periodKey(stated.claim_period)]];
  if (fields.some(([was, is]) => was !== null && is !== null && was !== is)) return 'differs';
  return fields.some(([was, is]) => was === null && is !== null) ? 'covers' : 'repeat';
}

function compareStarts(saved: SavedFact, stated: StatedDetails): Restatement {
  const claim = storedClaim(saved);
  const period = stated.claim?.claim_period ?? claim?.claim_period ?? null;
  const start = savedStart(saved);
  const savedAsOf = start ?? saved.created_at;
  if (!stated.valid_from) {
    return stated.claim && hasCadence(period) && claimBucket(period, stated.asOf ?? new Date()) !== claimBucket(period, savedAsOf) ? 'differs' : 'repeat';
  }
  if (start) return second(start) === second(stated.valid_from) ? 'repeat' : 'differs';
  // It was true when it was saved, so a later start is another stretch of time and does not date it.
  if (second(stated.valid_from) > second(saved.created_at)) return 'differs';
  return claim && claimBucket(period, stated.valid_from) !== claimBucket(period, savedAsOf) ? 'differs' : 'covers';
}

function compareEnds(saved: SavedFact, stated: StatedDetails): Restatement {
  if (stated.valid_until === undefined) return 'repeat';
  if (!saved.valid_until) return stated.valid_until === null ? 'repeat' : 'differs';
  if (stated.valid_until === null) return 'covers';
  const later = (second(stated.valid_until) - second(saved.valid_until)) * 1000;
  return Math.abs(later) <= (stated.endToleranceMs ?? 0) ? 'repeat' : later > 0 ? 'covers' : 'differs';
}

/** Whether the two texts are the same words and characters, not only the same fingerprint. */
export const sameWording = (a: string, b: string) => normalizeClaimWhitespace(a) === normalizeClaimWhitespace(b);

/** How a new fact with the same fingerprint as `saved` relates to it. */
export function restatementOf(saved: SavedFact, fact: string, stated: StatedDetails): Restatement {
  if (claimMarks(saved.fact) !== claimMarks(fact)) return 'differs'; // "-12%" and "12%" share a fingerprint (#13216)
  const parts = [compareClaims(storedClaim(saved), stated.claim), compareStarts(saved, stated), compareEnds(saved, stated)];
  if (parts.includes('differs')) return 'differs';
  if (!parts.includes('covers')) return 'repeat';
  // Another spelling says something else, so without `replaces` it ends nothing.
  return sameWording(saved.fact, fact) ? 'covers' : 'differs';
}

/** The copy a new fact repeats (one with its exact wording first), else the first one it covers; null: every copy differs. */
export function matchCopies<T extends SavedFact>(copies: readonly T[], fact: string, stated: StatedDetails): { copy: T; restatement: 'repeat' | 'covers' } | null {
  const related = copies.map(copy => ({ copy, restatement: restatementOf(copy, fact, stated) }));
  const repeats = related.filter(r => r.restatement === 'repeat');
  const found = repeats.find(r => sameWording(r.copy.fact, fact)) ?? repeats[0] ?? related.find(r => r.restatement === 'covers');
  return found ? { copy: found.copy, restatement: found.restatement as 'repeat' | 'covers' } : null;
}

/**
 * Whether `kept` says everything `other`, a saved fact with the same fingerprint, says, so `other` can go without anything
 * being lost. The steps that fold copies ask it (fact reconcile, relink, duplicate repair).
 */
export const saysAllOf = (kept: SavedFact, other: SavedFact): boolean => restatementOf(kept, other.fact, savedDetails(other)) === 'repeat';

/** Everything a saved fact says beside its text, as a statement: an open end is one too. */
export function savedDetails(saved: SavedFact): StatedDetails {
  const claim = storedClaim(saved);
  const start = savedStart(saved);
  return { ...(start ? { valid_from: start } : {}), valid_until: saved.valid_until ? new Date(saved.valid_until) : null,
    ...(claim ? { claim } : {}), asOf: new Date(saved.created_at) };
}

/** What the fact taking `saved`'s place says: what the caller stated, and for the rest what `saved` says. */
export function carriedDetails(saved: SavedFact, stated: StatedDetails): StatedDetails {
  const old = storedClaim(saved);
  const claim = stated.claim && old && sameMetric(stated.claim, old)
    ? { claim_metric: stated.claim.claim_metric, claim_value: stated.claim.claim_value ?? old.claim_value, claim_unit: stated.claim.claim_unit ?? old.claim_unit, claim_period: stated.claim.claim_period ?? old.claim_period }
    : stated.claim ?? old ?? undefined;
  let from = stated.valid_from ?? savedStart(saved) ?? undefined;
  const asOf = !from && old && claim && sameMetric(claim, old) ? new Date(saved.created_at) : stated.asOf;
  let until = stated.valid_until !== undefined ? stated.valid_until : saved.valid_until ? new Date(saved.valid_until) : null;
  // A stated date on the far side of the saved fact's other date leaves that one behind, or the fact would never be true.
  if (from && until && until.getTime() <= from.getTime()) {
    if (stated.valid_from) until = null;
    else from = undefined;
  }
  return { ...(from ? { valid_from: from } : {}), valid_until: until, ...(claim ? { claim } : {}),
    ...(stated.endToleranceMs !== undefined ? { endToleranceMs: stated.endToleranceMs } : {}), asOf };
}
