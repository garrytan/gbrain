import type * as LinkTemporalSql from '../../engine-sql/link-temporal.ts';
import type { RelationshipKey } from '../../link-relationships.ts';
import { temporalLinkTypes } from '../../link-validity.ts';
import { BACKFILL_RANGE, type VectorBackfillOpts } from '../../search-vector-backfill.ts';
import { checkpointKey } from '../../backfill-base.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

type PageRef = { slug: string; source_id: string };

const ids = (pageIds: readonly number[]) => pageIds.map(Number);

export const linkRelationshipKeysForPages: StoreMember<[pageIds: readonly number[]], RelationshipKey[]> = async (brain, pageIds) =>
  pageIds.length === 0 ? [] : storeCall({ member: 'linkRelationshipKeysForPages' }, () =>
    brain.linkRelationshipKeysForPages({ pageIds: ids(pageIds), linkTypes: temporalLinkTypes() }));

export const staleLinkRelationshipKeys: StoreMember<[limit: number], RelationshipKey[]> = (brain, limit) =>
  storeCall({ member: 'staleLinkRelationshipKeys' }, () =>
    brain.staleLinkRelationshipKeys({ limit: Math.max(0, Math.trunc(limit)), linkTypes: temporalLinkTypes() }));

export const removeManualLinkTransitions: StoreMember<[rel: { from: string; to: string; linkType?: string; sourceId: string; databaseOnly?: boolean }],
  RelationshipKey[]> = (brain, rel) => storeCall({ member: 'removeManualLinkTransitions', sourceId: rel.sourceId }, () =>
    brain.removeManualLinkTransitions({ from: rel.from, to: rel.to, linkType: rel.linkType ?? null, sourceId: rel.sourceId,
      databaseOnly: rel.databaseOnly === true }));

export const edgeValidityCounts: StoreMember<[opts: { sourceIds?: readonly string[]; staleLimit: number }], LinkTemporalSql.EdgeValidityCounts | null> =
  (brain, opts) => storeCall({ member: 'edgeValidityCounts' }, () => brain.edgeValidityCounts({
    sourceIds: opts.sourceIds?.length ? [...opts.sourceIds] : null, staleLimit: Math.max(0, Math.trunc(opts.staleLimit)) }));

export const listPageStatusByRef: StoreMember<[refs: ReadonlyArray<PageRef>, scope: { excludePrivate: boolean; includeQuarantined?: boolean }],
  Array<{ source_id: string; slug: string; status: unknown }>> = async (brain, refs, scope) => {
    const excludePrivate = await storePagePolicy(brain, 'listPageStatusByRef', scope?.excludePrivate, { callerReaders: true }) ?? null;
    await refuseUnmodelledLineage(brain, 'listPageStatusByRef', excludePrivate ?? undefined);
    if (!refs.length) return [];
    return storeCall({ member: 'listPageStatusByRef' }, () => brain.listPageStatusByRef({
      refs: refs.map(r => ({ slug: r.slug, source_id: r.source_id })), excludePrivate, includeQuarantined: scope?.includeQuarantined === true }));
  };

// ---------------------------------------------------------------------------------------------------------------------
// reindex-search-vector: the store keeps one keyword index, built for the language PGLite's default `english` names.
// Rebuilding it for `english` changes nothing; any other language refuses rather than claiming a rebuild.
// ---------------------------------------------------------------------------------------------------------------------

const STORE_LANGUAGE = 'english';

function storeLanguage(member: string, lang: string): void {
  if (lang !== STORE_LANGUAGE) refuseMember(member, `keyword language ${lang} (the store indexes ${STORE_LANGUAGE} only)`);
}

export const countSearchVectorRows: StoreMember<[], { pages: number; chunks: number }> = brain =>
  storeCall({ member: 'countSearchVectorRows' }, () => brain.countSearchVectorRows());

export const replaceSearchVectorTriggerFunction: StoreMember<[target: 'pages' | 'chunks', lang: string], void> = async (_brain, _target, lang) => {
  storeLanguage('replaceSearchVectorTriggerFunction', lang);
};

export const backfillSearchVectors: StoreMember<[target: 'pages' | 'chunks', opts: Pick<VectorBackfillOpts, 'lang' | 'checkpoint' | 'range' | 'tick'>], number> =
  async (brain, target, opts) => {
    storeLanguage('backfillSearchVectors', opts.lang);
    // The native index already reflects every stored row, but it keeps the
    // SQL loop's bounded keyset cursor so a resumed pass sees only later ids.
    const key = checkpointKey(opts.checkpoint);
    const saved = Number(await brain.getConfig(key));
    let cursor = Number.isFinite(saved) && saved > 0 ? saved : 0;
    const range = opts.range ?? BACKFILL_RANGE;
    let hi: number | undefined;
    let total = 0;
    for (;;) {
      const end = cursor + range;
      const batch: { hi: number; n: number; last: number } = await storeCall({ member: 'backfillSearchVectors' }, () => brain.searchVectorBackfillBatch(target, cursor, end));
      hi ??= batch.hi;
      total += batch.n;
      if (batch.n > 0) opts.tick?.(batch.n);
      cursor = batch.n >= 5_000 ? batch.last : end;
      await storeCall({ member: 'backfillSearchVectors' }, () => brain.setConfig(key, String(cursor)));
      if (cursor >= hi) return total;
    }
  };

export const ensureFactsKeywordIndex: StoreMember<[lang: string, notice?: (line: string) => void], 'present' | 'swapped'> = async (_brain, lang) => {
  storeLanguage('ensureFactsKeywordIndex', lang);
  return 'present';
};

/** `readPageReferenceDate`: the live page's reference date as the store prints it, or null. */
export const readPageReferenceDate: StoreMember<[sourceId: string, slug: string], string | null> = async (brain, sourceId, slug) =>
  (await storeCall({ member: 'readPageReferenceDate', slug, sourceId }, () => brain.readPageReferenceDate(sourceId, slug))) ?? null;
