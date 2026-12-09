import type * as LinkTemporalSql from '../../engine-sql/link-temporal.ts';
import { DERIVED_TRANSITION_PRODUCERS } from '../../engine-sql/link-temporal.ts';
import type { RelationshipEvidence } from '../../link-relationships.ts';
import type { RelationshipKey } from '../../link-relationships.ts';
import type { RelationshipStateWrite } from '../../link-relationships.ts';
import { temporalLinkTypes } from '../../link-validity.ts';
import { privatePagesFilterFragment } from '../../search/private-visibility.ts';
import { storeCall } from './common.ts';
import { takeOptions } from './common.ts';
import type { StoreMember } from './common.ts';
import { pagePolicyFlags } from './private-provenance.ts';
import { storePagePolicy } from './private-provenance.ts';



type PageRef = { slug: string; source_id: string };


/** The no-caller page policy of `privatePagesFilterFragment`, which decides whether an evidence origin is public. */
function originPolicy() {
  return pagePolicyFlags(privatePagesFilterFragment('p'));
}


const ids = (pageIds: readonly number[]) => pageIds.map(Number);


export const readLinkRelationshipEvidence: StoreMember<[keys: readonly RelationshipKey[]], RelationshipEvidence> = (brain, keys) =>
  storeCall({ member: 'readLinkRelationshipEvidence' }, () =>
    brain.readLinkRelationshipEvidence({ keys: [...keys], originPolicy: originPolicy() }));


export const writeLinkRelationshipState: StoreMember<[write: RelationshipStateWrite], number> = (brain, write) =>
  storeCall({ member: 'writeLinkRelationshipState' }, () =>
    brain.writeLinkRelationshipState({ upserts: write.upserts, removals: write.removals, changed: write.changed }));


export const linkRelationshipKeysForOrigin: StoreMember<[pageId: number], RelationshipKey[]> = (brain, pageId) =>
  storeCall({ member: 'linkRelationshipKeysForOrigin' }, () =>
    brain.linkRelationshipKeysForOrigin({ pageId: Number(pageId), linkTypes: temporalLinkTypes() }));


export const applyLinkTemporalRows: StoreMember<[input: LinkTemporalSql.LinkTemporalRows], LinkTemporalSql.LinkTemporalApplied> = (brain, input) =>
  storeCall({ member: 'applyLinkTemporalRows', sourceId: input.sourceId }, () => brain.applyLinkTemporalRows({
    pageId: Number(input.pageId), sourceId: input.sourceId, tenseRows: input.tenseRows, transitions: input.transitions,
    explicitTargets: input.explicitTargets, producers: DERIVED_TRANSITION_PRODUCERS, linkTypes: temporalLinkTypes(),
  }));


export const writeManualLinkTransitions: StoreMember<[rel: LinkTemporalSql.ManualLinkRelationship,
  rows: ReadonlyArray<{ kind: 'start' | 'end'; occurred_on: string }>], { inserted: number; key: RelationshipKey | null }> =
  (brain, rel, rows) => storeCall({ member: 'writeManualLinkTransitions', sourceId: rel.sourceId }, () =>
    brain.writeManualLinkTransitions({ rel: { from: rel.from, to: rel.to, linkType: rel.linkType, sourceId: rel.sourceId }, rows: [...rows] }));


export const removeManualLinkTransitions: StoreMember<[rel: { from: string; to: string; linkType?: string; sourceId: string; databaseOnly?: boolean }],
  RelationshipKey[]> = (brain, rel) => storeCall({ member: 'removeManualLinkTransitions', sourceId: rel.sourceId }, () =>
    brain.removeManualLinkTransitions({ from: rel.from, to: rel.to, linkType: rel.linkType ?? null, sourceId: rel.sourceId,
      databaseOnly: rel.databaseOnly === true }));


export const listPageStatusByRef: StoreMember<[refs: ReadonlyArray<PageRef>, scope: { excludePrivate: boolean; includeQuarantined?: boolean }],
  Array<{ source_id: string; slug: string; status: unknown }>> = async (brain, refs, scope) => {
    const excludePrivate = storePagePolicy('listPageStatusByRef', scope?.excludePrivate, { callerReaders: true }) ?? null;
    if (!refs.length) return [];
    return storeCall({ member: 'listPageStatusByRef' }, () => brain.listPageStatusByRef({
      refs: refs.map(r => ({ slug: r.slug, source_id: r.source_id })), excludePrivate, includeQuarantined: scope?.includeQuarantined === true }));
  };


export const listRecordMetadataRows: StoreMember<[pageIds: readonly number[],
  scope: { referrerSources: readonly string[]; excludePrivate: boolean; includeQuarantined?: boolean }], LinkTemporalSql.RecordMetadataRows> =
  async (brain, pageIds, scope) => {
    const excludePrivate = storePagePolicy('listRecordMetadataRows', scope?.excludePrivate, { callerReaders: true }) ?? null;
    if (!pageIds.length) return { status: [], links: [] };
    return storeCall({ member: 'listRecordMetadataRows' }, () => brain.listRecordMetadataRows({
      pageIds: ids(pageIds), referrerSources: [...scope.referrerSources], excludePrivate,
      includeQuarantined: scope.includeQuarantined === true, scope: scope.excludePrivate ? 'world' : 'all' }));
  };


export const readReferrerPageDetails: StoreMember<[ids: readonly number[]], LinkTemporalSql.ReferrerPageDetailRow[]> = async (brain, pageIds) =>
  pageIds.length === 0 ? [] : storeCall({ member: 'readReferrerPageDetails' }, () => brain.readReferrerPageDetails({ ids: ids(pageIds) }));


export const listReferrerTargetSources: StoreMember<[slug: string, sources: readonly string[], opts?: { excludePrivate?: boolean }], string[]> =
  async (brain, slug, sources, opts) => {
    const o = takeOptions('listReferrerTargetSources', opts, ['excludePrivate']);
    if (sources.length === 0) return [];
    const excludePrivate = storePagePolicy('listReferrerTargetSources', o.excludePrivate, { callerReaders: true }) ?? null;
    return storeCall({ member: 'listReferrerTargetSources' }, () => brain.listReferrerTargetSources({ slug, sources: [...sources], excludePrivate }));
  };


/** The referrer page's read scope, in the store's input shape. */
function referrerRowInput(member: string, target: { sources: readonly string[]; slugs: readonly string[] }, scope: LinkTemporalSql.ReferrerTypeScope & { type?: string | null }) {
  const excludePrivate = storePagePolicy(member, scope?.excludePrivate, { callerReaders: true }) ?? null;
  return {
    targetSources: [...target.sources], targetSlugs: [...target.slugs], referrerSources: [...scope.referrerSources],
    storedTypes: [...scope.storedTypes], canonicalTypes: [...scope.canonicalTypes], excludePrivate, type: scope.type ?? null,
    minTrust: scope.eligibility?.floor ?? null, suppressFlagged: scope.eligibility?.suppressFlagged === true,
    includeQuarantined: scope.includeQuarantined === true,
  };
}


export const countReferrerRows: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[] },
  scope: LinkTemporalSql.ReferrerRowScope], number> = async (brain, target, scope) => {
    const input = referrerRowInput('countReferrerRows', target, scope);
    return storeCall({ member: 'countReferrerRows' }, () => brain.countReferrerRows(input));
  };


/** The store returns each pair once, by canonical then stored type; an untyped referrer's stored type is `""`, as in SQL. */
export const readReferrerTypes: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[] },
  scope: LinkTemporalSql.ReferrerTypeScope], LinkTemporalSql.ReferrerTypeRow[]> = async (brain, target, scope) => {
    const input = referrerRowInput('readReferrerTypes', target, scope);
    return storeCall({ member: 'readReferrerTypes' }, () => brain.readReferrerTypes(input));
  };


export const readReferrerRows: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[] },
  scope: LinkTemporalSql.ReferrerRowScope & { cursor: readonly [string | null, string, string] | null; limit: number }], LinkTemporalSql.ReferrerRow[]> = async (brain, target, scope) => {
    const input = referrerRowInput('readReferrerRows', target, scope);
    return storeCall({ member: 'readReferrerRows' }, () => brain.readReferrerRows({ ...input,
      cursor: scope.cursor ? [...scope.cursor] : null, limit: Math.max(0, Math.trunc(scope.limit)) }));
  };



export const listRelationshipNoteRows: StoreMember<[subjects: ReadonlyArray<PageRef>, opts: { excludePrivate: boolean }],
  LinkTemporalSql.RelationshipNoteRow[]> = async (brain, subjects, opts) => {
    const excludePrivate = storePagePolicy('listRelationshipNoteRows', opts?.excludePrivate, { callerReaders: true }) ?? null;
    if (!subjects.length) return [];
    return storeCall({ member: 'listRelationshipNoteRows' }, () => brain.listRelationshipNoteRows({
      subjects: subjects.map(s => ({ slug: s.slug, source_id: s.source_id })), excludePrivate }));
  };


export const readReferrerGroupRows: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[] },
  scope: LinkTemporalSql.ReferrerGroupScope], LinkTemporalSql.ReferrerGroupRow[]> = async (brain, target, scope) => {
    const excludePrivate = storePagePolicy('readReferrerGroupRows', scope?.excludePrivate, { callerReaders: true }) ?? null;
    return storeCall({ member: 'readReferrerGroupRows' }, () => brain.readReferrerGroupRows({
      targetSources: [...target.sources], targetSlugs: [...target.slugs], referrerSources: [...scope.referrerSources],
      storedTypes: [...scope.storedTypes], canonicalTypes: [...scope.canonicalTypes], excludePrivate,
      minTrust: scope.eligibility?.floor ?? null, suppressFlagged: scope.eligibility?.suppressFlagged === true,
      includeQuarantined: scope.includeQuarantined === true, perGroup: Math.max(0, Math.trunc(scope.perGroup)) }));
  };


export const readReferrerTargetCounts: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[]; indexes: readonly number[] },
  scope: LinkTemporalSql.ReferrerTargetCountScope], LinkTemporalSql.ReferrerTargetCountRow[]> = async (brain, target, scope) => {
    const excludePrivate = storePagePolicy('readReferrerTargetCounts', scope?.excludePrivate, { callerReaders: true }) ?? null;
    return storeCall({ member: 'readReferrerTargetCounts' }, () => brain.readReferrerTargetCounts({
      targetSources: [...target.sources], targetSlugs: [...target.slugs], targetIndexes: [...target.indexes],
      referrerSources: [...scope.referrerSources], storedTypes: [...scope.storedTypes], canonicalTypes: [...scope.canonicalTypes],
      recordTypes: [...scope.recordTypes], excludePrivate, minTrust: scope.eligibility?.floor ?? null,
      suppressFlagged: scope.eligibility?.suppressFlagged === true, includeQuarantined: scope.includeQuarantined === true }));
  };


export const readReferrerRecordCandidates: StoreMember<[target: { sources: readonly string[]; slugs: readonly string[]; indexes: readonly number[] },
  scope: LinkTemporalSql.ReferrerRecordCandidateScope], LinkTemporalSql.ReferrerRecordCandidateRow[]> = async (brain, target, scope) => {
    const excludePrivate = storePagePolicy('readReferrerRecordCandidates', scope?.excludePrivate, { callerReaders: true }) ?? null;
    return storeCall({ member: 'readReferrerRecordCandidates' }, () => brain.readReferrerRecordCandidates({
      targetSources: [...target.sources], targetSlugs: [...target.slugs], targetIndexes: [...target.indexes],
      referrerSources: [...scope.referrerSources], storedTypes: [...scope.storedTypes], canonicalTypes: [...scope.canonicalTypes],
      recordTypes: [...scope.recordTypes], excludePrivate, minTrust: scope.eligibility?.floor ?? null,
      suppressFlagged: scope.eligibility?.suppressFlagged === true, includeQuarantined: scope.includeQuarantined === true,
      perTarget: Math.max(0, Math.trunc(scope.perTarget)) }));
  };


export const readReferrerRecordPages: StoreMember<[ids: readonly number[]], LinkTemporalSql.ReferrerRecordPageRow[]> = async (brain, pageIds) =>
  pageIds.length === 0 ? [] : storeCall({ member: 'readReferrerRecordPages' }, () => brain.readReferrerRecordPages({ ids: ids(pageIds) }));
