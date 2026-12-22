/**
 * The one check `acquireLock` (src/core/pglite-lock.ts) runs on a persistent datastore once it holds the kernel lock and
 * before it creates the data dir or any metadata. A throw releases the lock and reaches the caller. Doctor installs it so
 * a datastore that went missing while it waited for the lock is refused instead of built empty
 * (src/commands/doctor/missing-brain.ts). One slot, not a registry: only one doctor runs per process.
 */
export type PgliteCreateGuard = (canonicalDataDir: string) => void;

let installed: PgliteCreateGuard | null = null;

/** Install the guard for the rest of this run; the returned function removes it (and only it). */
export function installPgliteCreateGuard(guard: PgliteCreateGuard): () => void {
  installed = guard;
  return () => { if (installed === guard) installed = null; };
}

/** Called by `acquireLock` under the held lock, before anything is created. */
export function runPgliteCreateGuard(canonicalDataDir: string): void {
  installed?.(canonicalDataDir);
}

/** The CLI's process-wide check for every command (#12353), separate from the per-run slot above. Embedders and direct engine users install none. */
export type PgliteLockStage = false | true | 'taking-over' | 'opening';
type ProcessPgliteCreateGuard = (canonicalDataDir: string, stage: PgliteLockStage, writtenPath: string) => Promise<void>;
let processGuard: ProcessPgliteCreateGuard | null = null;

export function setProcessPgliteCreateGuard(guard: ProcessPgliteCreateGuard | null): void {
  processGuard = guard;
}

/**
 * Called by `acquireLock` before it waits (`false`), again once it holds the datastore's kernel lock (`true`), and once more as it
 * takes over a dead owner's older lock folder; and by the engine right before PGlite opens the folder ('opening'), on a reconnect
 * too, which keeps its lock. `writtenPath` is the path the caller was given, before links in it were followed.
 */
export async function runProcessPgliteCreateGuard(canonicalDataDir: string, stage: PgliteLockStage, writtenPath: string): Promise<void> {
  await processGuard?.(canonicalDataDir, stage, writtenPath);
}
