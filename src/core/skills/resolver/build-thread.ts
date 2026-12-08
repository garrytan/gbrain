/**
 * Thin wrapper over @gskills/core/resolver buildSkillIndexOffThread.
 * Re-enters itself (or the Node bundle gbrain-skill-resolver.mjs) as the worker
 * entrypoint so gbrain's bundledSource adapter is registered inside the worker.
 */
import {
  buildSkillIndexOffThread as coreBuildSkillIndexOffThread,
  startBuildWorker,
  type BuildInput,
  type BuildReceipt,
} from '@gskills/core/resolver';
import { gbrainRuntimeOrThrow } from './errors.ts';
import { gbrainAdapters } from './host.ts';

export async function buildSkillIndexOffThread(
  input: BuildInput,
  opts: { home?: string } = {},
): Promise<BuildReceipt> {
  return coreBuildSkillIndexOffThread(input, {
    runtime: gbrainRuntimeOrThrow({ home: opts.home }),
    workerEntryUrl: new URL(import.meta.url),
  });
}

startBuildWorker(gbrainAdapters());
