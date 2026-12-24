/**
 * What a stored credential is good for right now. The command line, MCP and the SDK all ask here, and no answer holds a
 * value: the encrypted file is opened for its description only.
 */
import { configPath } from '../config.ts';
import { computeCredentialReadiness } from '../creds/redact.ts';
import { openVault } from '../creds/vault.ts';
import type { CustodyDirs } from './change.ts';
import type { Descriptor, InvalidReason } from './document.ts';
import { openVersion } from './entries.ts';
import { isCustodyError } from './errors.ts';
import { readNative, repairNative, type ReservedPlaces } from './native.ts';
import { reservedIfKnown, reservedPlaces } from './places.ts';
import { grantedTo, isGranted, type Action, type PolicyView, type Source } from './policy.ts';
import { shellPath } from './shown.ts';
import { currentPath, openStore, readState, storeStatus, type Session } from './state.ts';
import { type CredentialType, type CustodyState, type VersionRecord } from './types.ts';

export type CredentialState = 'ready' | 'missing' | 'invalid' | 'expired' | 'external';
export interface Standing { state: CredentialState; reason: InvalidReason | null; /** The file or folder to repair. */ at: string | null }
export interface Resolved extends Standing { id: string; type: CredentialType; /** Null when this machine's key is missing, so nothing more is known. */ descriptor: Descriptor | null }

const plain = (state: CredentialState): Standing => ({ state, reason: null, at: null });

/** A credential with no native file is `missing`: programs have no other way to it. */
export async function standingOf({ type, path, remote, vault }: Descriptor, reserved: ReservedPlaces | null): Promise<Standing> {
  if (type === 'harness_grant') return plain('external');
  if (type === 'vault_ref') {
    try { const entry = (await openVault().list()).find(item => item.id === vault); return plain(entry ? computeCredentialReadiness(entry, Date.now()) : 'missing'); }
    catch { return { state: 'invalid', reason: 'damaged', at: null }; } // silent-read-ok: a vault that can't be read has no usable sign-in, and gbrain creds says why
  }
  if (path === null) return plain('missing');
  if (!reserved) return { state: 'invalid', reason: 'settings_unreadable', at: configPath() };
  const native = readNative(path, type, remote, reserved);
  if (native.state === 'ready') native.bytes.fill(0);
  return native.state === 'invalid' ? { state: 'invalid', reason: native.reason, at: native.at } : plain(native.state);
}

interface Store { state: CustodyState; session: Session | null }
/** Null when there is no store. Without the machine key only the record can be read. */
async function readStore(dirs: CustodyDirs): Promise<Store | null> {
  if (storeStatus(dirs) === 'absent') return null;
  try { const session = await openStore(dirs); return { state: session.state, session }; }
  catch (error) { if (isCustodyError(error, 'custody_machine_key_missing')) return { state: readState(dirs), session: null }; throw error; }
}

/** The description inside the encrypted file in use, or null when that file can't be trusted. A change that just finished is read once more. */
async function describe(dirs: CustodyDirs, store: Store & { session: Session }, record: VersionRecord): Promise<{ record: VersionRecord; descriptor: Descriptor } | null> {
  let session = store.session, wanted: VersionRecord | undefined = record;
  for (let attempt = 0; wanted && attempt < 3; attempt++) {
    try { return { record: wanted, descriptor: (await openVersion(session, session.machine.identity, wanted, currentPath(dirs, wanted.id))).document.descriptor }; }
    catch (error) {
      if (!isCustodyError(error, 'custody_entry_damaged')) throw error;
      session = await openStore(dirs);
      const now = session.state.credentials.find(entry => entry.id === record.id)?.current;
      if (now && now.sealed_sha256 === wanted.sealed_sha256 && !session.state.applying) return null;
      wanted = now;
    }
  }
  return null;
}

/** Every credential in use that `wanted` lets through, as it stands now. A name that `wanted` refuses, or whose file can't be trusted, isn't there. */
async function resolve(dirs: CustodyDirs, sources: readonly string[], placesOf: typeof reservedIfKnown, wanted: (credential: { id: string; type: CredentialType } & Source) => boolean): Promise<Resolved[]> {
  const store = await readStore(dirs);
  if (!store) return [];
  const reserved = placesOf(dirs, store.state, sources), found: Resolved[] = [];
  for (const { current } of store.state.credentials) {
    if (!store.session) {
      // The record names the type and the file in clear. A reference to something else needs the key before it can be compared.
      const { id, type, described_path: path } = current;
      if (wanted({ id, type, path, remote: null, vault: null, harness: null, grant: null })) found.push({ id, type, state: 'invalid', reason: 'machine_key_missing', at: store.state.machine_key.path, descriptor: null });
      continue;
    }
    const known = await describe(dirs, { state: store.state, session: store.session }, current);
    if (known && wanted(known.descriptor)) found.push({ id: known.descriptor.id, type: known.descriptor.type, ...await standingOf(known.descriptor, reserved), descriptor: known.descriptor });
  }
  return found.sort((a, b) => a.id < b.id ? -1 : 1);
}

/** What the policy grants to this caller for this action. Settings that can't be read stop it, and a program learns nothing. `only` looks at one name. */
export async function resolveGranted(dirs: CustodyDirs, policy: PolicyView, principal: string, action: Action, sources: readonly string[], only: string | null): Promise<Resolved[]> {
  const granted = grantedTo(policy, principal, action).filter(item => only === null || item.id === only);
  return granted.length === 0 ? [] : resolve(dirs, sources, reservedPlaces, credential => granted.some(item => isGranted(item, credential)));
}
/** The same for the owner, who may see all of it. */
export const resolveStored = (dirs: CustodyDirs, sources: readonly string[]): Promise<Resolved[]> => resolve(dirs, sources, reservedIfKnown, () => true);

/** The one safe next step for a credential that isn't ready. */
export function repairOf({ id, type, state, reason, at, descriptor }: Resolved): string {
  if (type === 'vault_ref') return 'Sign in again with gbrain creds.';
  if (state === 'missing') return descriptor?.path ? `Put the file at ${shellPath(descriptor.path)}, for example with gbrain custody get ${id} --out ${shellPath(descriptor.path)}.` : 'It is stored without a native file, so no program can read it. The owner stores it again with --source, and grants that.';
  if (reason === 'machine_key_missing') return 'The machine key is missing. Run gbrain custody doctor.';
  return reason && at ? repairNative(reason, at) : 'Run gbrain custody doctor.';
}

/** Whether a stored credential in use has this name. Only then may a log name it. */
export function isStored(dirs: CustodyDirs, id: string): boolean {
  try { return storeStatus(dirs) !== 'absent' && readState(dirs).credentials.some(entry => entry.id === id); } catch { return false; } // silent-read-ok: a name that can't be looked up is logged as unknown
}
