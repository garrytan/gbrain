/** What the local configuration says about where a secret may not go, and where backups may. Never sends a path anywhere. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isThinClient, loadConfig, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { createStorage, prefixedStorage, type StorageConfig } from '../storage.ts';
import { describeStorage, type StoreTarget } from './bundle.ts';
import type { CustodyDirs } from './change.ts';
import { isInside, nativePath, resolveReal, type DestinationRules } from './destination.ts';
import { custodyError, invalid } from './errors.ts';
import { readState, storeStatus } from './state.ts';

export type OpenEngine = () => Promise<BrainEngine>;

/** `config: null` with `known: false` means that settings exist and can't be read, so nothing that they say may be assumed. */
function settings(): { config: GBrainConfig | null; known: boolean } {
  try { return { config: loadConfig(), known: true }; } catch { return { config: null, known: false }; } // silent-read-ok: every caller treats unknown settings as unsafe or says so
}

/** Every gbrain folder that a key may neither go into nor be read from. The usual one counts too when GBRAIN_HOME names another. */
export function gbrainFolders(dirs: CustodyDirs, config: GBrainConfig | null = settings().config): string[] {
  const storage = config?.storage as StorageConfig | undefined;
  return [dirs.home, dirs.custody, dirs.creds, nativePath('~/.gbrain'), ...(storage?.backend === 'local' && storage.localPath ? [storage.localPath] : [])];
}
export function refuseKeyInGbrain(dirs: CustodyDirs, path: string): void {
  const real = resolveReal(path);
  if (gbrainFolders(dirs).some(folder => isInside(real, folder))) throw invalid('That recovery key file is inside a gbrain folder, where a backup could copy it. It was not read.', { reason: 'key_in_gbrain_folder', next: 'Move it out first, to a private folder outside gbrain, and use it from there.', detail: { field: 'recovery_key_file' } });
}

/** Every registered source folder, archived ones too: from the database, or from the gbrain server that holds it. */
export async function sourcePaths(config: GBrainConfig | null, open: OpenEngine | null): Promise<string[] | null> {
  if (!config || isThinClient(config) || (!config.database_url && !config.database_path)) return [];
  try {
    const { resolveBrainId } = await import('../brain-resolver.ts');
    const { getCliOptions } = await import('../cli-options.ts');
    const { loadMounts } = await import('../brain-registry.ts');
    const { maybeDelegateLocalAdministration, persistenceConfigForBrain } = await import('../persistence/local-client.ts');
    const brain = resolveBrainId(getCliOptions().brain, process.cwd());
    const chosen = persistenceConfigForBrain(config, brain, brain === 'host' ? [] : loadMounts());
    if (chosen) {
      const asked = await maybeDelegateLocalAdministration('source_paths', {}, chosen);
      if (asked.handled) {
        const { paths } = asked.result as { paths?: unknown };
        return Array.isArray(paths) && paths.every(path => typeof path === 'string') ? paths : null;
      }
    }
    if (!open) return null;
    const engine = await open();
    try { return await (await import('../sources-load.ts')).loadSourcePaths(engine); } finally { await engine.disconnect(); }
  } catch { return null; } // silent-read-ok: null means unknown, and every caller then refuses the destination or says so
}

/** Whether a file is inside a folder that gbrain imports as pages. False when the folders cannot be read. */
export async function inSourceFolder(path: string, open: OpenEngine | null): Promise<boolean> {
  return ((await sourcePaths(settings().config, open)) ?? []).some(folder => isInside(resolveReal(path), resolveReal(folder)));
}

/** Folders that the local install manages and the ordinary backup copies in clear. */
function managedPaths(home: string): string[] {
  const root = dirname(home);
  const receipt = join(home, 'agent-install', 'receipt.json');
  if (!existsSync(receipt)) return [];
  try {
    const paths = (JSON.parse(readFileSync(receipt, 'utf8')) as { managed_paths?: unknown }).managed_paths;
    return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string').map(path => join(root, path)) : [];
  } catch { return [root]; }
}

export async function destinationRules(dirs: CustodyDirs, open: OpenEngine | null, allow: { git: boolean; unchecked: boolean }): Promise<DestinationRules> {
  const { config, known } = settings();
  const sources = known ? await sourcePaths(config, open) : null;
  let keyFiles: string[] = [];
  if (storeStatus(dirs) === 'present') try { const state = readState(dirs); keyFiles = [state.machine_key.path, ...state.recovery.known_key_files.map(file => file.path)]; } catch { /* silent-read-ok: the command itself reports a damaged store */ }
  return {
    gbrainHome: dirs.home, keyFiles, reserved: [...managedPaths(dirs.home), ...gbrainFolders(dirs, config), ...(sources ?? [])],
    sourcesKnown: sources !== null, allowGit: allow.git, allowUnchecked: allow.unchecked,
  };
}

/** The storage the owner configured, or null. A local folder or an address on this machine never counts as off the machine. */
export async function configuredTarget(): Promise<StoreTarget | null> {
  const { config: all, known } = settings();
  if (!known) throw custodyError('custody_storage_error', 'The settings in config.json cannot be read, so gbrain does not know which storage to use.', { reason: 'settings_unreadable', next: 'Run gbrain doctor to see what is wrong with that file.', detail: { step: 'settings' } });
  const config = all?.storage as (StorageConfig & { prefix?: string }) | undefined;
  if (!config) return null;
  const { prefix, ...rest } = config;
  const place = describeStorage(rest);
  return { storage: prefixedStorage(await createStorage({ ...rest, privateMode: true }), prefix), destination: prefix ? `${place.destination}/${prefix}` : place.destination, remote: place.remote };
}
export const storageConfigured = (): boolean => Boolean(settings().config?.storage);
