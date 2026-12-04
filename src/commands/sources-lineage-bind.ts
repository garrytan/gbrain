import type { BrainEngine } from '../core/engine.ts';
import { MinionQueue } from '../core/minions/queue.ts';
import { currentSubmissionAuthority } from '../core/minions/submission-authority.ts';
import { FILESYSTEM_LINEAGE_JOB, filesystemLineageJobData } from '../core/minions/handlers/filesystem-lineage-bind.ts';
import { FILESYSTEM_LINEAGE_OP, filesystemLineageSummary, type FilesystemLineageProgress } from '../core/persistence/filesystem-lineage-binding.ts';
import { readFilesystemLineageManifest, LineageCaptureError } from '../core/persistence/filesystem-lineage-capture.ts';

/** gbrain sources bind-lineage <id> --capture-root <private-dir> --expect-manifest <sha256> [--max-rows 100] [--status] */
export async function runSourcesLineageBind(engine: BrainEngine, args: string[]): Promise<void> {
  if (!args.length || args.includes('--help')) {
    console.log('Usage: gbrain sources bind-lineage <id> --capture-root <private-dir> --expect-manifest <sha256> [--max-rows 100] [--status]');
    console.log('Queues root-operator-only background binding from the immutable stopped capture after services resume. Unproven rows remain held; no models or projections run.');
    return;
  }
  try {
    const authority = currentSubmissionAuthority();
    if (authority && authority.kind !== 'application') throw new LineageCaptureError('lineage_requires_local_operator');
    const sourceId = args[0];
    let captureRoot: string | undefined, manifestSha256: string | undefined, maxRows = 100, status = false;
    for (let index = 1; index < args.length; index++) {
      const flag = args[index];
      if (flag === '--capture-root') captureRoot = args[++index];
      else if (flag === '--expect-manifest') manifestSha256 = args[++index];
      else if (flag === '--max-rows') maxRows = Number(args[++index]);
      else if (flag === '--status') status = true;
      else throw new LineageCaptureError('lineage_usage_invalid');
    }
    const [source] = await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
    if (!source) throw new LineageCaptureError('lineage_source_unavailable');
    const data = filesystemLineageJobData({ sourceId, incarnation: source.incarnation, captureRoot, manifestSha256, maxRows });
    const manifest = await readFilesystemLineageManifest(data.captureRoot, data.manifestSha256);
    if (manifest.source_id !== data.sourceId) throw new LineageCaptureError('capture_source_mismatch');
    if (status) {
      const [row] = await engine.executeRaw<{ record: FilesystemLineageProgress }>('SELECT completed_keys->0 AS record FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [FILESYSTEM_LINEAGE_OP, `${data.sourceId}:${data.incarnation}:${data.manifestSha256}`]);
      console.log(JSON.stringify(row ? filesystemLineageSummary(row.record) : { source_id: data.sourceId, phase: 'not_started' }));
      return;
    }
    const queue = new MinionQueue(engine);
    const job = await queue.add(FILESYSTEM_LINEAGE_JOB, { ...data }, { maxPending: 1 }, { allowProtectedSubmit: true });
    console.log(JSON.stringify({ source_id: data.sourceId, job_id: job.id, coalesced: job.coalesced === true, status: job.status }));
  } catch (error) {
    // A filesystem/database exception may contain a private pathname or body. Never print it.
    throw new LineageCaptureError(error instanceof LineageCaptureError ? error.code : 'lineage_capture_or_database_unavailable');
  }
}
