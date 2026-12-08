/**
 * Second bun build --compile entrypoint for gbrain's skill-resolver hook worker.
 * Kept free of bundledSource so the hook-worker module graph never reaches build/index.
 */
import { startHookWorker } from '@gskills/core/hook-worker';

export type { LaneWorkerData, LaneWorkerPins, LaneWorkerTurn } from '@gskills/core/hook-worker';

await startHookWorker({});
