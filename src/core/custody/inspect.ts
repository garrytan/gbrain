/** Reading the store for `list`, `status` and the doctor. Takes no lock, needs no recovery key and changes nothing. `storage` is the one that the settings name now: only a backup there counts. */
import { lstatSync } from 'node:fs';
import { keptBundles, notProtected } from './bundle.ts';
import { fileInTheWay, leftAside, type CustodyDirs } from './change.ts';
import { keyFileNotices, keyFileStatus, openVersion, summaryOf, type Notice } from './entries.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { filesHolding } from './keys.ts';
import { isInside, nativePath } from './destination.ts';
import { currentPath, damagedVersions, filesIn, keyFilesPresent, keysOfOldStore, nearlyFull, oldStores, openStore, readSealed, readState, storeStatus, strayFiles, usageOf, versionPath, whyUnprotected, type OldStore, type Session, type StoreUsage } from './state.ts';
import type { ReservedPlaces } from './native.ts';
import { leftovers, type Leftover } from './output.ts';
import { reservedIfKnown } from './places.ts';
import { grantText, policyProblem, readPolicy, unmatched, type PolicyMode } from './policy.ts';
import { leftoverNotice, readableLeft, readableNotice } from './readable.ts';
import { repairOf, resolveStored, standingOf, type Standing } from './resolver.ts';
import { behindNotices, whatIsBehind } from './seal.ts';
import { shellPath } from './shown.ts';
import type { CustodyState, VersionRecord } from './types.ts';

export interface ListRow {
  id: string; type: string | null; state: 'ready' | 'unverified' | 'invalid' | 'missing' | 'expired' | 'external'; reason: string | null; description: string | null; source: string | null;
  live: 'plaintext' | 'missing' | 'none'; sealed: boolean; backup: 'none' | 'stale' | 'exported' | 'uploaded'; protected: boolean; origin: string | null;
}

const liveState = (path: string | null): ListRow['live'] => {
  if (path === null) return 'none';
  try { lstatSync(nativePath(path)); return 'plaintext'; } catch { return 'missing'; }
};

/** `ready` also for a credential that never had a native file: the owner can still get it, and only programs find nothing. */
async function rowOf(dirs: CustodyDirs, state: CustodyState, session: Session | null, record: VersionRecord, waiting: boolean, storage: string | null, reserved: ReservedPlaces | null, behind: ReadonlySet<string>): Promise<ListRow> {
  const path = waiting ? versionPath(dirs, record.version_id) : currentPath(dirs, record.id);
  const summary = summaryOf(state, record, storage), old = !waiting && behind.has(record.id);
  let reason: string | null = null, description: string | null = null, standing: Standing | null = null;
  if (!Buffer.isBuffer(readSealed(dirs, state, record, path))) reason = 'damaged';
  else if (!session) reason = 'machine_key_missing';
  else {
    const descriptor = await openVersion(session, session.machine.identity, record, path).then(opened => opened.document.descriptor, () => null);
    if (!descriptor) reason = 'damaged';
    else { ({ description } = descriptor); if (!waiting && (descriptor.path ?? descriptor.vault ?? descriptor.harness) !== null) standing = await standingOf(descriptor, reserved); }
  }
  return {
    id: record.id, type: record.type, state: reason ? 'invalid' : waiting ? 'unverified' : standing?.state ?? 'ready', reason: reason ?? standing?.reason ?? null, description, source: record.described_path, live: liveState(record.described_path),
    sealed: reason !== 'damaged', backup: old && summary.backup !== 'none' ? 'stale' : summary.backup, protected: summary.protected && reason === null && !old, origin: record.origin.status,
  };
}

/** Works without the machine key, so an owner can still see what is stored. */
async function sessionOrNull(dirs: CustodyDirs): Promise<Session | null> {
  try { return await openStore(dirs); } catch (error) { if (isCustodyError(error, 'custody_machine_key_missing')) return null; throw error; }
}

/** `sources` are the folders that hold pages. A native file in one is never used. */
export async function listCredentials(dirs: CustodyDirs, storage: string | null, sources: readonly string[]): Promise<ListRow[]> {
  if (storeStatus(dirs) === 'absent') return [];
  const session = await sessionOrNull(dirs);
  const state = session?.state ?? readState(dirs);
  const rows: ListRow[] = [], reserved = reservedIfKnown(dirs, state, sources), { behind } = await whatIsBehind(dirs, state, reserved);
  for (const entry of state.credentials) rows.push(await rowOf(dirs, state, session, entry.current, false, storage, reserved, behind));
  for (const id of new Set(state.unverified.map(record => record.id))) rows.push(await rowOf(dirs, state, session, state.unverified.find(record => record.id === id && record.role === 'current') ?? state.unverified.find(record => record.id === id)!, true, storage, reserved, behind));
  for (const stray of strayFiles(dirs, state)) if (stray.reason === 'unknown_copy') rows.push({ id: stray.id, type: null, state: 'invalid', reason: stray.reason, description: null, source: null, live: 'none', sealed: false, backup: 'none', protected: false, origin: null });
  return rows.sort((a, b) => a.id < b.id ? -1 : 1);
}

export async function statusOf(dirs: CustodyDirs, id: string, storage: string | null, sources: readonly string[]): Promise<ListRow & { versions: Array<{ version_id: string; role: string; created_at: string; origin: string; protected: boolean }> }> {
  const state = readState(dirs);
  const row = (await listCredentials(dirs, storage, sources)).find(item => item.id === id);
  if (!row) throw custodyError('custody_not_found', 'No stored credential has that name.');
  const entry = state.credentials.find(item => item.id === id);
  const waiting = state.unverified.filter(record => record.id === id);
  const damaged = damagedVersions(dirs, state);
  // The version in use is a good copy of what it holds, also when the native file is newer.
  return { ...row, versions: [...(entry ? [entry.current, ...entry.previous] : []), ...waiting].map(record => ({ version_id: record.version_id, role: waiting.includes(record) ? 'unverified' : record.role, created_at: record.updated_at, origin: record.origin.status, protected: whyUnprotected(state, record, storage, damaged) === null })) };
}

export interface StoreSummary {
  initialized: boolean; recovery_id: string | null; confirmed: boolean; recovery_key_on_machine: boolean; credentials: number; invalid: number; unprotected: number; unverified: number; blocked: string[];
  last_backup: { at: string; destination: string; state: string } | null; policy_mode: PolicyMode; auto_backup: boolean | null; storage_configured: boolean; store_usage: StoreUsage | null; known_key_files: string[];
  machine_key: { id: string; path: string; state: string } | null; drafts: string[]; pending_bundles: string[]; old_stores: OldStore[]; live_pending: unknown[]; keys_still_needed: unknown[]; managed_inventory: string | null; readable_pending: string | null; /** Everything else that killed commands left. */ leftovers: Leftover[]; notices: Notice[];
}

export async function storeSummary(dirs: CustodyDirs, storage: string | null, storageConfigured: boolean, sources: readonly string[]): Promise<StoreSummary> {
  const { mode: policy_mode } = readPolicy(dirs.creds);
  const pending = keptBundles(dirs).map(item => item.bundle_id);
  if (storeStatus(dirs) === 'absent') {
    return { initialized: false, recovery_id: null, confirmed: false, recovery_key_on_machine: false, credentials: 0, invalid: 0, unprotected: 0, unverified: 0, blocked: [], last_backup: null, policy_mode, auto_backup: null, storage_configured: storageConfigured, store_usage: null, known_key_files: [], machine_key: null, drafts: [], pending_bundles: pending, old_stores: [], live_pending: [], keys_still_needed: [], managed_inventory: null, readable_pending: null, leftovers: await leftovers(dirs), notices: [] };
  }
  const state = readState(dirs);
  const left = readableLeft(dirs);
  const rows = await listCredentials(dirs, storage, sources);
  const notices = await keyFileNotices(state);
  const files = keyFilesPresent(state), behind = await whatIsBehind(dirs, state, reservedIfKnown(dirs, state, sources));
  const last = state.receipts.at(-1);
  const full = nearlyFull(state);
  return {
    initialized: true, recovery_id: state.recovery.recovery_id, confirmed: state.recovery.confirmed_at !== null, recovery_key_on_machine: files.length > 0,
    credentials: state.credentials.length, invalid: rows.filter(row => row.state === 'invalid').length, unprotected: notProtected(dirs, state, storage, behind.behind).length, unverified: new Set(state.unverified.map(record => record.id)).size, blocked: behindNotices(state, behind, storage).flatMap(notice => notice.code === 'custody_seal_blocked' ? notice.ids ?? [] : []),
    last_backup: last ? { at: last.at, destination: last.destination, state: last.state } : null, policy_mode, auto_backup: state.auto_backup, storage_configured: storageConfigured, store_usage: usageOf(state), known_key_files: files,
    machine_key: { id: state.machine_key.id, path: state.machine_key.path, state: await keyFileStatus(state) }, drafts: state.drafts.map(draft => draft.draft_id), pending_bundles: pending, old_stores: oldStores(dirs),
    live_pending: state.live_pending.map(item => ({ id: item.id, version_id: item.version_id, native_file: null, peer_paths: item.peer_paths })), keys_still_needed: state.keys_still_needed, managed_inventory: state.managed_inventory, readable_pending: readableLeft(dirs)?.folder ?? null, leftovers: await leftovers(dirs),
    notices: [
      ...(left ? [readableNotice(left)] : []),
      ...notices, ...behindNotices(state, behind, storage),
      ...(full ? [{ code: 'custody_store_nearly_full', message: `The store has used ${full.percent}% of its ${full.limit} limit. Preview gbrain custody remove for a credential the owner no longer needs.`, detail: full }] : []),
      ...(fileInTheWay(state) ? [{ code: 'custody_entry_damaged', message: `A file that this store did not write is in the way of an unfinished change, so nothing can be stored or backed up: ${shellPath(fileInTheWay(state)!)}. Run gbrain custody doctor.`, detail: { path: fileInTheWay(state) } }] : []),
      ...leftAside(dirs, state).map(({ path, was }) => ({ code: 'custody_entry_damaged', message: asideText(path, was), detail: { path, was } })),
      ...(oldStores(dirs).length ? [{ code: 'custody_old_store', message: 'A store that was moved aside is still here, and no backup holds it. Run gbrain custody doctor.', detail: { names: oldStores(dirs).map(item => item.name) } }] : []),
      ...(pending.length ? [{ code: 'custody_pending_bundle', message: 'A restored backup could not be opened here and is kept unopened.', ids: pending }] : []),
    ],
  };
}

const asideText = (path: string, was: string): string => `An unfinished change moved a file aside that this store did not write: ${shellPath(path)}. It was called ${shellPath(was)}. The next command that writes gives it that name back, if the name is free. Then move it to another private folder, and keep it until you know what it is.`;
export interface Finding { code: string; id: string | null; path: string | null; line: number | null; fix: string; snippet: string | null }

/** Everything an owner should fix, each with one safe step. */
export async function examineStore(dirs: CustodyDirs, storage: string | null, sources: readonly string[]): Promise<Finding[]> {
  const finding = (code: string, fix: string, more: Partial<Finding> = {}): Finding => ({ code, id: null, path: null, line: null, fix, snippet: null, ...more });
  const found: Finding[] = (await leftovers(dirs)).map(item => finding('custody_leftover', leftoverNotice(item).message, { path: item.path }));
  const policy = readPolicy(dirs.creds), wrong = policyProblem(policy);
  if (wrong) found.push(finding('custody_policy_invalid', wrong.fix, { path: wrong.path, line: wrong.line }));
  if (storeStatus(dirs) === 'absent') return [...found, ...keptBundles(dirs).map(item => finding('custody_pending_bundle', `Import it with gbrain custody restore ${shellPath(item.path)} and its recovery key.`, { path: item.path }))];
  let state: CustodyState;
  try { state = readState(dirs); await openStore(dirs); }
  catch (error) {
    if (!isCustodyError(error)) throw error;
    found.push(finding(error.custodyCode, `${error.reason?.startsWith('start_over_') ? `${error.message} ` : ''}${error.suggestion ?? ''}`, { path: typeof error.facts.path === 'string' ? error.facts.path : null }));
    if (!isCustodyError(error, 'custody_machine_key_missing')) return found;
    state = readState(dirs);
  }
  for (const item of await resolveStored(dirs, sources)) {
    if (item.descriptor && !['ready', 'external'].includes(item.state) && (item.type === 'vault_ref' || item.descriptor.path !== null)) found.push(finding('custody_not_ready', repairOf(item), { id: item.id, path: item.at ?? item.descriptor.path }));
    for (const principal of item.descriptor ? unmatched(policy, item.descriptor) : []) found.push(finding('custody_grant_differs', `The policy gives ${principal} this name with another type or source, so it has no access. If it should have access, use this grant instead.`, { id: item.id, path: policy.path, snippet: grantText(principal, item.descriptor!) }));
  }
  const left = readableLeft(dirs);
  if (left) found.push(finding('custody_restore_partial', readableNotice(left).message, { path: left.folder }));
  for (const { path, was } of leftAside(dirs, state)) found.push(finding('custody_entry_damaged', asideText(path, was), { path }));
  const blocked = fileInTheWay(state);
  if (blocked) found.push(finding('custody_entry_damaged', `A file that this store did not write is in the way of an unfinished change. Move ${shellPath(blocked)} to another private folder, and keep it until you know what it is. Then run gbrain custody backup or any other command that writes.`, { path: blocked }));
  for (const row of await listCredentials(dirs, storage, sources)) {
    if (row.reason === 'damaged') found.push(finding('custody_entry_damaged', 'Keep this machine and every backup. Preview gbrain custody restore with a backup that holds it: it changes nothing and prints the exact steps.', { id: row.id }));
  }
  for (const stray of strayFiles(dirs, state)) if (stray.reason === 'unknown_copy') found.push(finding('custody_unknown_copy', `This store does not know the encrypted file ${shellPath(stray.path)}, so it is never used, and no backup holds it. It may be the only copy of something. Move it to another private folder, and keep it until you know what it is.`, { id: stray.id, path: stray.path }));
    else found.push(finding('custody_older_copy', 'An older copy was put in place of the current one. Restore the current file, or read the older version with --previous.', { id: stray.id }));
  const behind = await whatIsBehind(dirs, state, reservedIfKnown(dirs, state, sources));
  for (const { code, message, ids } of behindNotices(state, behind, storage)) for (const id of ids ?? []) found.push(finding(code, message, { id }));
  for (const { id, reason } of notProtected(dirs, state, storage, behind.behind)) {
    if (reason === 'custody_native_changed') continue;
    if (found.some(item => item.code === reason && item.id === id)) continue;
    const fix = reason === 'custody_entry_damaged' ? 'An older version of it is missing or altered. Keep every backup, and look for that version in one of them.' : reason === 'custody_unverified' ? `Preview gbrain custody accept ${id}.` : reason === 'custody_recovery_unconfirmed' ? 'Pipe the saved recovery key into gbrain custody recovery confirm --recovery-key-stdin.' : reason === 'custody_restore_unproven' ? 'Run gbrain custody recovery confirm with the saved key.' : reason === 'custody_backup_location_unknown' ? 'gbrain can only check a backup in storage that it is set up to use. Keep the exported file off this machine, or set up storage and run gbrain custody backup --to-storage.' : 'Run gbrain custody backup.';
    found.push(finding(reason, fix, { id }));
  }
  const keyFiles = await filesHolding(keyFilesPresent(state), state.recovery.recovery_id);
  for (const path of keyFiles.other) found.push(finding('custody_other_file_at_key_path', 'The recovery key was once at this path. What is there now is not that key, or cannot be read, so do not delete it for this. Move it to another place, and confirm the recovery key again.', { path }));
  for (const path of keyFiles.held) found.push(finding(isInside(path, dirs.home) ? 'custody_key_in_gbrain_folder' : 'custody_key_on_machine', 'Save the recovery key in two places away from this machine, then delete this file.', { path }));
  for (const item of keptBundles(dirs)) found.push(finding('custody_pending_bundle', `Import it with gbrain custody restore ${shellPath(item.path)} and its recovery key.`, { path: item.path }));
  for (const { name, folders } of oldStores(dirs)) {
    // With the credentials folder on another disk a set is in two places, and each is restored by itself.
    const old = await keysOfOldStore(dirs, folders[0]!), filled = folders.filter(path => filesIn(path).length > 0), [first, ...more] = (filled.length > 0 ? filled : folders).map(path => `gbrain custody restore ${shellPath(path)}`);
    found.push(finding('custody_old_store', `This store was moved aside, and no backup holds it. Bring back what it holds with ${first} and its recovery key${old ? `, or without it as long as its old machine key is in ${shellPath(old.machine_key)}` : ''}.${more.length > 0 ? ` That is one part of it, and it ends with exit 1 because the other part is missing there. Then run ${more.join(' and ')} in the same way.` : ''} If you need nothing from it, preview gbrain custody remove --old-set ${name}.`, { path: folders[0]! }));
  }
  for (const draft of state.drafts) found.push(finding('custody_draft', 'An interrupted edit is kept as an encrypted draft.', { id: draft.id }));
  if (state.managed_inventory === 'unknown') found.push(finding('custody_inventory_unknown', 'gbrain no longer knows which files hold credentials, because the older store could not be read. Keep that older folder and its key.'));
  return found;
}
