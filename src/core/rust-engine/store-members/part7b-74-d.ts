/**
 * Part 7b (7.4, group d): the Rust store adapters for the members in engine-members/part7b-74-d.ts.
 *
 * - `listSegmentedPageSlugs`: the store's per-source segmented slug list (repair_plan_scans.rs), narrowed to the pairs asked.
 * - `listLivePageIdsBySlugs`, `listLiveSlugSources`: rust/crates/gbrain-store/src/repair_page_reads.rs.
 * - `listRetainedVersionBodies`: rust/crates/gbrain-store/src/repair_versions.rs.
 * - `readPageSourcePath`: the page file origin read, keeping only the source path (the SQL selects nothing else).
 * - `readPageInlineBody`: rust/crates/gbrain-store/src/facts/unwithdrawn_restore.rs.
 * - `restoreUnwithdrawnFact`: rust/crates/gbrain-store/src/facts/unwithdrawn_restore_write.rs.
 * - `deleteOrphanedFenceHoldRow`: rust/crates/gbrain-store/src/generations/repair.rs. The store's write transaction holds the whole
 *   store, so the generation key lock the caller takes first (`lockGenerationKey`) needs no store call.
 */
import type { Part7b74DMembers } from '../../engine-members/part7b-74-d.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refusing } from './constraint-errors.ts';

type Member<K extends keyof Part7b74DMembers> = Part7b74DMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const guarded = async <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };
const whole = (member: string, id: number, what: string) => { if (!Number.isSafeInteger(id)) refuseMember(member, `${what} that is not an integer`); };

/** The store lists a source's live segmented slugs; each pair that names one is answered, once per pair, as the join of the SQL answers it. */
export const listSegmentedPageSlugs: Member<'listSegmentedPageSlugs'> = (brain, pages) => guarded(async () => {
  const segmented = new Map<string, Set<string>>();
  for (const sourceId of new Set(pages.map(([sourceId]) => sourceId))) {
    const slugs: string[] = await storeCall({ member: 'listSegmentedPageSlugs', sourceId }, () => brain.listSegmentedPageSlugs(sourceId));
    segmented.set(sourceId, new Set(slugs));
  }
  return pages.filter(([sourceId, slug]) => segmented.get(sourceId)!.has(slug)).map(([sourceId, slug]) => ({ source_id: sourceId, slug }));
});

export const listLivePageIdsBySlugs: Member<'listLivePageIdsBySlugs'> = (brain, sourceIds, slugs) => guarded(async () => {
  const rows: Array<{ id: number | string; source_id: string; slug: string }> = await storeCall({ member: 'listLivePageIdsBySlugs' }, () =>
    brain.listLivePageIdsBySlugs({ sourceIds: [...sourceIds], slugs: [...slugs] }));
  return rows.map(row => ({ id: Number(row.id), source_id: row.source_id, slug: row.slug }));
});

export const listLiveSlugSources: Member<'listLiveSlugSources'> = (brain, slug, sourceIds) => guarded(() =>
  storeCall({ member: 'listLiveSlugSources', slug }, () => brain.listLiveSlugSources({ slug, sourceIds: [...sourceIds] })));

export const listRetainedVersionBodies: Member<'listRetainedVersionBodies'> = (brain, pageId, limit) => guarded(async () => {
  whole('listRetainedVersionBodies', pageId, 'a page id');
  whole('listRetainedVersionBodies', limit, 'a limit');
  const rows: Array<{ id: number | string; compiled_truth: string }> = await storeCall({ member: 'listRetainedVersionBodies' }, () =>
    brain.listRetainedVersionBodies({ pageId, limit }));
  return rows.map(row => ({ id: Number(row.id), compiled_truth: row.compiled_truth }));
});

export const readPageSourcePath: Member<'readPageSourcePath'> = (brain, sourceId, slug) => guarded(async () => {
  const origin: { source_path: string | null } | null = await storeCall({ member: 'readPageSourcePath', sourceId, slug }, () =>
    brain.readPageFileOrigin({ sourceId, slug, includeDeleted: false }));
  return origin === null || origin === undefined ? null : { source_path: origin.source_path ?? null };
});

export const readPageInlineBody: Member<'readPageInlineBody'> = (brain, pageId) => guarded(async () => {
  whole('readPageInlineBody', pageId, 'a page id');
  const row: { id: number | string; compiled_truth: string | null; timeline: string | null; body_storage: string | null } | null =
    await storeCall({ member: 'readPageInlineBody' }, () => brain.readPageInlineBody(pageId));
  return row === null || row === undefined ? null : { id: Number(row.id), compiled_truth: row.compiled_truth, timeline: row.timeline, body_storage: row.body_storage };
});

/**
 * A recorded id or row number as the text the SQL engines bind for its `::bigint` / `::integer` cast: a number as
 * `String(n)` (what postgres.js sends), text as it is, null as null. The store reads the text as the cast does, so a
 * spelling the cast refuses (`'1e2'`, `''`, `1.5`) fails with the cast's error rather than turning into another id.
 * Postgres and PGLite cast a boolean differently, so any other type is refused by name.
 */
const bindText = (what: string, value: unknown): string | null => {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number' || typeof value === 'string') return String(value);
  return refuseMember('restoreUnwithdrawnFact', `${what} that is neither a number nor text`);
};

export const restoreUnwithdrawnFact: Member<'restoreUnwithdrawnFact'> = (brain, restore) => guarded(async () => {
  const p = restore.preimage;
  const id = bindText('a fact id', restore.id);
  const preimage = {
    fact: p.fact, row_num: bindText('a row number', p.row_num), expired_at: p.expired_at ?? null, valid_until: p.valid_until ?? null,
    superseded_by: bindText('a superseding fact id', p.superseded_by), consolidated_at: p.consolidated_at ?? null,
    consolidated_into: bindText('a consolidated-into fact id', p.consolidated_into),
  };
  // A superseding id that names no fact is the foreign key's refusal (23503), as it is on the SQL engines.
  return refusing('restoreUnwithdrawnFact', () => storeCall({ member: 'restoreUnwithdrawnFact', sourceId: restore.sourceId, slug: restore.slug }, () => brain.restoreUnwithdrawnFact({
    sourceId: restore.sourceId, slug: restore.slug, id, retiredAt: restore.retiredAt, preimage,
  })));
});

export const deleteOrphanedFenceHoldRow: Member<'deleteOrphanedFenceHoldRow'> = (brain, row) => guarded(async () => {
  whole('deleteOrphanedFenceHoldRow', row.id, 'a hold row id');
  return storeCall({ member: 'deleteOrphanedFenceHoldRow', sourceId: row.sourceId }, () => brain.deleteOrphanedFenceHoldRow({
    id: row.id, sourceId: row.sourceId, kind: row.kind, ownerKey: row.ownerKey, holdId: row.holdId,
  }));
});
