/**
 * Part 7b (7.2 fences, trust tiers and fact text): the Rust store adapters for the members in engine-members/part7b-72.ts.
 * Provenance: 4163032dd5 rust-engine/store-members/{facts-purge,facts-write-path,facts-repair,facts-trust,facts-remember,facts-forget,
 * lost-fence-reads,fence-holds,fence-census,fence-projection,trust-withdrawals,derived-generations}.ts, re-cut to master's members.
 * `readFenceHoldFiles` and `readFenceOriginGone` answer from the store's page snapshot; `countUnfencedFactGroups` from its unfenced rows.
 */
import type { BrainEngine } from '../../engine.ts';
import type { PageKind } from '../../types.ts';
import type { StoreBrain } from '../store.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { storeCall, type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';
import { checkedRepairFilter } from '../../engine-sql/generation-repair.ts';
import { storePageTextPolicy } from './private-provenance.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../../search/private-visibility.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
type Row = Record<string, unknown>;
const FENCE_DATES = ['valid_from', 'valid_until'] as const;
const guarded = <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };
const call = <T>(member: string, run: () => Promise<T>, ctx: { sourceId?: string; slug?: string } = {}): Promise<T> => guarded(() => storeCall({ member, ...ctx }, run));
/** An id bound to a bigint column: as Postgres fails the cast, a fraction, NaN or an infinity is 22P02 and one past the safe range 22003. */
const whole = (_member: string, _what: string, ...values: number[]): void => {
  for (const v of values) {
    if (Number.isSafeInteger(v)) continue;
    const range = Number.isInteger(v);
    throw Object.assign(new Error(range ? `value "${String(v)}" is out of range for type bigint` : `invalid input syntax for type bigint: "${String(v)}"`), { code: range ? '22003' : '22P02' });
  }
};
/** SQL `btrim(text)` with no character set strips U+0020 only; JavaScript `trim()` also strips tabs, U+00A0, U+FEFF and other whitespace. */
const SPACES_AROUND = /^ +| +$/g;
const tierRow = (row: { id: number; trust_tier: string | null } | null) => row && { id: Number(row.id), trust_tier: row.trust_tier };

export const countRelinkCandidates: Member<'countRelinkCandidates'> = async (brain, sourceId) => Number(await call('countRelinkCandidates', () => brain.countRelinkCandidates({ sourceId })));
export const listRelinkCandidateRows: Member<'listRelinkCandidateRows'> = (brain, opts) => call('listRelinkCandidateRows', () => brain.listRelinkCandidateRows({
  sourceId: opts.sourceId, afterId: opts.afterId, since: opts.since ? opts.since.toISOString() : null, limit: opts.limit }));
export const countSegmentedFencePages: Member<'countSegmentedFencePages'> = async (brain, sourceIds, walkedSourceIds) =>
  Number(await call('countSegmentedFencePages', () => brain.countSegmentedFencePages({ sourceIds: [...sourceIds], walkedSourceIds: [...walkedSourceIds] })));

/** The store lists every unfenced row with whether its entity page is live; the fenceable narrowing and the group counts are answered from that list. */
const unfencedRows = async (brain: StoreBrain, sourceId: string | null): Promise<Row[]> => (await call('listUnfencedFactRows', () => brain.listUnfencedFactRows({ sourceId }))) as Row[];
export const listUnfencedFactRows: Member<'listUnfencedFactRows'> = async (brain, opts) => {
  const fenceable = new Set(opts.fenceableSourceIds);
  return (await unfencedRows(brain, null)).filter(row => fenceable.has(row.source_id as string) && row.entity_slug !== null && row.page_exists === true)
    .map(row => withDates({ ...row, page_exists: true }, FENCE_DATES)) as never;
};
export const countUnfencedFactGroups: Member<'countUnfencedFactGroups'> = async (brain, opts) => {
  const groups = new Map<string, { source_id: string; has_entity: boolean; page_exists: boolean; n: number }>();
  for (const row of await unfencedRows(brain, opts.sourceId ?? null)) {
    const group = { source_id: row.source_id as string, has_entity: row.entity_slug !== null, page_exists: row.page_exists === true, n: 0 };
    const key = `${group.source_id}\0${group.has_entity}\0${group.page_exists}`;
    const seen = groups.get(key) ?? group;
    seen.n += 1;
    groups.set(key, seen);
  }
  return [...groups.values()];
};
export const listHeldFenceFactRows: Member<'listHeldFenceFactRows'> = async (brain, sourceId, slug) =>
  (await call('listHeldFenceFactRows', () => brain.listHeldFenceFactRows({ sourceId, slug }), { sourceId, slug }) as Row[]).map(row => withDates(row, FENCE_DATES)) as never;

export const listPageAliasNames: Member<'listPageAliasNames'> = async (brain, sourceId, slugs) =>
  slugs.length ? call('listPageAliasNames', () => brain.listPageAliasNames({ sourceId, slugs: [...slugs] })) : [];
export const listLivePersonTitles: Member<'listLivePersonTitles'> = async (brain, sourceId, slugs) =>
  slugs.length ? call('listLivePersonTitles', () => brain.listLivePersonTitles({ sourceId, slugs: [...slugs] })) : [];
/** The no-caller page policy, whatever the caller: `world_readable` is whether every reader of the source can read the page. */
export const listLiveEntityPages: Member<'listLiveEntityPages'> = async (brain, sourceId, slugs) => {
  if (!slugs.length) return [];
  const policy = storePageTextPolicy('listLiveEntityPages', () => withoutCallerAccess(() => privatePagesFilterFragment('p')));
  return call('listLiveEntityPages', () => brain.listLiveEntityPages({ sourceId, slugs: [...slugs], policy }), { sourceId });
};
export const listCaptureDuplicateCandidates: Member<'listCaptureDuplicateCandidates'> = async (brain, opts) => {
  if (!Number.isFinite(opts.scanLimit)) throw new Error('listCaptureDuplicateCandidates: scanLimit must be a number');
  const rows: Array<{ id: number; entity_slug: string | null; source: string; source_session: string | null; created_at: string }> =
    await call('listCaptureDuplicateCandidates', () => brain.listCaptureDuplicateCandidates({
      sourceId: opts.sourceId, visibilities: [...opts.visibilities], fact: opts.fact, attributedTo: opts.attributedTo ?? null,
      replacingPage: opts.replacingPage ?? null, scanLimit: opts.scanLimit }));
  return rows.map(row => ({ ...row, created_at: new Date(row.created_at) }));
};
export const listFenceRowClaims: Member<'listFenceRowClaims'> = (brain, sourceId, slug) => call('listFenceRowClaims', () => brain.listFenceRowClaims({ sourceId, slug }));
export const listPageStates: Member<'listPageStates'> = (brain, sourceId, slug) => call('listPageStates', () => brain.listPageStates({ sourceId, slug }));
export const countSegmentedVersionsOfPage: Member<'countSegmentedVersionsOfPage'> = async (brain, sourceId, slug) =>
  Number(await call('countSegmentedVersionsOfPage', () => brain.countSegmentedVersionsOfPage({ sourceId, slug })));
export const listFactsFromQuotedPages: Member<'listFactsFromQuotedPages'> = (brain, q) => call('listFactsFromQuotedPages', () => brain.listFactsFromQuotedPages({
  ids: [...new Set(q.ids.map(Number))], pageTypes: [...q.pageTypes], backstop: q.backstop.map(([source, prefix]) => [source, prefix]) }));

/**
 * `days` goes to the store as the text the SQL concatenates (`String(days)`), and the store casts it as `(days || ' days')::interval`
 * does: the fraction as microseconds, 22007 for a spelling with an exponent, `NaN` or `Infinity`, 22015 for whole days outside `int4`,
 * 22008 for a cutoff outside the timestamp range. As the SQL's per-row expression, the cast runs only once a held row is produced.
 */
export const listHeldHomeRows: Member<'listHeldHomeRows'> = async (brain, sourceId, days) => {
  return (await call('listHeldHomeRows', () => brain.listHeldHomeRows({ sourceId, days: String(days) })) as Row[]).map(row => withDates(row, FENCE_DATES)) as never;
};
/** The store answers the held fence rows whose page is gone, `id` a number and `created_at` the `timestamptz::text`, as master's statement reads them. */
export const listOrphanedFenceHoldRows: Member<'listOrphanedFenceHoldRows'> = async (brain, sourceIds, kinds, filter = {}) => {
  if (filter.id !== undefined) whole('listOrphanedFenceHoldRows', 'a generation id', filter.id);
  const rows = await call('listOrphanedFenceHoldRows', () => brain.listOrphanedFenceHoldRows([...sourceIds], [...kinds], { ...checkedRepairFilter(filter) })) as Row[];
  return rows.map(row => ({ ...row, id: Number(row.id) })) as never;
};
export const listOrphanedFenceRows: Member<'listOrphanedFenceRows'> = (brain, sourceId) => call('listOrphanedFenceRows', () => brain.listOrphanedFenceRows({ sourceId }));

export const listRetiredFenceItems: Member<'listRetiredFenceItems'> = (brain, sourceIds, only) =>
  call('listRetiredFenceItems', () => brain.listRetiredFenceItems([...sourceIds], only?.source_id ?? null, only?.slug ?? null));
export const listInlineVersionTexts: Member<'listInlineVersionTexts'> = async (brain, pageId) => {
  whole('listInlineVersionTexts', 'a page id', pageId);
  const rows: Array<{ id: number; compiled_truth: string; timeline: string | null }> = await call('listInlineVersionTexts', () => brain.listInlineVersionTexts(pageId));
  return rows.map(row => ({ id: Number(row.id), compiled_truth: row.compiled_truth, timeline: row.timeline ?? null }));
};
export const hasActiveFactText: Member<'hasActiveFactText'> = (brain, sourceId, slug, fact, visibility) =>
  call('hasActiveFactText', () => brain.hasActiveFactText({ sourceId, slug, fact, visibility }), { sourceId, slug });
export const hasTakeClaim: Member<'hasTakeClaim'> = (brain, pageId, claim) => { whole('hasTakeClaim', 'a page id', pageId); return call('hasTakeClaim', () => brain.hasTakeClaim(pageId, claim)); };
export const readFactTrustTier: Member<'readFactTrustTier'> = (brain, id) => { whole('readFactTrustTier', 'a fact id', id); return call('readFactTrustTier', () => brain.readFactTrustTier(id)); };
export const listFenceFactRowNums: Member<'listFenceFactRowNums'> = async (brain, sourceId, slug) =>
  (await call('listFenceFactRowNums', () => brain.listFenceFactRowNums({ sourceId, slug, sources: [] }), { sourceId, slug }) as number[]).map(Number);
export const listTakeRowNums: Member<'listTakeRowNums'> = async (brain, pageId) => {
  whole('listTakeRowNums', 'a page id', pageId);
  return (await call('listTakeRowNums', () => brain.listTakeRowNums(pageId)) as number[]).map(Number);
};
export const readLiveFactRowTier: Member<'readLiveFactRowTier'> = async (brain, sourceId, slug, rowNum, fact) => {
  whole('readLiveFactRowTier', 'a row number', rowNum);
  return tierRow(await call('readLiveFactRowTier', () => brain.readLiveFactRowTier({ sourceId, slug, rowNum, fact }), { sourceId, slug }));
};
export const readTakeRowTierByClaim: Member<'readTakeRowTierByClaim'> = async (brain, pageId, rowNum, claim) => {
  whole('readTakeRowTierByClaim', 'a page id or row number', pageId, rowNum);
  return tierRow(await call('readTakeRowTierByClaim', () => brain.readTakeRowTierByClaim(pageId, rowNum, claim)));
};

/** The store answers the page's indexing state (`{ chunker_version, corpus_generation, page_kind }` or null); only the kind is read. */
export const readPageKind: Member<'readPageKind'> = async (brain, pageId) => {
  whole('readPageKind', 'a page id', pageId);
  const state = await call('readPageKind', () => brain.readPageIndexingState(pageId)) as { page_kind: PageKind } | null;
  return state?.page_kind ?? null;
};
export const readFactEntitySlugById: Member<'readFactEntitySlugById'> = (brain, id) => { whole('readFactEntitySlugById', 'a fact id', id); return call('readFactEntitySlugById', () => brain.readFactEntitySlugById({ id })); };
/** The store answers `{ withdrawals, latest_withdrawn_at, access_rules }`; the caller reads master's `{ n, at, rules }`. */
export const readFactCacheWatermark: Member<'readFactCacheWatermark'> = async (brain, sourceId) => {
  const mark = await call('readFactCacheWatermark', () => brain.readFactCacheWatermark(sourceId), { sourceId }) as { withdrawals: number; latest_withdrawn_at: string | null; access_rules: string };
  return { n: Number(mark.withdrawals), at: mark.latest_withdrawn_at, rules: mark.access_rules };
};
export const readTrustGeneration: Member<'readTrustGeneration'> = brain => call('readTrustGeneration', () => brain.readTrustGeneration());
export const readReviewAcceptedMark: Member<'readReviewAcceptedMark'> = (brain, id, sourceId, mark) => {
  whole('readReviewAcceptedMark', 'a fact id', id);
  return call('readReviewAcceptedMark', () => brain.readReviewAcceptedMark({ id, sourceId, mark }), { sourceId });
};
export const readSupersessionReplacement: Member<'readSupersessionReplacement'> = async (brain, newId, oldId) => {
  whole('readSupersessionReplacement', 'a fact id', newId, oldId);
  const row: Row | null = await call('readSupersessionReplacement', () => brain.readSupersessionReplacement({ newId, oldId }));
  return row ? withDates(row, ['valid_from', 'old_from', 'old_until']) as never : null;
};
export const readWithdrawalAnchor: Member<'readWithdrawalAnchor'> = (brain, factId, sourceId) => {
  whole('readWithdrawalAnchor', 'a fact id', factId);
  return call('readWithdrawalAnchor', () => brain.readWithdrawalAnchor({ factId, sourceId }), { sourceId });
};
/** A table the SQL reads is checked before the id, as the SQL checks it before it binds one; the id then fails the bigint cast as it does there (22P02, not the store's own code). */
export const readRowTrustTier: Member<'readRowTrustTier'> = async (brain, table, id) => {
  // The SQL helper's own refusal (engine-sql/part7b-72.ts readRowTrustTier): a plain error, before any read or id cast.
  if (table !== 'facts' && table !== 'takes' && table !== 'pages') throw new Error(`readRowTrustTier: unknown table ${String(table)}`);
  whole('readRowTrustTier', 'id', id);
  return await call('readRowTrustTier', () => brain.readRowTrustTier(table, id));
};

type StoredPage = { page: { deleted_at?: string | null; source_path?: string | null } } | null;
/** Whether `slug` is deleted (or gone) in `sourceId`: the store's page snapshot with deleted pages included, as the SQL reads `pages` by exact slug. */
export const readFenceOriginGone: Member<'readFenceOriginGone'> = async (brain, sourceId, slug) => {
  const snapshot: StoredPage = await call('readFenceOriginGone', () => brain.readPageSnapshot(slug, { sourceId, includeDeleted: true }), { sourceId, slug });
  return snapshot === null || snapshot.page.deleted_at != null;
};
export const readFenceHoldFiles: Member<'readFenceHoldFiles'> = async (brain, sourceIds, slugs) => {
  const rows: Array<{ source_id: string; slug: string; database_only: boolean }> = [];
  for (const sourceId of new Set(sourceIds)) {
    for (const slug of new Set(slugs)) {
      const snapshot: StoredPage = await call('readFenceHoldFiles', () => brain.readPageSnapshot(slug, { sourceId }), { sourceId, slug });
      if (snapshot !== null) rows.push({ source_id: sourceId, slug, database_only: (snapshot.page.source_path ?? '').replace(SPACES_AROUND, '') === '' });
    }
  }
  return rows;
};

export const listRecordedFenceItemKeys: Member<'listRecordedFenceItemKeys'> = (brain, key, itemKeys) =>
  call('listRecordedFenceItemKeys', () => brain.listRecordedFenceItemKeys(key, [...itemKeys]), { sourceId: key.sourceId });
export const hasBodylessPageVersion: Member<'hasBodylessPageVersion'> = (brain, sourceId, slug) => call('hasBodylessPageVersion', () => brain.hasBodylessPageVersion(sourceId, slug), { sourceId });
export const listFenceVersionBodies: Member<'listFenceVersionBodies'> = (brain, sourceId, slug, before, limit) =>
  call('listFenceVersionBodies', () => brain.listFenceVersionBodies(sourceId, slug, before, limit), { sourceId });

/** The store answers the whole `page_versions` row; `snapshot_at` reads as the Date a SQL engine returns. */
export const readPageVersion: Member<'readPageVersion'> = async (brain, versionId, pageId) => {
  whole('readPageVersion', 'a version or page id', versionId, pageId);
  const row = await call('readPageVersion', () => brain.readPageVersion(versionId, pageId)) as Row | null;
  return row === null ? null : withDates(row, ['snapshot_at']) as never;
};
export const readProposalTargetRevision: Member<'readProposalTargetRevision'> = (brain, proposalId) => {
  whole('readProposalTargetRevision', 'a proposal id', proposalId);
  return call('readProposalTargetRevision', () => brain.readProposalTargetRevision(proposalId));
};
