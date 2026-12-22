/**
 * The process that owns a local PGLite brain and takes work a second process hands it: the brain's lock holder. The CLI's
 * delegates ask here before they send work to a resident owner.
 */
import { inspectLockHolder, type LockHolderInfo } from '../pglite-lock.ts';
import { probeLivePgliteHolder } from '../bootstrap/uninstall.ts';
import { inspectPgliteDatabasePath } from '../pglite-path-inspect.ts';
import { persistenceSocketPathForConfig } from './ipc.ts';

interface LocalBrainConfig { engine?: string; database_path?: string; database_url?: string }

/** The data directory of a PGLite brain, or null for Postgres, a URL, or no usable path. */
export function localBrainDir(config: LocalBrainConfig | null | undefined): string | null {
  if (config?.engine !== 'pglite' || typeof config.database_path !== 'string' || config.database_url) return null;
  const trimmed = config.database_path.trim();
  return trimmed && inspectPgliteDatabasePath(trimmed) === null ? trimmed : null;
}

export interface ResidentOwner {
  databasePath: string;
  socketPath: string | null;
  holder: LockHolderInfo;
  /** Reads the holder again (the owner-startup wait in local-client.ts re-checks it is still the same serve). */
  inspect: () => LockHolderInfo;
}

/** The resident owner that takes persistence work for `config`, or null when nothing holds the brain and the caller keeps the engine path. */
export async function persistenceResidentOwner(config: LocalBrainConfig | null | undefined): Promise<ResidentOwner | null> {
  const databasePath = localBrainDir(config);
  if (!databasePath) return null;
  const inspect = () => inspectLockHolder(databasePath);
  const holder = inspect();
  if (!holder.held) return null;
  const socketPath = persistenceSocketPathForConfig({ ...config, database_path: databasePath } as Parameters<typeof persistenceSocketPathForConfig>[0]);
  return { databasePath, socketPath, holder, inspect };
}

/** The live `gbrain serve` that takes a delegated sync or sweep over its hook socket, or null when the caller keeps the engine path. */
export function hookServeOwner(dataDir: string): { pid: number; serve: true } | null {
  if (typeof dataDir !== 'string' || inspectPgliteDatabasePath(dataDir) !== null) return null;
  const holder = probeLivePgliteHolder(dataDir.trim());
  return holder?.serve ? { pid: holder.pid, serve: true } : null;
}

/**
 * True while the serve that took a delegated sync or sweep still holds the brain, for the re-checks after a lost
 * acknowledgment and between status polls. A false answer lets the caller run the work itself.
 */
export function hookServeStillHolds(dataDir: string): boolean {
  if (typeof dataDir !== 'string' || inspectPgliteDatabasePath(dataDir) !== null) return false;
  return probeLivePgliteHolder(dataDir.trim())?.serve === true;
}
