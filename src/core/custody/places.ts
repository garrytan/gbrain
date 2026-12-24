/** What the local configuration says about where a secret may not go, and where backups may. Never sends a path anywhere. */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isThinClient, loadConfig, type GBrainConfig } from '../config.ts';
import type { BrainEngine } from '../engine.ts';
import { createStorage, prefixedStorage, type StorageConfig } from '../storage.ts';
import { describeStorage, whereIs, type StoreTarget } from './bundle.ts';
import type { CustodyDirs } from './change.ts';
import { isInside, nativePath, resolveReal, type DestinationRules } from './destination.ts';
import { custodyError, invalid } from './errors.ts';
import { machineKeyFolder } from './keys.ts';
import type { ReservedPlaces } from './native.ts';
import { readState, storeStatus } from './state.ts';
import type { CustodyState } from './types.ts';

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

/** The same, for the settings of this home. Null when gbrain can't tell. */
export async function knownSources(open: OpenEngine | null): Promise<string[] | null> {
  const { config, known } = settings();
  return known ? sourcePaths(config, open) : null;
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
    gbrainHome: dirs.home, stores: [dirs.custody, dirs.creds], keyFiles, reserved: [...managedPaths(dirs.home), ...gbrainFolders(dirs, config), ...(sources ?? [])],
    sourcesKnown: sources !== null, allowGit: allow.git, allowUnchecked: allow.unchecked,
  };
}

function knownSettings(why: string): GBrainConfig | null {
  const { config, known } = settings();
  if (!known) throw custodyError('custody_storage_error', `The settings in config.json cannot be read, so gbrain does not know ${why}.`, { reason: 'settings_unreadable', next: 'Run gbrain doctor to see what is wrong with that file.', detail: { step: 'settings' } });
  return config;
}

/** Where a file for programs may not be. Unknown settings could name a storage folder, so they stop the check. */
export function reservedPlaces(dirs: CustodyDirs, state: CustodyState, sources: readonly string[]): ReservedPlaces {
  return {
    folders: [machineKeyFolder(), ...managedPaths(dirs.home), ...gbrainFolders(dirs, knownSettings('where a native file may not be')), ...sources].map(resolveReal),
    files: [state.machine_key.path, ...state.recovery.known_key_files.map(file => file.path)],
  };
}

/** The same for a look at what is stored. Null when the settings can't be read: then no native file counts as usable, and everything else can still be seen. */
export function reservedIfKnown(dirs: CustodyDirs, state: CustodyState, sources: readonly string[]): ReservedPlaces | null {
  return settings().known ? reservedPlaces(dirs, state, sources) : null;
}

const configuredStorage = (config: GBrainConfig | null) => config?.storage as (StorageConfig & { prefix?: string }) | undefined;
/**
 * Without an address in the settings, the S3 client takes one from the environment or from an AWS profile, and can put the
 * bucket in front of it, which may lead somewhere else. A link that it signs names the final one, and signing asks nobody.
 */
async function addressOf(config: StorageConfig): Promise<string | undefined> {
  return config.backend !== 's3' || config.endpoint ? config.endpoint : new URL(await (await createStorage(config)).getUrl('gbrain-custody')).origin;
}
async function placeOf({ prefix, ...rest }: StorageConfig & { prefix?: string }): Promise<{ destination: string; where: Awaited<ReturnType<typeof whereIs>> }> {
  const config = { ...rest, endpoint: await addressOf(rest) }, { destination, remote } = describeStorage(config);
  return { destination: prefix ? `${destination}/${prefix}` : destination, where: remote ? await whereIs(config) : 'here' };
}
/** Its name only, for a command that just looks. Null without storage, when it is on this machine, and when the settings can't be read: then no backup counts. */
export async function configuredDestination(): Promise<{ destination: string | null; note: string | null }> {
  const config = configuredStorage(settings().config);
  try { const place = config && await placeOf(config); return { destination: place && place.where !== 'here' ? place.destination : null, note: place?.where === 'unknown' ? NOTES.now : null }; } catch { return { destination: null, note: null }; } // silent-read-ok: storage without a place holds no backup
}
const NOTES = {
  now: 'gbrain could not look up just now where the address of the storage leads, so it could not check that your backups are still off this machine. They count here as before. gbrain custody status --require-protected does not count them.',
  unknown: 'gbrain could not look up where the address of the storage leads, so this backup does not count as off this machine. Back up again when the network works.',
  proxy: 'gbrain could not look up where the address of the storage leads. It counts as off this machine because a proxy is set, which does the lookup.',
} as const;

/** The storage the owner configured, or null. A local folder or an address on this machine never counts as off the machine. */
export async function configuredTarget(): Promise<StoreTarget | null> {
  const config = configuredStorage(knownSettings('which storage to use'));
  if (!config) return null;
  const { prefix, ...rest } = config, { destination, where } = await placeOf(config);
  return { storage: prefixedStorage(await createStorage({ ...rest, privateMode: true }), prefix), destination, remote: where === 'away' || where === 'proxy', ...(where === 'unknown' || where === 'proxy' ? { note: NOTES[where] } : {}) };
}
export const storageConfigured = (): boolean => Boolean(settings().config?.storage);
