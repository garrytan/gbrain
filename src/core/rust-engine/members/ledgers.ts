/** The takes and trust tier reads, decide family, code traversal and belief ledger members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const LEDGER_MEMBERS = {
  readLivePageIdBySlug: 'pages',
  findTakeId: 'takes',
  // Decide family, group B: calibration profiles (the eval_capture capability serves the decide family's Z-tag records).
  getLatestCalibrationProfile: 'pages',
  insertCalibrationProfile: 'pages',
  purgeCalibrationProfilesByWave: 'pages',

  // Group D (trust tier reads)
  listCorePageRows: 'pages',
  listTrustScanRows: 'pages',
  countUnscannedTrustRows: 'pages',
  readTrustScanCursor: 'pages',
  writeTrustScanCursor: 'pages',
  listClaimPendingSourceIds: 'pages',
  readTrustScanCeilings: 'pages',
  readBeliefHistoryRows: 'belief_ledger',
  listVisibleBeliefLifetimes: 'belief_ledger',
  // belief ledger writes (engine-sql/belief-ledger.ts): the append guards and insert, the commit marks and the page lifetimes
  readBeliefTombstones: 'belief_ledger',
  readLegacyClaimFingerprints: 'belief_ledger',
  insertBeliefEvents: 'belief_ledger',
  markBeliefCommits: 'belief_ledger',
  readOpenBeliefLifetimes: 'belief_ledger',
  endBeliefLifetime: 'belief_ledger',
  readBeliefStateRows: 'belief_ledger',
  readBeliefFactsById: 'belief_ledger',
  bumpSourcePurgeEpoch: 'pages',
  hasBeliefEvents: 'belief_ledger',
  listVersionTrustTiers: 'pages',
  listPageRefsByIds: 'pages',
  listPageTrustTiersByKey: 'pages',
  lockLivePagesByKey: 'pages',
  listValidTimeIdentities: 'pages',
  pickValidTimeEdition: 'pages',
  listAmendmentsNotApplied: 'links',
  readPageVersionEdition: 'pages',
  readCursorEdition: 'pages',
  pageAwaitsRederive: 'pages',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
