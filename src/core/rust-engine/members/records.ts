/** The takes, files, code edge, salience, health, raw data, eval capture, telemetry, ingest log, dream verdict and session state members. Part of the member-to-family map composed in ../members.ts. */
import type { BrainEngine } from '../../engine.ts';
import type { MemberClass } from '../members.ts';

export const RECORDS_MEMBERS = {
  clearCodeEdgesLeavingChunks: 'code_edges',
  countBrainLivePages: 'health',
  countLivePagesBySource: 'health',
  countChunksBySource: 'health',
  readBrainMaturity: 'health',
  pingStore: 'health',
} as const satisfies Partial<Record<keyof BrainEngine, MemberClass>>;
