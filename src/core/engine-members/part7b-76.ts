/** Part 7b (7.6 write journal and its prerequisites): the BrainEngine members this area adds. */
import type { WriteRequest } from '../persistence/model.ts';

export type HorizonBasis = 'stated' | 'stated_relative' | 'owner';
/** A take's stored horizon with the take's claim now; `set_at` is an ISO 8601 UTC string. */
export interface TakeHorizonRow { take_id: number; horizon_date: string; basis: HorizonBasis; set_at: string; claim_sha256: string; claim: string }
/** A take on a live page with its horizon, if any: the rows `gbrain takes horizon scan` reads. */
export interface HorizonScanRow { id: number; claim: string; since_date: string | null; basis: HorizonBasis | null; claim_sha256: string | null; horizon_date: string | null }
/** The forecast journal's prediction filter: a null list or text is no filter. */
export interface PredictionQuery {
  sourceIds: readonly string[] | null; holders: readonly string[] | null; about: string | null; since: string | null; until: string | null;
  /** Hide takes on pages the current caller may not read, and owner-only takes from a non-owner (forecast-journal.ts `excludePrivate`). */
  excludePrivate?: boolean;
}
export interface PredictionRow {
  id: number | string; source_id: string; page_slug: string; row_num: number; claim: string; kind: string; holder: string; weight: number | string | null;
  since_date: string | null; resolved_quality: string | null; resolved_at: string | Date | null; resolved_by: string | null; resolved_source: string | null;
}
export interface PredictionLedgerEvent { source_id: string; slug: string; event_type: string; subject_key: string | null; at: string | Date }
export interface TakeGradeRow { take_id: number | string; verdict: string; confidence: number | string; applied: boolean; judge_model_id: string; prompt_version: string; graded_at: string | Date }
export interface DreamDeferralReceipt { state: string; error_code: string | null; error_message: string | null }

export interface Part7b76Members {
  /** Take `takeId`'s claim, or null when no take has that id. */
  readTakeClaim(takeId: number): Promise<string | null>;
  /** Set or replace take `takeId`'s horizon, stamped now. A take that does not exist refuses (take_horizons_take_id_fkey). */
  upsertTakeHorizon(h: { takeId: number; claimSha256: string; horizonDate: string; basis: HorizonBasis }): Promise<void>;
  /** Remove take `takeId`'s horizon; true when it had one. */
  deleteTakeHorizon(takeId: number): Promise<boolean>;
  /** The horizons of takes `takeIds` (null: of every take), each with its take's claim now. */
  listTakeHorizons(takeIds: readonly number[] | null): Promise<TakeHorizonRow[]>;
  /** Every take on a live page (of source `sourceId`, or of every source), by take id, with its horizon if it has one. */
  listHorizonScanRows(sourceId: string | null): Promise<HorizonScanRow[]>;
  /** The forecast journal's active non-fact takes on live pages, by source, slug and row. */
  readForecastPredictions(q: PredictionQuery): Promise<PredictionRow[]>;
  /** The belief-ledger events that time a prediction, over each listed page's open lifetime, by event id. */
  readPredictionLedgerEvents(sourceIds: readonly string[], slugs: readonly string[]): Promise<PredictionLedgerEvent[]>;
  /** The newest grade of each of `takeIds` that has one. */
  readLatestTakeGrades(takeIds: readonly number[]): Promise<TakeGradeRow[]>;
  /** The state and recorded error of the request with journal id `receiptId`, or null. */
  readDreamDeferralReceipt(receiptId: string): Promise<DreamDeferralReceipt | null>;
  /** The queued, running, recovering or committed requests on the page after `sequence`, oldest first. */
  listLaterPersistenceRequests(sourceId: string, incarnation: string, slug: string, sequence: number | string): Promise<WriteRequest[]>;
  /** The committed put_page rows of `requestIds` in the source and incarnation, newest first. */
  listCommittedOutputRequests(requestIds: string[], sourceId: string, incarnation: string): Promise<Array<{ request: WriteRequest }>>;
}
