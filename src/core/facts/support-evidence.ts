/**
 * Zero-migration multi-page and multi-window support provenance for conversation
 * facts (FACTFARM-291527 / FACTFIX-291558: FF-3 / CINV-1).
 *
 * Stored under `facts.write_origin.support_evidence` (an existing JSONB projection
 * column exempt from write-attribution content diffs and the managed writer guard).
 * When a second page or a second segmented window corroborates an active claim and
 * is suppressed as a duplicate (#7043), its support anchor is recorded here.
 *
 * When the fact's primary page or window is later cleared or edited without the
 * claim, `reanchorSurvivingSupports` transfers ownership in-place to a live
 * surviving support (preserving fact id, tightening visibility/trust if needed,
 * never widening). Removing the final support leaves no live entries, so
 * `clearConversationFacts` expires the fact cleanly.
 */
import type { BrainEngine, FactVisibility } from '../engine.ts';
import { parseSourceWindow, sourceWindowKey, type SourceWindow } from '../page-body/derivations.ts';
import { AUDIT_ROW_SOURCES, CONVERSATION_FACTS_SOURCE_PREFIX } from './audit-sources.ts';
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

export type SupportRetirement =
  | { mode: 'full' }
  | { mode: 'segments'; replace: readonly string[]; live: readonly string[] | null; moves?: ReadonlyArray<{ from: string; to: SourceWindow }> };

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
  const seen = new Set<string>();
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
    if (seen.has(k)) continue;
    seen.add(k);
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
    // Keep narrower visibility if both recorded (world -> private tightening).
    const vis = prev.visibility === 'private' || entry.visibility === 'private'
      ? 'private'
      : prev.visibility ?? entry.visibility;
    byKey.set(k, { slug: entry.slug, ...(entry.window ? { window: entry.window } : {}), ...(vis ? { visibility: vis } : {}) });
  };
  for (const e of existing) addOne(e);
  for (const e of added) addOne(e);
  return [...byKey.values()];
}

function writeOriginWithSupport(writeOrigin: unknown, entries: readonly FactSupportEntry[]): string | null {
  const obj = asJsonObject(writeOrigin);
  if (entries.length > 0) {
    obj[SUPPORT_EVIDENCE_KEY] = entries;
  } else {
    delete obj[SUPPORT_EVIDENCE_KEY];
  }
  return Object.keys(obj).length > 0 ? JSON.stringify(obj) : null;
}

function supportListEqual(a: readonly FactSupportEntry[], b: readonly FactSupportEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (supportEntryKey(a[i]!) !== supportEntryKey(b[i]!) || a[i]!.visibility !== b[i]!.visibility) return false;
  }
  return true;
}

/**
 * Persist newly observed corroborating page/window anchors onto the surviving
 * duplicate target rows inside `write_origin.support_evidence`.
 */
export async function recordSupportEvidence(
  tx: BrainEngine,
  sourceId: string,
  attachments: readonly SupportAttachment[],
): Promise<void> {
  if (!attachments.length) return;
  const grouped = new Map<number, FactSupportEntry[]>();
  for (const a of attachments) {
    const list = grouped.get(a.factId) ?? [];
    list.push({ slug: a.slug, ...(a.window ? { window: a.window } : {}), visibility: a.visibility });
    grouped.set(a.factId, list);
  }
  const ids = [...grouped.keys()].sort((a, b) => a - b);
  const rows = await tx.executeRaw<{ id: number | string; source_markdown_slug: string | null; source_window: unknown; write_origin: unknown }>(
    `SELECT id, source_markdown_slug, source_window, write_origin FROM facts
      WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL`,
    [sourceId, ids],
  );
  for (const row of rows) {
    const id = Number(row.id);
    const current = readSupportEvidence(row.write_origin);
    const merged = mergeSupportEntries(current, grouped.get(id) ?? [], { slug: row.source_markdown_slug, window: row.source_window });
    if (supportListEqual(current, merged)) continue;
    const nextOrigin = writeOriginWithSupport(row.write_origin, merged);
    await tx.executeRaw(
      `UPDATE facts SET write_origin = $3::text::jsonb WHERE source_id = $1 AND id = $2`,
      [sourceId, id, nextOrigin],
    );
  }
}

/** Update any `support_evidence` window entries whose window moved during incremental segment reuse. */
export async function moveSupportEvidenceWindows(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  moves: ReadonlyArray<{ from: string; to: SourceWindow }>,
): Promise<void> {
  if (!moves.length) return;
  const moveMap = new Map(moves.map(m => [m.from, m.to]));
  const rows = await tx.executeRaw<{ id: number | string; source_markdown_slug: string | null; source_window: unknown; write_origin: unknown }>(
    `SELECT id, source_markdown_slug, source_window, write_origin FROM facts
      WHERE source_id = $1 AND expired_at IS NULL AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'`,
    [sourceId],
  );
  for (const row of rows) {
    const current = readSupportEvidence(row.write_origin);
    if (!current.length) continue;
    let changed = false;
    const updated = current.map(entry => {
      if (entry.slug !== slug || !entry.window) return entry;
      const to = moveMap.get(sourceWindowKey(entry.window));
      if (!to) return entry;
      changed = true;
      return { ...entry, window: to };
    });
    if (!changed) continue;
    const merged = mergeSupportEntries([], updated, { slug: row.source_markdown_slug, window: row.source_window });
    const nextOrigin = writeOriginWithSupport(row.write_origin, merged);
    await tx.executeRaw(
      `UPDATE facts SET write_origin = $3::text::jsonb WHERE source_id = $1 AND id = $2`,
      [sourceId, Number(row.id), nextOrigin],
    );
  }
}

function isWindowRetired(rawWindow: unknown, retirement: Extract<SupportRetirement, { mode: 'segments' }>): boolean {
  let win: SourceWindow | null = null;
  if (rawWindow !== null && rawWindow !== undefined) {
    try { win = parseSourceWindow(rawWindow); } catch { win = null; }
  }
  if (!win) return retirement.live !== null;
  const rawKey = sourceWindowKey(win);
  const movedTo = retirement.moves?.find(m => m.from === rawKey)?.to;
  const key = movedTo ? sourceWindowKey(movedTo) : rawKey;
  if (retirement.replace.includes(key)) return true;
  if (retirement.live !== null && !retirement.live.includes(key)) return true;
  return false;
}

function isEntryRetiredBy(entry: FactSupportEntry, slug: string, retirement: SupportRetirement): boolean {
  if (entry.slug !== slug) return false;
  if (retirement.mode === 'full') return true;
  return isWindowRetired(entry.window ?? null, retirement);
}

/**
 * Remove stale support entries belonging to `slug` when `slug` (or a subset of
 * its windows) is re-extracted without re-asserting those facts.
 */
export async function pruneSupportEvidenceForPage(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  retirement: SupportRetirement,
  retainedByFactId: ReadonlyMap<number, ReadonlySet<string>>,
): Promise<void> {
  const rows = await tx.executeRaw<{ id: number | string; write_origin: unknown }>(
    `SELECT id, write_origin FROM facts
      WHERE source_id = $1 AND expired_at IS NULL AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'`,
    [sourceId],
  );
  for (const row of rows) {
    const id = Number(row.id);
    const current = readSupportEvidence(row.write_origin);
    if (!current.length) continue;
    const retained = retainedByFactId.get(id);
    const kept = current.filter(entry => {
      if (!isEntryRetiredBy(entry, slug, retirement)) return true;
      return retained?.has(supportEntryKey(entry)) === true;
    });
    if (kept.length === current.length) continue;
    const nextOrigin = writeOriginWithSupport(row.write_origin, kept);
    await tx.executeRaw(
      `UPDATE facts SET write_origin = $3::text::jsonb WHERE source_id = $1 AND id = $2`,
      [sourceId, id, nextOrigin],
    );
  }
}

function lowerTrustTier(a: string | null | undefined, b: string | null | undefined): TrustTier | null {
  const ta = isTrustTier(a) ? a : null;
  const tb = isTrustTier(b) ? b : null;
  if (ta && tb) return TRUST_TIER_RANK[ta] <= TRUST_TIER_RANK[tb] ? ta : tb;
  return ta ?? tb;
}

/**
 * Before clearing conversation facts on `(sourceId, slug)`, re-anchor any
 * retiring fact that still has at least one live surviving support entry
 * (either another live window on `slug` or another non-deleted page).
 *
 * Returns the ids of facts re-anchored in place.
 */
export async function reanchorSurvivingSupports(
  tx: BrainEngine,
  sourceId: string,
  slug: string,
  retirement: SupportRetirement,
): Promise<number[]> {
  const rows = await tx.executeRaw<{
    id: number | string;
    visibility: FactVisibility;
    entity_slug: string | null;
    dimension: string | null;
    value_hash: string | null;
    valid_from: Date | string | null;
    source_window: unknown;
    trust_tier: string | null;
    write_origin: unknown;
  }>(
    `SELECT id, visibility, entity_slug, dimension, value_hash, valid_from, source_window, trust_tier, write_origin
       FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2
        AND source LIKE '${CONVERSATION_FACTS_SOURCE_PREFIX}%'
        AND NOT (source = ANY($3::text[]))
        AND expired_at IS NULL
        AND write_origin ? '${SUPPORT_EVIDENCE_KEY}'
      ORDER BY id`,
    [sourceId, slug, [...AUDIT_ROW_SOURCES]],
  );
  if (!rows.length) return [];

  const retiringRows = rows.filter(row =>
    retirement.mode === 'full' ? true : isWindowRetired(row.source_window, retirement));
  if (!retiringRows.length) return [];

  // Verify which cross-page support slugs are still live (not deleted) and read their trust tier.
  const crossPageSlugs = [...new Set(retiringRows.flatMap(row =>
    readSupportEvidence(row.write_origin).filter(e => e.slug !== slug).map(e => e.slug)))];
  const livePages = new Map<string, string | null>();
  if (crossPageSlugs.length) {
    const pages = await tx.executeRaw<{ slug: string; trust_tier: string | null }>(
      `SELECT slug, trust_tier FROM pages WHERE source_id = $1 AND slug = ANY($2::text[]) AND deleted_at IS NULL`,
      [sourceId, crossPageSlugs],
    );
    for (const p of pages) livePages.set(p.slug, p.trust_tier);
  }

  const reanchored: number[] = [];
  for (const row of retiringRows) {
    const id = Number(row.id);
    const supports = readSupportEvidence(row.write_origin).filter(entry => {
      if (isEntryRetiredBy(entry, slug, retirement)) return false;
      if (entry.slug !== slug && !livePages.has(entry.slug)) return false;
      return true;
    });
    if (!supports.length) continue;

    // Prefer a surviving window on the same page before transferring cross-page.
    const nextIdx = supports.findIndex(e => e.slug === slug && e.window !== undefined);
    const chosenIdx = nextIdx >= 0 ? nextIdx : 0;
    const chosen = supports[chosenIdx]!;
    const remaining = supports.filter((_, i) => i !== chosenIdx);
    const nextOrigin = writeOriginWithSupport(row.write_origin, remaining);

    if (chosen.slug === slug && chosen.window) {
      await tx.executeRaw(
        `UPDATE facts SET source_window = $3::text::jsonb, write_origin = $4::text::jsonb
          WHERE source_id = $1 AND id = $2`,
        [sourceId, id, JSON.stringify(chosen.window), nextOrigin],
      );
      reanchored.push(id);
      continue;
    }

    // Cross-page ownership transfer onto live `chosen.slug`.
    const [top] = await tx.executeRaw<{ n: number | string | null }>(
      `SELECT max(row_num) AS n FROM facts WHERE source_id = $1 AND source_markdown_slug = $2`,
      [sourceId, chosen.slug],
    );
    const nextRowNum = top?.n == null ? 0 : Number(top.n) + 1;
    let clearSlot = false;
    if (row.dimension !== null && row.entity_slug !== null) {
      const [collision] = await tx.executeRaw<{ hit: number }>(
        `SELECT 1 AS hit FROM facts
          WHERE source_id = $1 AND source_markdown_slug = $2 AND entity_slug = $3
            AND dimension = $4 AND value_hash IS NOT DISTINCT FROM $5
            AND valid_from IS NOT DISTINCT FROM $6::timestamptz AND id <> $7
          LIMIT 1`,
        [sourceId, chosen.slug, row.entity_slug, row.dimension, row.value_hash, row.valid_from ? new Date(row.valid_from).toISOString() : null, id],
      );
      clearSlot = Boolean(collision);
    }
    const nextVisibility: FactVisibility = row.visibility === 'private' || chosen.visibility === 'private' ? 'private' : 'world';
    const nextTrust = lowerTrustTier(row.trust_tier, livePages.get(chosen.slug)) ?? row.trust_tier ?? 'unknown';
    await tx.executeRaw(
      `UPDATE facts
          SET source_markdown_slug = $3,
              row_num = $4,
              source_window = $5::text::jsonb,
              visibility = $6,
              trust_tier = $7,
              write_origin = $8::text::jsonb${clearSlot ? ', dimension = NULL, value = NULL, value_hash = NULL, dim_status = NULL' : ''}
        WHERE source_id = $1 AND id = $2`,
      [sourceId, id, chosen.slug, nextRowNum, chosen.window ? JSON.stringify(chosen.window) : null, nextVisibility, nextTrust, nextOrigin],
    );
    reanchored.push(id);
  }
  return reanchored;
}
