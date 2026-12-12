/**
 * Part 8 (8.5): the Rust store adapters for the members in engine-members/part8-85.ts (trust tiers, beliefs,
 * contradictions, the decide store and withdrawals). Export only BrainEngine members from this file (index.ts spreads
 * the whole module).
 */
import type { BrainEngine } from '../../engine.ts';
import type { BeliefCoverageRow, BeliefNewestEventRow } from '../../engine-sql/belief-ledger.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const mintBeliefLifetime: Member<'mintBeliefLifetime'> = (brain, mint) =>
  storeCall({ member: 'mintBeliefLifetime', sourceId: mint.sourceId }, () => brain.mintBeliefLifetime(mint));

export const countBeliefBaselineSlugs: Member<'countBeliefBaselineSlugs'> = (brain, sourceId, runId) =>
  storeCall({ member: 'countBeliefBaselineSlugs', sourceId }, () => brain.countBeliefBaselineSlugs(sourceId, runId));

export const hasBeliefBaseline: Member<'hasBeliefBaseline'> = (brain, sourceId, slug, runId) =>
  storeCall({ member: 'hasBeliefBaseline', sourceId }, () => brain.hasBeliefBaseline(sourceId, slug, runId));

export const insertBeliefRedaction: Member<'insertBeliefRedaction'> = (brain, row) =>
  storeCall({ member: 'insertBeliefRedaction', sourceId: row.sourceId }, () => brain.insertBeliefRedaction(row));

export const listBeliefBaselinePending: Member<'listBeliefBaselinePending'> = (brain, sourceId, runId, after, skip, limit) =>
  storeCall({ member: 'listBeliefBaselinePending', sourceId }, () => brain.listBeliefBaselinePending({ sourceId, runId, after, skip: [...skip], limit }));

export const listBeliefDriftCandidates: Member<'listBeliefDriftCandidates'> = (brain, sourceId, incarnation) =>
  storeCall({ member: 'listBeliefDriftCandidates', sourceId }, () => brain.listBeliefDriftCandidates(sourceId, incarnation));

// The store's recorded_at carries microseconds; PGLite returns a Date, which the engine-sql member turns to ISO milliseconds.
export const readLatestBeliefCoverage: Member<'readLatestBeliefCoverage'> = async (brain, sourceId) => {
  const row = await storeCall({ member: 'readLatestBeliefCoverage', sourceId }, () => brain.readLatestBeliefCoverage(sourceId)) as BeliefCoverageRow | null;
  return row ? { ...row, recorded_at: new Date(row.recorded_at).toISOString(), id: Number(row.id) } : null;
};

export const readMovedBeliefLifetimes: Member<'readMovedBeliefLifetimes'> = (brain, pageIds) =>
  storeCall({ member: 'readMovedBeliefLifetimes' }, () => brain.readMovedBeliefLifetimes([...pageIds]));

// The store's recorded_at carries microseconds; PGLite returns a Date, which the engine-sql member turns to ISO milliseconds.
export const readNewestBeliefEvent: Member<'readNewestBeliefEvent'> = async (brain, sourceId, incarnation, slug) => {
  const row = await storeCall({ member: 'readNewestBeliefEvent', sourceId }, () => brain.readNewestBeliefEvent(sourceId, incarnation, slug)) as BeliefNewestEventRow | null;
  return row ? { ...row, recorded_at: new Date(row.recorded_at).toISOString(), id: Number(row.id) } : null;
};

export const releaseBeliefRedactions: Member<'releaseBeliefRedactions'> = (brain, ids, publicationId, releasedHash) =>
  storeCall({ member: 'releaseBeliefRedactions' }, () => brain.releaseBeliefRedactions({ ids: [...ids], publicationId, releasedHash }));

export const renameBeliefLifetime: Member<'renameBeliefLifetime'> = (brain, lifetime, slug, pageId) =>
  storeCall({ member: 'renameBeliefLifetime' }, () => brain.renameBeliefLifetime({ lifetime, slug, pageId }));
