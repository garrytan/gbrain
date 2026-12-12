/** The part 7b members (engine-members/part7b-*.ts). Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const PART7B_MEMBERS = {
  // part7b-71a
  // part7b-71b
  // part7b-72
  // part7b-7375
  // part7b-74
  // part7b-76
  readTakeClaim: 'implemented',
  listTakeHorizons: 'implemented',
  listHorizonScanRows: 'implemented',
  readForecastPredictions: 'implemented',
  readPredictionLedgerEvents: 'implemented',
  readLatestTakeGrades: 'implemented',
  readDreamDeferralReceipt: 'implemented',
  listLaterPersistenceRequests: 'implemented',
  listCommittedOutputRequests: 'implemented',
  upsertTakeHorizon: 'implemented',
  deleteTakeHorizon: 'implemented',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
