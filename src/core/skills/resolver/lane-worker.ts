/**
 * Thin wrapper over @gskills/core/lane-worker preserving gbrain's compiled
 * binary worker path (/$bunfs/root/ and ~BUN) and zero-arg start/status API.
 */
import type { Worker } from 'node:worker_threads';
import {
  laneWorkerFailed as coreLaneWorkerFailed,
  laneWorkerReady as coreLaneWorkerReady,
  startLaneWorker as coreStartLaneWorker,
} from '@gskills/core/lane-worker';

export const WORKER_SRC_PATH = 'core/skills/resolver/hook-worker.ts';

export const workerEntry = (): URL | string =>
  /[\\/](\$bunfs|~BUN)[\\/]/.test(import.meta.url)
    ? Bun.main.replace(/[^\\/]*$/, '') + WORKER_SRC_PATH
    : new URL('./hook-worker.ts', import.meta.url);

let lastWorker: Worker | null = null;

export function startLaneWorker(env: NodeJS.ProcessEnv = process.env): Worker | null {
  lastWorker = coreStartLaneWorker(workerEntry(), env);
  return lastWorker;
}

export const laneWorkerFailed = (): boolean => (lastWorker ? coreLaneWorkerFailed(lastWorker) : false);

export const laneWorkerReady = (): Promise<boolean> => (lastWorker ? coreLaneWorkerReady(lastWorker) : Promise.resolve(false));
