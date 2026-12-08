/** The Minion queue, queue health, spend ledger and job table members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const JOBS_MEMBERS = {
  issueOauthTokens: 'minion_queue',
  countPendingWakeForgets: 'minion_queue',
  listWakeWatches: 'minion_queue',
  deleteOauthRefreshToken: 'minion_queue',
  readOauthRefreshTokenForUpdate: 'minion_queue',
  oauthClientHoldsAuthorization: 'minion_queue',
  setOauthClientReadSharedRevision: 'minion_queue',
  softDeleteOauthClient: 'minion_queue',
  readOauthClientForUpdate: 'minion_queue',
  listOauthClients: 'minion_queue',
  readSourceArchivedForShare: 'minion_queue',
  deleteOauthCode: 'minion_queue',
  readOauthCodeForUpdate: 'minion_queue',
  insertOauthCode: 'minion_queue',
  readMcpLifetimeUsage: 'telemetry',
  readSharedSourceRows: 'access_control',
  recordSearchTelemetry: 'telemetry',
  readSearchStats: 'telemetry',
  applyRetrievalRatings: 'telemetry',
  readRetrievalEvent: 'telemetry',
  insertRetrievalEvents: 'telemetry',
  countOauthAccessTokens: 'minion_queue',
  takePageEmbeddingLease: 'minion_queue',
  renewPageEmbeddingLease: 'minion_queue',
  releasePageEmbeddingLease: 'minion_queue',
  readOauthClient: 'minion_queue',
  readScopeSourceConfigs: 'minion_queue',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
