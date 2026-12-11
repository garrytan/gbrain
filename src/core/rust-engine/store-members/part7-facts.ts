/** Track 2 facts adapters. Integration adds these exports to STORE_MEMBERS. */
import type { FactEmbeddingInstall, FenceFactCells, Part7FactsMembers, UnfencedFactScanRow } from '../../engine-members/part7-facts.ts';
import type { RustEngine } from '../../rust-engine.ts';
import type { StoreBrain } from '../store.ts';
import { transaction } from './transactions.ts';
import { throwIfRequestAborted } from '../../request-signal.ts';
import { refuseMember, storeCall, type StoreMember } from './common.ts';
import { withDates } from '../store-codec.ts';
import { FACTS_FENCE_BEGIN } from '../../facts-fence.ts';
import { FACTLESS_SETTLE_LIMIT } from '../../engine-sql/facts-purge.ts';
import { FACTS_DRAIN_PAGE_LIMIT } from '../../facts/reconcile-watermark.ts';

type Member<K extends keyof Part7FactsMembers> = Part7FactsMembers[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const integer = (member: string, value: number) => { if (!Number.isSafeInteger(value)) refuseMember(member, 'an id that is not a safe integer'); };
/** A fact id as the SQL arms read it: a number, or a string of plain decimal digits (no exponent, space, hex or fraction). */
const factId = (member: string, id: number | string): number => {
  if (typeof id === 'string' && !/^-?(0|[1-9][0-9]*)$/.test(id)) refuseMember(member, 'a fact id that is not plain decimal digits');
  const value = Number(id);
  integer(member, value);
  return value;
};
const guarded = <T>(fn: () => Promise<T>): Promise<T> => { throwIfRequestAborted(); return fn(); };

export const clearConversationPageFacts: Member<'clearConversationPageFacts'> = (brain, sourceId, slug, windows) => guarded(() => storeCall({ member: 'clearConversationPageFacts', sourceId }, () => brain.clearConversationPageFacts({ sourceId, slug, windows: windows ? { keys: [...windows.keys], keep: windows.keep, unanchored: windows.unanchored } : null })));
export const deleteConversationOutcomeRows: Member<'deleteConversationOutcomeRows'> = (brain, sourceId, slug) => guarded(() => storeCall({ member: 'deleteConversationOutcomeRows', sourceId }, () => brain.deleteConversationOutcomeRows({ sourceId, slug })));
export const expireAndDetachFact: Member<'expireAndDetachFact'> = (brain, sourceId, id) => { const factRow = factId('expireAndDetachFact', id); return guarded(() => storeCall({ member: 'expireAndDetachFact', sourceId }, () => brain.expireAndDetachFact({ sourceId, id: factRow }))); };
export const expireFactInPlace: Member<'expireFactInPlace'> = (brain, sourceId, id) => { const factRow = factId('expireFactInPlace', id); return guarded(() => storeCall({ member: 'expireFactInPlace', sourceId }, () => brain.expireFactInPlace({ sourceId, id: factRow }))); };
export const expireFactsByIds: Member<'expireFactsByIds'> = (brain, sourceId, ids) => { ids.forEach(id => integer('expireFactsByIds', id)); return guarded(() => storeCall({ member: 'expireFactsByIds', sourceId }, () => brain.expireFactsByIds({ sourceId, ids: [...ids] }))); };
export const factsOrAliasesMayMatch: Member<'factsOrAliasesMayMatch'> = (brain, sourceId, tokens, aliases) => guarded(() => storeCall({ member: 'factsOrAliasesMayMatch', sourceId }, () => brain.factsOrAliasesMayMatch({ sourceId, slugTokens: [...tokens], aliasNorms: [...aliases] })));
export const readStaleFactEmbeddingCensus: Member<'readStaleFactEmbeddingCensus'> = (brain, query) => guarded(() => storeCall({ member: 'readStaleFactEmbeddingCensus', sourceId: query.sourceId }, () => brain.readStaleFactEmbeddingCensus({ ...query })));
export const listStaleFactEmbeddingBatch: Member<'listStaleFactEmbeddingBatch'> = (brain, query) => guarded(() => storeCall({ member: 'listStaleFactEmbeddingBatch', sourceId: query.sourceId }, () => brain.listStaleFactEmbeddingBatch({ ...query })));
// The store installs a batch in one write, so the backfill's signal is checked before that write and again after it,
// inside a transaction: a direct call opens its own, so a signal that fires while the store writes rolls the batch back
// and throws the signal's own AbortError, as the SQL member's check after its last row does.
export const installFactEmbeddings = async function installFactEmbeddings(this: RustEngine, brain: StoreBrain, install: FactEmbeddingInstall): Promise<{ installed: number }> {
  throwIfRequestAborted();
  if (!this._txScope) return transaction.call(this, brain, tx => tx.installFactEmbeddings(install)) as Promise<{ installed: number }>;
  const { signal, ...query } = install;
  const rows = query.rows.map(row => ({ id: row.id, version: row.version, embedding: row.embedding }));
  signal?.throwIfAborted();
  const installed: { installed: number } = await storeCall({ member: 'installFactEmbeddings', sourceId: query.sourceId }, () => brain.installFactEmbeddings({ ...query, rows }));
  signal?.throwIfAborted();
  return installed;
};
export const linkConversationFact: Member<'linkConversationFact'> = (brain, sourceId, link) => { integer('linkConversationFact', link.factId); return guarded(() => storeCall({ member: 'linkConversationFact', sourceId }, () => brain.linkConversationFact(sourceId, { ...link, from: link.from ?? null }))); };
export const lockPageById: Member<'lockPageById'> = (brain, id) => { integer('lockPageById', id); return guarded(() => storeCall({ member: 'lockPageById' }, () => brain.lockPageById(id))); };
export const maxConversationRowNum: Member<'maxConversationRowNum'> = (brain, sourceId, slug) => guarded(() => storeCall({ member: 'maxConversationRowNum', sourceId }, () => brain.maxConversationRowNum({ sourceId, slug })));
export const moveConversationSourceWindows: Member<'moveConversationSourceWindows'> = (brain, sourceId, slug, moves) => guarded(() => storeCall({ member: 'moveConversationSourceWindows', sourceId }, () => brain.moveConversationSourceWindows({ sourceId, slug, moves: moves.map(move => ({ from: move.from, to: move.to })) })));
export const narrowConversationExpiredCopies: Member<'narrowConversationExpiredCopies'> = (brain, sourceId, slug, facts) => guarded(() => storeCall({ member: 'narrowConversationExpiredCopies', sourceId }, () => brain.narrowConversationExpiredCopies({ sourceId, slug, facts: [...facts] })));
export const placeRelinkedFact: Member<'placeRelinkedFact'> = (brain, sourceId, placement) => { integer('placeRelinkedFact', placement.factId); return guarded(() => storeCall({ member: 'placeRelinkedFact', sourceId }, () => brain.placeRelinkedFact(sourceId, placement))); };
// The scan's date-typed columns: the store sends timestamptz values as ISO text, while PGLite hands a `Date` back.
const SCAN_UNFENCED_FACT_DATES = ['valid_from', 'valid_until', 'expired_at'] as const;
export const scanUnfencedFactRows: Member<'scanUnfencedFactRows'> = (brain, sourceId) => guarded(() => storeCall({ member: 'scanUnfencedFactRows', sourceId }, async () => (await brain.scanUnfencedFactRows({ sourceId })).map((row: UnfencedFactScanRow) => withDates(row, SCAN_UNFENCED_FACT_DATES))));
export const setFactSupersededBy: Member<'setFactSupersededBy'> = (brain, sourceId, id, supersededBy) => { const factRow = factId('setFactSupersededBy', id); return guarded(() => storeCall({ member: 'setFactSupersededBy', sourceId }, () => brain.setFactSupersededBy({ sourceId, id: factRow, supersededBy }))); };
export const stampConversationSourceWindows: Member<'stampConversationSourceWindows'> = (brain, pairs) => { pairs.forEach(pair => integer('stampConversationSourceWindows', pair.id)); return guarded(() => storeCall({ member: 'stampConversationSourceWindows' }, () => brain.stampConversationSourceWindows({ pairs: pairs.map(pair => ({ id: pair.id, w: pair.w ?? null })) }))); };
/** Only the FenceFactCells fields cross, after the explicit target: a caller's patch object can carry other columns (a full row), and those must never reach the store. */
const fenceCells = (c: FenceFactCells): FenceFactCells => ({
  kind: c.kind, visibility: c.visibility, notability: c.notability, context: c.context, validFrom: c.validFrom,
  setValidUntil: c.setValidUntil, validUntil: c.validUntil, expiredAt: c.expiredAt, source: c.source, confidence: c.confidence,
  claimMetric: c.claimMetric, claimValue: c.claimValue, claimUnit: c.claimUnit, claimPeriod: c.claimPeriod,
});
export const updateFenceFactCells: Member<'updateFenceFactCells'> = (brain, sourceId, id, cells) => { const factRow = factId('updateFenceFactCells', id); return guarded(() => storeCall({ member: 'updateFenceFactCells', sourceId }, () => brain.updateFenceFactCells({ sourceId, id: factRow, ...fenceCells(cells) }))); };
export const adoptFactIntoFence: Member<'adoptFactIntoFence'> = (brain, sourceId, id, rowNum, slug, fact) => guarded(() => storeCall({ member: 'adoptFactIntoFence', sourceId }, () => brain.adoptFactIntoFence({ sourceId, id, rowNum, slug, fact })));
export const clearFenceHoldRows: Member<'clearFenceHoldRows'> = (brain, key) => guarded(() => storeCall({ member: 'clearFenceHoldRows', sourceId: key.sourceId }, () => brain.clearFenceHoldRows(key)));
export const moveKeptFactRows: Member<'moveKeptFactRows'> = (brain, sourceId, slug, ids, claimed) => guarded(() => storeCall({ member: 'moveKeptFactRows', sourceId }, () => brain.moveKeptFactRows(sourceId, slug, [...ids], [...claimed])));
export const setRowTrustTier: Member<'setRowTrustTier'> = (brain, table, id, tier, decision) => { integer('setRowTrustTier', id); return guarded(() => storeCall({ member: 'setRowTrustTier' }, () => brain.setRowTrustTier(table, id, tier, decision))); };
export const settleFactsReconcile: Member<'settleFactsReconcile'> = (brain, sourceId, slug, outcome, revision) => guarded(() => storeCall({ member: 'settleFactsReconcile', sourceId }, () => brain.settleFactsReconcile({ sourceId, slug, outcome, revision: revision ?? null, anyRevision: revision === undefined })));
export const lockReconcileRevision: Member<'lockReconcileRevision'> = (brain, sourceId, slug, revision) => guarded(() => storeCall({ member: 'lockReconcileRevision', sourceId }, () => brain.lockReconcileRevision({ sourceId, slug, revision })));
export const selectFactsReconcileDrain: Member<'selectFactsReconcileDrain'> = (brain, sourceId, opts) => guarded(() => storeCall({ member: 'selectFactsReconcileDrain', sourceId }, () => brain.selectFactsReconcileDrain({ sourceId, marker: FACTS_FENCE_BEGIN, settleLimit: FACTLESS_SETTLE_LIMIT, pageLimit: opts.pageLimit ?? FACTS_DRAIN_PAGE_LIMIT })));

// Exact-21 (7.1b): the purge expire, held-move reads and lock members.
// (`lockSourceShared`, the sixth 7.1b member, is served from facts-write-path.ts.)
export const expireFactsOfGonePages: Member<'expireFactsOfGonePages'> = (brain, sourceIds, slugs) => guarded(() => storeCall({ member: 'expireFactsOfGonePages' }, () => brain.expireFactsOfGonePages({ sourceIds: [...sourceIds], slugs: [...slugs] })));
export const heldEntityPageDeleted: Member<'heldEntityPageDeleted'> = (brain, sourceId, slug) => guarded(() => storeCall({ member: 'heldEntityPageDeleted', sourceId }, () => brain.heldEntityPageDeleted({ sourceId, slug })));
export const heldTargetPageLive: Member<'heldTargetPageLive'> = (brain, sourceId, slug) => guarded(() => storeCall({ member: 'heldTargetPageLive', sourceId }, () => brain.heldTargetPageLive({ sourceId, slug })));
export const heldMoveDue: Member<'heldMoveDue'> = (brain, sourceId) => guarded(() => storeCall({ member: 'heldMoveDue', sourceId }, () => brain.heldMoveDue({ sourceId })));
export const lockAgentWritebackSetting: Member<'lockAgentWritebackSetting'> = (brain, key) => guarded(() => storeCall({ member: 'lockAgentWritebackSetting' }, () => brain.lockAgentWritebackSetting(key)));

// Exact-21 (7.2+7.3): the supersede link, withdrawal expiry, Git-effect redaction, repair applies
// and the purged-change-reasons replacement.
export const linkSupersededFact: Member<'linkSupersededFact'> = (brain, oldId, newId) => {
  integer('linkSupersededFact', oldId); integer('linkSupersededFact', newId);
  return guarded(() => storeCall({ member: 'linkSupersededFact' }, () => brain.linkSupersededFact({ oldId, newId })));
};
export const expireFactsByWithdrawal: Member<'expireFactsByWithdrawal'> = (brain, sourceId, visibility, fact, subject) => guarded(() => storeCall({ member: 'expireFactsByWithdrawal', sourceId }, () => brain.expireFactsByWithdrawal({ sourceId, visibility, fact, subject })));
// `data` crosses as the JSON text of the new data ($2::text::jsonb on the SQL arms); the store parses it.
export const setPurgeEffectData: Member<'setPurgeEffectData'> = (brain, effectId, data) => guarded(() => storeCall({ member: 'setPurgeEffectData' }, () => brain.setPurgeEffectData({ effectId, data: JSON.stringify(data) })));
export const expireApprovedFacts: Member<'expireApprovedFacts'> = (brain, sourceId, factIds) => { factIds.forEach(id => integer('expireApprovedFacts', id)); return guarded(() => storeCall({ member: 'expireApprovedFacts', sourceId }, () => brain.expireApprovedFacts({ sourceId, ids: [...factIds] }))); };
export const replaceVersionChangeReasons: Member<'replaceVersionChangeReasons'> = (brain, sourceId, rows, replacement) => guarded(() => storeCall({ member: 'replaceVersionChangeReasons' }, () => brain.replaceVersionChangeReasons({ sourceId, rows: rows.map(row => ({ id: row.id, reason: row.reason })), replacement })));
export const lockApprovedFacts: Member<'lockApprovedFacts'> = (brain, sourceId, factIds) => {
  if (!factIds.length) refuseMember('lockApprovedFacts', 'an empty fact id list');
  factIds.forEach(id => integer('lockApprovedFacts', id));
  // The store's write transaction already serializes writers against the source, so unlike the SQL
  // arms' `FOR UPDATE` this holds no row lock; the addon member validates the ids and answers.
  return guarded(() => storeCall({ member: 'lockApprovedFacts', sourceId }, () => brain.lockApprovedFacts({ sourceId, ids: [...factIds] })));
};


