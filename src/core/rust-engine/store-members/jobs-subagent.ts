/**
 * The subagent transcript and tool ledger (engine-sql/jobs-subagent.ts), served by the store
 * (rust/docs/store/jobs-subagent.md). JSON columns go over as JSON text and come back as values; timestamps cross the
 * binding as ISO strings and come back as `Date`s, as PGLite returns them.
 */
import type { SubagentRetainedPutPage } from '../../engine-sql/jobs-subagent.ts';
import { withDates } from '../store-codec.ts';
import { storeCall, type StoreMember } from './common.ts';

const call = <T>(member: string, run: () => Promise<T>): Promise<T> => storeCall({ member }, run);

export const summarizeSubagentToolExecutions: StoreMember<[jobIds: readonly number[], spec: { toolName: string; status: string }], { count: number; output_bytes: number }> =
  (brain, jobIds, spec) => call('summarizeSubagentToolExecutions', () => brain.summarizeSubagentToolExecutions([...jobIds], spec.toolName, spec.status));

export const listSubagentPutPageSlugs: StoreMember<[jobIds: readonly number[]], Array<string | null>> = (brain, jobIds) =>
  call('listSubagentPutPageSlugs', () => brain.listSubagentPutPageSlugs([...jobIds]));

export const listSubagentPutPageWrites: StoreMember<[jobIds: readonly number[]], Array<{ job_id: number; slug: string | null; started_at: Date }>> = async (brain, jobIds) =>
  (await call('listSubagentPutPageWrites', () => brain.listSubagentPutPageWrites([...jobIds])) as Array<{ job_id: number; slug: string | null; started_at: Date }>)
    .map(r => withDates(r, ['started_at']));

export const listSubagentRetainedPutPages: StoreMember<[jobIds: readonly number[]], SubagentRetainedPutPage[]> = async (brain, jobIds) =>
  (await call('listSubagentRetainedPutPages', () => brain.listSubagentRetainedPutPages([...jobIds])) as SubagentRetainedPutPage[])
    .map(r => withDates(r, ['started_at']));

export const listSubagentStagedPages: StoreMember<[jobId: number], Array<{ slug: string | null; content: string | null }>> = (brain, jobId) =>
  call('listSubagentStagedPages', () => brain.listSubagentStagedPages(jobId));

export const listSubagentTimelineAppendCalls: StoreMember<[jobIds: readonly number[], sourceId: string], Array<{ request_id: string; slug: string; input: unknown }>> =
  (brain, jobIds, sourceId) => call('listSubagentTimelineAppendCalls', () => brain.listSubagentTimelineAppendCalls([...jobIds], sourceId));
