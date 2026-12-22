/**
 * Zero-migration multi-page and multi-window support provenance for conversation
 * facts (FACTFARM-291527 / FACTFIX-291558: FF-3 / CINV-1).
 *
 * Pure domain helpers (zero SQL / zero direct database writes). All database
 * persistence for `facts.write_origin.support_evidence` and ownership transfer
 * runs through the canonical derived-facts persistence writer in
 * `src/core/persistence/derived-facts.ts`.
 */
import type { FactVisibility } from '../engine.ts';
import { parseSourceWindow, sourceWindowKey, type SourceWindow } from '../page-body/derivations.ts';
import { TRUST_TIER_RANK, isTrustTier, type TrustTier } from '../trust/tier.ts';

export const SUPPORT_EVIDENCE_KEY = 'support_evidence';

export interface FactSupportEntry {
  slug: string;
  window?: SourceWindow;
  visibility?: FactVisibility;
}

export interface SupportAttachment {
  factId: number;
  slug: string;
  window?: SourceWindow | null;
  visibility: FactVisibility;
}

/**
 * Why a page stops holding its facts. `page: 'restorable'` is a soft delete: its
 * entries stay recorded and count again on a restore. `page: 'purged'` removes
 * it, with the pages in `leaving`. Without `page`, the page was re-extracted.
 */
export type SupportRetirement =
  | { mode: 'full'; page?: 'restorable' }
  | { mode: 'full'; page: 'purged'; leaving?: ReadonlySet<string> }
  | { mode: 'segments'; replace: readonly string[]; live: readonly string[] | null };

/**
 * Window keys that `moveSourceWindows` overwrites and deletes before moving
 * source windows into them: destinations that are not themselves a move source.
 */
export function displacedMoveDestinations(
  moves: ReadonlyArray<{ from: string; to: SourceWindow }>,
): string[] {
  if (!moves.length) return [];
  const sources = new Set(moves.map(m => m.from));
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of moves) {
    const dest = sourceWindowKey(m.to);
    if (sources.has(dest) || seen.has(dest)) continue;
    seen.add(dest);
    out.push(dest);
  }
  return out;
}

function asJsonObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* ignore malformed string */ }
    return {};
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) return { ...(value as Record<string, unknown>) };
  return {};
}

export function supportEntryKey(entry: Pick<FactSupportEntry, 'slug' | 'window'>): string {
  return `${entry.slug}\u0000${entry.window ? sourceWindowKey(entry.window) : ''}`;
}

export function readSupportEvidence(writeOrigin: unknown): FactSupportEntry[] {
  const obj = asJsonObject(writeOrigin);
  const raw = obj[SUPPORT_EVIDENCE_KEY];
  if (!Array.isArray(raw)) return [];
  const out: FactSupportEntry[] = [];
  const seen = new Map<string, FactSupportEntry>();
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.slug !== 'string' || !rec.slug) continue;
    let win: SourceWindow | undefined;
    if (rec.window !== undefined && rec.window !== null) {
      try {
        win = parseSourceWindow(rec.window) ?? undefined;
      } catch {
        continue;
      }
    }
    const visibility: FactVisibility | undefined = rec.visibility === 'world' || rec.visibility === 'private' ? rec.visibility : undefined;
    const entry: FactSupportEntry = { slug: rec.slug, ...(win ? { window: win } : {}), ...(visibility ? { visibility } : {}) };
    const k = supportEntryKey(entry);
    const prev = seen.get(k);
    if (prev) {
      if (visibility === 'private') prev.visibility = 'private';
      continue;
    }
    seen.set(k, entry);
    out.push(entry);
  }
  return out;
}

function primaryKey(slug: string | null, rawWindow: unknown): string | null {
  if (!slug) return null;
  let win: SourceWindow | undefined;
  if (rawWindow !== null && rawWindow !== undefined) {
    try {
      win = parseSourceWindow(rawWindow) ?? undefined;
    } catch {
      win = undefined;
    }
  }
  return supportEntryKey({ slug, window: win });
}

export function mergeSupportEntries(
  existing: readonly FactSupportEntry[],
  added: readonly FactSupportEntry[],
  primary: { slug: string | null; window?: unknown },
): FactSupportEntry[] {
  const primaryK = primaryKey(primary.slug, primary.window);
  const byKey = new Map<string, FactSupportEntry>();
  const addOne = (entry: FactSupportEntry) => {
    const k = supportEntryKey(entry);
    if (primaryK !== null && k === primaryK) return;
    const prev = byKey.get(k);
    if (!prev) {
      byKey.set(k, entry);
      return;
    }
    const vis = prev.visibility === 'private' || entry.visibility === 'private'
      ? 'private'
      : prev.visibility ?? entry.visibility;
    byKey.set(k, { slug: entry.slug, ...(entry.window ? { window: entry.window } : {}), ...(vis ? { visibility: vis } : {}) });
  };
  for (const e of existing) addOne(e);
  for (const e of added) addOne(e);
  return [...byKey.values()];
}

export function writeOriginWithSupport(writeOrigin: unknown, entries: readonly FactSupportEntry[]): string | null {
  const obj = asJsonObject(writeOrigin);
  if (entries.length > 0) {
    obj[SUPPORT_EVIDENCE_KEY] = entries;
  } else {
    delete obj[SUPPORT_EVIDENCE_KEY];
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : null;
}

export function supportListEqual(a: readonly FactSupportEntry[], b: readonly FactSupportEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (supportEntryKey(a[i]!) !== supportEntryKey(b[i]!) || a[i]!.visibility !== b[i]!.visibility) return false;
  }
  return true;
}

export function isWindowRetired(rawWindow: unknown, retirement: Extract<SupportRetirement, { mode: 'segments' }>): boolean {
  let win: SourceWindow | null = null;
  if (rawWindow !== null && rawWindow !== undefined) {
    try { win = parseSourceWindow(rawWindow); } catch { win = null; }
  }
  if (!win) return retirement.live !== null;
  const key = sourceWindowKey(win);
  if (retirement.replace.includes(key)) return true;
  if (retirement.live !== null && !retirement.live.includes(key)) return true;
  return false;
}

export function isEntryRetiredBy(entry: FactSupportEntry, slug: string, retirement: SupportRetirement): boolean {
  if (entry.slug !== slug) return false;
  if (retirement.mode === 'full') return true;
  return isWindowRetired(entry.window ?? null, retirement);
}

export function lowerTrustTier(a: string | null | undefined, b: string | null | undefined): TrustTier | null {
  const ta = isTrustTier(a) ? a : null;
  const tb = isTrustTier(b) ? b : null;
  if (ta && tb) return TRUST_TIER_RANK[ta] <= TRUST_TIER_RANK[tb] ? ta : tb;
  return ta ?? tb;
}

export function remapMovedSupportEntries(
  current: readonly FactSupportEntry[],
  slug: string,
  moveMap: ReadonlyMap<string, SourceWindow>,
  primary: { slug: string | null; window?: unknown },
): FactSupportEntry[] | null {
  if (!current.length) return null;
  let changed = false;
  const updated = current.map(entry => {
    if (entry.slug !== slug || !entry.window) return entry;
    const to = moveMap.get(sourceWindowKey(entry.window));
    if (!to) return entry;
    changed = true;
    return { ...entry, window: to };
  });
  if (!changed) return null;
  return mergeSupportEntries([], updated, primary);
}

export function pruneRetiredSupportEntries(
  current: readonly FactSupportEntry[],
  slug: string,
  retirement: SupportRetirement,
  retained: ReadonlySet<string> | undefined,
): FactSupportEntry[] | null {
  if (!current.length) return null;
  const kept = current.filter(entry => {
    if (!isEntryRetiredBy(entry, slug, retirement)) return true;
    return retained?.has(supportEntryKey(entry)) === true;
  });
  if (kept.length === current.length) return null;
  return kept;
}

/**
 * Order surviving support candidates for ownership re-anchoring: same-page
 * surviving windows first, then live cross-page supports in recorded order,
 * then the soft-deleted pages a purge may fall back to.
 */
export function orderedSurvivingSupports(
  writeOrigin: unknown,
  slug: string,
  retirement: SupportRetirement,
  liveCrossPageSlugs: ReadonlySet<string>,
  deletedCrossPageSlugs: ReadonlySet<string>,
): FactSupportEntry[] {
  const supports = readSupportEvidence(writeOrigin).filter(entry => !isEntryRetiredBy(entry, slug, retirement));
  const samePage = supports.filter(e => e.slug === slug && e.window !== undefined);
  const live = supports.filter(e => e.slug !== slug && liveCrossPageSlugs.has(e.slug));
  const deleted = supports.filter(e => e.slug !== slug && deletedCrossPageSlugs.has(e.slug));
  return [...samePage, ...live, ...deleted];
}

/** The support a re-anchored fact keeps: every entry on a page that still exists, less the chosen anchor and what `slug` retired. */
export function remainingSupports(
  row: { write_origin: unknown; source_window: unknown; visibility: FactVisibility },
  slug: string,
  retirement: SupportRetirement,
  existingCrossPageSlugs: ReadonlySet<string>,
  chosen: FactSupportEntry,
): FactSupportEntry[] {
  const restorable = retirement.mode === 'full' && retirement.page === 'restorable';
  const kept = readSupportEvidence(row.write_origin).filter(entry => entry.slug === slug
    ? restorable || !isEntryRetiredBy(entry, slug, retirement)
    : existingCrossPageSlugs.has(entry.slug));
  const displaced: FactSupportEntry[] = [];
  if (restorable) {
    let window: SourceWindow | null = null;
    try { window = parseSourceWindow(row.source_window); } catch { window = null; }
    displaced.push({ slug, ...(window ? { window } : {}), visibility: row.visibility });
  }
  return mergeSupportEntries(kept, displaced, chosen);
}

/** A retired fact no page took over, with the support soft-deleted pages still give it. */
export interface DormantSupport {
  fact: string;
  entity_slug: string | null;
  visibility: FactVisibility;
  attributed_to: string | null;
  supports: FactSupportEntry[];
}

/** Attachments that carry dormant support onto the rows a re-extraction wrote for the same claims. */
export function dormantAttachments(
  dormant: readonly DormantSupport[],
  rows: ReadonlyArray<{ id: number; fact: string; entity_slug?: string | null; visibility?: FactVisibility; attributed_to?: string | null }>,
): SupportAttachment[] {
  return rows.flatMap(row => dormant
    .filter(d => d.fact === row.fact && d.entity_slug === (row.entity_slug ?? null)
      && d.visibility === (row.visibility ?? 'private') && d.attributed_to === (row.attributed_to ?? null))
    .flatMap(d => d.supports.map(s => ({ factId: row.id, slug: s.slug, window: s.window ?? null, visibility: s.visibility ?? d.visibility }))));
}
