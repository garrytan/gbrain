import type { BrainEngine } from '../../engine.ts';
import type { MinionHandler } from '../types.ts';
import { bindFilesystemLineage, filesystemLineageSummary } from '../../persistence/filesystem-lineage-binding.ts';
import { assertLineageHash, LineageCaptureError } from '../../persistence/filesystem-lineage-capture.ts';

export const FILESYSTEM_LINEAGE_JOB = 'filesystem-lineage-bind';
export interface FilesystemLineageJobData {
  sourceId: string; incarnation: string; captureRoot: string; manifestSha256: string; maxRows: number;
}
export function filesystemLineageJobData(data: Record<string, unknown>): FilesystemLineageJobData {
  if (typeof data.sourceId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,31}$/.test(data.sourceId) || typeof data.incarnation !== 'string' || !/^[a-f0-9-]{36}$/.test(data.incarnation) || typeof data.captureRoot !== 'string' || !data.captureRoot.startsWith('/') || !Number.isSafeInteger(data.maxRows) || Number(data.maxRows) < 1 || Number(data.maxRows) > 1000) throw new LineageCaptureError('lineage_job_invalid');
  assertLineageHash(data.manifestSha256);
  return { sourceId: data.sourceId, incarnation: data.incarnation, captureRoot: data.captureRoot, manifestSha256: data.manifestSha256, maxRows: Number(data.maxRows) };
}
/** Register as PROTECTED, local-operator only, without model gateway refresh. */
export function makeFilesystemLineageBindHandler(engine: BrainEngine): MinionHandler {
  return async job => {
    if (job.submission_authority?.kind !== 'application') throw new LineageCaptureError('lineage_requires_local_operator');
    const input = filesystemLineageJobData(job.data);
    try {
      while (true) {
        job.signal.throwIfAborted();
        const progress = await bindFilesystemLineage(engine, { ...input, signal: job.signal });
        const summary = filesystemLineageSummary(progress);
        await job.updateProgress(summary);
        if (progress.blocked || progress.phase === 'complete') return summary;
      }
    } catch (error) {
      if (job.signal.aborted) throw new LineageCaptureError('lineage_cancelled');
      throw new LineageCaptureError(error instanceof LineageCaptureError ? error.code : 'lineage_capture_or_database_unavailable');
    }
  };
}
