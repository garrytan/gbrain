import {
  resolveSupersededByRow,
  type SupersedeTarget,
  type SupersessionChain,
} from '../facts/supersede-resolve.ts';
import type { FenceExtractedFact } from '../facts/extract-from-fence.ts';
import { WITHDRAWN_MARKER } from '../facts-fence.ts';

export interface ExistingPageFact {
  id: number | string;
  fact: string;
  source: string | null;
  row_num: number | string | null;
  superseded_by: number | string | null;
  expired_at: Date | string | null;
  kind: string;
  visibility: string;
  trust_tier: string;
  notability: string;
  context: string | null;
  valid_from: Date | string | null;
  valid_until: Date | string | null;
  confidence: number | string;
  claim_metric: string | null;
  claim_value: number | string | null;
  claim_unit: string | null;
  claim_period: string | null;
  has_embedding: boolean;
  needs_rederive?: boolean;
}

function timeOf(value: Date | string | null | undefined): number | null {
  return value == null ? null : new Date(value).getTime();
}

/** A stored instant as its fence cell renders it, to the second (#10055: `remember` stores a sub-second valid_from). */
function wholeSecond(value: Date | string | null | undefined): number | null {
  const time = timeOf(value);
  return time == null ? null : Math.floor(time / 1000) * 1000;
}

function numbersDiffer(stored: number | string | null, desired: number | null | undefined): boolean {
  if (stored == null || desired == null) return (stored == null) !== (desired == null);
  const a = Number(stored);
  return Math.abs(a - desired) > 1e-6 * Math.max(1, Math.abs(desired));
}

/**
 * #10055: a superseded row's fence cell reads back as the generated `superseded by #N` marker, with the row's own
 * context after it, so while the row stays retired it keeps the context it was written with; any other note in the cell is the owner's and replaces it.
 */
export function reconciledContext(stored: ExistingPageFact, desired: FenceExtractedFact): string | null {
  const cell = /^superseded by #\d+(?: \| ([\s\S]+))?$/i.exec(desired.context ?? '');
  const marker = stored.expired_at != null && desired.expired_at != null && stored.superseded_by != null
    && cell !== null && (cell[1] === undefined || cell[1] === stored.context?.trim());
  return marker || onlyWithdrawnMarker(stored, desired) ? stored.context ?? null : desired.context ?? null;
}

/** The same for a forgotten row, whose cell holds a fixed note: taking it over drops the reason `forget` stored and restamps the row with the page's tier. */
function onlyWithdrawnMarker(stored: ExistingPageFact, desired: FenceExtractedFact): boolean {
  if (stored.expired_at == null || desired.expired_at == null || !desired.context?.startsWith(WITHDRAWN_MARKER)) return false;
  const rest = desired.context.slice(WITHDRAWN_MARKER.length), kept = ` | ${stored.context?.trim()}`;
  return rest === '' || rest === kept || kept.startsWith(`${rest} | forgotten: `);
}

/**
 * Whether a DB row matched to its fence row by (row_num, claim) needs an
 * in-place update. Expiry compares NULL-ness only: the mapper stamps a struck
 * row's `expired_at` (and a forgotten row's `valid_until`) with today, so a
 * value compare would churn the page every day. `valid_until` is compared
 * exactly for active rows, where it only ever comes from the fence cell.
 * Confidence and claim values are REAL / DOUBLE columns, compared with a
 * tolerance so float rounding never churns.
 */
export function factCellsDiffer(stored: ExistingPageFact, desired: FenceExtractedFact): boolean {
  const desiredActive = desired.expired_at == null;
  return stored.kind !== (desired.kind ?? 'fact')
    || stored.visibility !== (desired.visibility ?? 'private')
    || stored.notability !== (desired.notability ?? 'medium')
    || (stored.context ?? null) !== reconciledContext(stored, desired)
    || stored.source !== desired.source
    || numbersDiffer(stored.confidence, desired.confidence ?? 1.0)
    || (stored.claim_metric ?? null) !== (desired.claim_metric ?? null)
    || numbersDiffer(stored.claim_value, desired.claim_value)
    || (stored.claim_unit ?? null) !== (desired.claim_unit ?? null)
    || (stored.claim_period ?? null) !== (desired.claim_period ?? null)
    || (desired.valid_from != null && timeOf(stored.valid_from) !== desired.valid_from.getTime() && wholeSecond(stored.valid_from) !== desired.valid_from.getTime())
    || (stored.expired_at == null) !== desiredActive
    || (desiredActive && timeOf(stored.valid_until) !== timeOf(desired.valid_until));
}

/** forget's marker for a supersession by a fact on another page (no `#N`): the row's stored link is the only record of the target. */
const BARE_SUPERSEDED_MARKER = /^superseded\s*(\||$)/i;

/** A struck fence row that keeps its stored link under the bare marker. */
const keepsCrossPageLink = (f: FenceExtractedFact, stored: number | null) =>
  stored != null && f.expired_at != null && f.superseded_by_row === undefined && BARE_SUPERSEDED_MARKER.test(f.context?.trim() ?? '');

/**
 * `chain` plus each row superseded by a fact on another page, so a row that names it (`superseded by #N`) resolves as it
 * would to any superseded row. Such a row's next hop is off the page; -1 is no fence row number, so the walk ends there.
 */
export function withCrossPageLinks(chain: SupersessionChain, desired: readonly FenceExtractedFact[], storedOf: (row: number) => number | null): SupersessionChain {
  const linked = new Map(chain);
  for (const f of desired) if (!linked.has(f.row_num) && keepsCrossPageLink(f, storedOf(f.row_num))) linked.set(f.row_num, -1);
  return linked;
}

/**
 * Resolve one fence row's `superseded by #N` against the page's row -> id map. A struck row whose context opens with the
 * bare `superseded` marker keeps its `stored` link; removing the marker or the strike clears it.
 */
export function resolveSupersession(
  desired: FenceExtractedFact,
  byRow: ReadonlyMap<number, SupersedeTarget>,
  chain: SupersessionChain,
  slug: string,
  stored: number | null,
): { superseded_by: number | null; warning: string | null } {
  if (desired.superseded_by_row === undefined) return { superseded_by: keepsCrossPageLink(desired, stored) ? stored : null, warning: null };
  return resolveSupersededByRow(desired.row_num, desired.superseded_by_row, byRow.get(desired.superseded_by_row), slug, chain);
}

/** Combine an optional parent AbortSignal with an optional epoch-ms deadline into one abortable signal. */
export function linkedDeadlineSignal(parent?: AbortSignal, deadlineMs?: number): { signal: AbortSignal | undefined; cleanup: () => void } {
  if (deadlineMs === undefined) return { signal: parent, cleanup: () => {} };
  const controller = new AbortController();
  const onParentAbort = () => controller.abort(parent?.reason);
  if (parent?.aborted) {
    controller.abort(parent.reason);
    return { signal: controller.signal, cleanup: () => {} };
  }
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) {
    controller.abort();
    return { signal: controller.signal, cleanup: () => {} };
  }
  parent?.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), remaining);
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      parent?.removeEventListener('abort', onParentAbort);
    },
  };
}
