/**
 * GST-3170: read-time slot ends (facts/slots.ts deriveSlotEnds) for the fact readers other than the query facts block,
 * which derives its own (slot-history.ts slotWindows). No writes.
 */
import type { BrainEngine } from '../engine.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { deriveSlotEnds, isSlotDimension, SLOT_DIMENSIONS } from '../facts/slots.ts';
import { readSlotRows, readUnslottedTransitionRows, type FactPoolScope } from './fact-relevance.ts';
import { cutoffTimestampMs, isTimezoneLessIso, toEpochMicros } from './date-bounds.ts';

/**
 * The block's read-time ends (deriveSlotEnds) for every other fact reader. One read of the slot rows of the
 * rows' entities in every slot dimension, under `scope` (readSlotRows: the caller's source scope, visibility, trust
 * floor, quarantine and private-page filters), so a row the caller cannot read never ends one it can. `entities` lists
 * the fact keys (factEntitySlugs) a reader already resolved for one entity, grouped as that entity. A stored valid_until
 * wins; a derived end becomes the row's valid_until where the row carries one, and an active-only reader drops a row
 * whose end has passed. A failed read leaves the rows as stored. A row that names a dimension outside the slot
 * vocabulary (or none) has no slot to end, so rows that are all like that cost no read.
 */
export async function applySlotEnds<T extends { id: number; source_id: string; entity_slug: string | null; valid_until?: Date | string | null; dimension?: string | null }>(
  engine: BrainEngine, scope: FactPoolScope, rows: T[], opts: { activeOnly: boolean; requireComplete?: boolean; entities?: ReadonlyArray<{ source_id: string; slugs: readonly string[] }>; beforeDate?: string; beforeDateInclusive?: boolean }): Promise<T[]> {
  const hasCutoff = Boolean(opts.beforeDate);
  const beforeUs = opts.beforeDate ? toEpochMicros(opts.beforeDate) : null;
  const cutoffMs = hasCutoff ? cutoffTimestampMs(opts) : undefined;
  if (hasCutoff && (beforeUs === null || cutoffMs === undefined)) {
    throw new Error(`Invalid beforeDate cutoff "${opts.beforeDate}"`);
  }
  if (!hasCutoff && lacksRawSql(engine)) return rows;
  const key = (source: string, slug: string) => source + '\u0000' + slug;
  const keyed = new Map<string, { source_id: string; entity_slug: string }>();
  const dimsByKey = new Map<string, Set<string>>();
  const unknownDimKeys = new Set<string>();
  for (const r of rows) {
    if (!r.entity_slug) continue;
    if (r.dimension !== undefined && !isSlotDimension(r.dimension)) continue;
    const k = key(r.source_id, r.entity_slug);
    keyed.set(k, { source_id: r.source_id, entity_slug: r.entity_slug });
    if (r.dimension === undefined) unknownDimKeys.add(k);
    else if (r.dimension) {
      let set = dimsByKey.get(k);
      if (!set) { set = new Set(); dimsByKey.set(k, set); }
      set.add(r.dimension);
    }
  }
  if (!keyed.size) return rows;
  const canonical = new Map<string, string>();
  const entityDims = new Map<string, Set<string>>();
  const entityUnknownDim = new Set<string>();
  for (const e of opts.entities ?? []) {
    if (!e.slugs.length) continue;
    const canonKey = key(e.source_id, e.slugs[0]!);
    const merged = new Set<string>();
    let hasUnknown = false;
    for (const s of e.slugs) {
      const sk = key(e.source_id, s);
      canonical.set(sk, e.slugs[0]!);
      keyed.set(sk, { source_id: e.source_id, entity_slug: s });
      if (unknownDimKeys.has(sk)) hasUnknown = true;
      for (const d of dimsByKey.get(sk) ?? []) merged.add(d);
    }
    if (hasUnknown) entityUnknownDim.add(canonKey);
    if (merged.size) entityDims.set(canonKey, merged);
  }
  const allDims = [...SLOT_DIMENSIONS];
  const slots = [...keyed.entries()].flatMap(([k, entity]) => {
    const canonKey = key(entity.source_id, canonical.get(k) ?? entity.entity_slug);
    const dims = unknownDimKeys.has(k) || entityUnknownDim.has(canonKey)
      ? allDims
      : [...(entityDims.get(canonKey) ?? dimsByKey.get(k) ?? [])];
    return dims.map(dimension => ({ ...entity, dimension }));
  });
  if (!slots.length) return rows;
  const includeScoped = unknownDimKeys.size > 0 || entityUnknownDim.size > 0;
  const cutoffOpts = opts.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : {};
  let slotRows: Awaited<ReturnType<typeof readSlotRows>>;
  try {
    slotRows = await readSlotRows(engine, scope, slots, { includeScoped, ...cutoffOpts });
  } catch (err) {
    if (opts.requireComplete) throw err;
    rethrowCapabilityRefusal(err);
    return rows;
  }
  if (!slotRows.length) return rows;
  let unslottedRows: Awaited<ReturnType<typeof readUnslottedTransitionRows>> = [];
  let earliestMs = Infinity;
  const activeCanonKeys = new Set<string>();
  for (const sr of slotRows) {
    if (sr.valid_from == null) continue;
    const ms = sr.valid_from instanceof Date ? sr.valid_from.getTime() : Date.parse(sr.valid_from);
    if (Number.isNaN(ms)) continue;
    if (ms < earliestMs) earliestMs = ms;
    const sk = key(sr.source_id, sr.entity_slug);
    activeCanonKeys.add(key(sr.source_id, canonical.get(sk) ?? sr.entity_slug));
  }
  if (Number.isFinite(earliestMs) && activeCanonKeys.size > 0) {
    const activeEntities = [...keyed.entries()]
      .filter(([k, e]) => activeCanonKeys.has(key(e.source_id, canonical.get(k) ?? e.entity_slug)))
      .map(([, e]) => e);
    try {
      unslottedRows = await readUnslottedTransitionRows(engine, scope, activeEntities, { minValidFrom: new Date(earliestMs), ...cutoffOpts });
    } catch (err) { // silent-read-ok: auxiliary unslotted transition read falls back to already-fetched slotRows ends
      if (opts.requireComplete) throw err;
      rethrowCapabilityRefusal(err);
      unslottedRows = [];
    }
  }
  const ends = deriveSlotEnds(
    slotRows.map(r => ({ ...r, entity_slug: canonical.get(key(r.source_id, r.entity_slug)) ?? r.entity_slug })),
    unslottedRows.map(r => ({ ...r, entity_slug: canonical.get(key(r.source_id, r.entity_slug)) ?? r.entity_slug })),
  );
  if (!ends.size) return rows;
  let effectiveCutoffMs = cutoffMs;
  if (hasCutoff && isTimezoneLessIso(opts.beforeDate!)) {
    const rawCut = slotRows[0]?.cutoff_us;
    if (typeof rawCut === 'string' && /^-?\d+$/.test(rawCut.trim())) {
      const us = BigInt(rawCut.trim());
      const effectiveUs = opts.beforeDateInclusive ? us : us - 1n;
      effectiveCutoffMs = Number(effectiveUs >= 0n ? effectiveUs / 1000n : -((-effectiveUs + 999n) / 1000n));
    }
  }
  const now = effectiveCutoffMs !== undefined ? Math.min(Date.now(), effectiveCutoffMs) : Date.now();
  return rows.flatMap(r => {
    const end = r.valid_until ? undefined : ends.get(Number(r.id));
    if (!end) return [r];
    if (opts.activeOnly && end.getTime() <= now) return [];
    return ['valid_until' in r ? { ...r, valid_until: end } : r];
  });
}
