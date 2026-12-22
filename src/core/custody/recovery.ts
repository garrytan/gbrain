/** `recovery confirm`: whether the saved key is right, and whether a stored backup really restores with it. */
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeState, type CustodyDirs } from './change.ts';
import { listStoredBundles, proveRestore, readStoredBundle, notProtected, keptBundles, type StoreTarget } from './bundle.ts';
import { resolveReal, type DestinationRules } from './destination.ts';
import { heldInStorage } from './cover.ts';
import { confirmation, keyFileNotices, openAllWithRecoveryKey, recordKeyFile, requireRecoveryKey, type GivenKey, type Notice } from './entries.ts';
import { sealedDigest } from './envelope.ts';
import { custodyError } from './errors.ts';
import { filesHolding } from './keys.ts';
import { leftovers, withTemporary, type Leftover } from './output.ts';
import { requireOwnerOnly } from './owner-only.ts';
import { damagedVersions, hasBirth, keyFilesPresent, oldStores, readState, whyUnprotected, withStore, type OldStore } from './state.ts';
import { shellPath } from './shown.ts';
import type { CustodyState } from './types.ts';

export interface ConfirmResult {
  recovery_id: string; matches: true; confirmed: boolean; unconfirmed_reason: string | null; restore_proven: boolean; restore_failed: boolean; entries_opened: number;
  damaged: string[]; known_key_files: string[]; recovery_key_on_machine: boolean; bundle: string | null; destination: string | null; notices: Notice[];
}

export async function confirmRecovery(dirs: CustodyDirs, given: GivenKey, target: StoreTarget | null, rules: DestinationRules): Promise<ConfirmResult> {
  const before = readState(dirs);
  requireRecoveryKey(before, given.key);
  if (target) {
    if (!hasBirth(dirs.home)) throw custodyError('custody_destination_unsafe', 'The disk of this gbrain folder keeps no creation times. After a kill, gbrain could not tell whether the folder of a trial restore is its own, so it makes none. Without that trial no credential here can count as protected. Nothing was written.', { reason: 'no_creation_time', next: `Move ${shellPath(dirs.home)} to another disk of this computer, and run this again. The usual disks of Linux and macOS keep creation times, and so does a Docker volume on them. Network disks and disks that were made long ago often do not.` });
    requireOwnerOnly(join(tmpdir(), 'proof'), 'temporary');
  }
  const { opened, damaged } = await openAllWithRecoveryKey(dirs, before, given.key);
  let object: string | null = null, bundleId: string | null = null, proven = false, failed = false;
  if (target) {
    // The one this machine recorded, not merely the newest name in storage: anyone who can write there can add another.
    const own = (await listStoredBundles(target)).filter(item => item.recovery_id === given.key.id && item.origin_id === before.origin_id);
    // An older one is no substitute when the newest is gone: it lacks what was stored since.
    const latest = before.receipts.filter(item => item.destination === target.destination && item.object !== null && item.recovery_id === given.key.id).at(-1);
    const newest = latest ? own.find(item => item.object === latest.object) : own[0];
    if (latest && !newest) { failed = true; object = latest.object; }
    if (newest) {
      object = newest.object;
      try {
        const { bytes } = await readStoredBundle(target, newest.object);
        bundleId = /cb_[0-9a-f]{16}/.exec(newest.object)![0];
        const temporary = join(resolveReal(tmpdir()), `gbrain-custody-proof-${randomBytes(8).toString('hex')}`);
        const done = await withTemporary(dirs, temporary, async () => { mkdirSync(temporary, { mode: 0o700 }); return proveRestore(bytes, given, temporary, rules); });
        if (done.complete && done.entries === 0) object = null;
        else proven = done.complete && (!latest || sealedDigest(bytes) === latest.bundle_sha256);
      } catch { proven = false; } // silent-read-ok: a failed trial restore is reported as failed below
      failed = object !== null && !proven;
    }
  }
  return withStore(dirs, async session => {
    if (session.state.recovery.recovery_id !== given.key.id) requireRecoveryKey(session.state, given.key);
    let state = recordKeyFile(session.state, given);
    const result = confirmation(state, given);
    const at = new Date().toISOString();
    state = {
      ...state,
      recovery: {
        ...state.recovery, confirmed_at: result.confirmed && damaged.length === 0 ? at : state.recovery.confirmed_at,
        restore_proofs: proven && target?.remote ? [...state.recovery.restore_proofs.filter(proof => proof.destination !== target.destination || proof.recovery_id !== given.key.id), { recovery_id: given.key.id, destination: target.destination, bundle_id: bundleId!, at }] : state.recovery.restore_proofs,
      },
    };
    writeState(dirs, state);
    const { held: files, other } = await filesHolding(keyFilesPresent(state), given.key.id);
    if (other.length > 0 && files.length === 0 && result.unconfirmed_reason === 'key_file_still_on_this_machine') result.unconfirmed_reason = 'other_file_at_key_path';
    return {
      recovery_id: given.key.id, matches: true, ...result, restore_proven: proven, restore_failed: failed, entries_opened: opened, damaged, known_key_files: files, recovery_key_on_machine: files.length > 0,
      bundle: object, destination: target?.destination ?? null,
      notices: [
        ...(await keyFileNotices(state)).filter(notice => notice.code === 'custody_other_file_at_key_path'),
        ...(result.confirmed || result.unconfirmed_reason === 'other_file_at_key_path' ? [] : [{ code: 'custody_recovery_unconfirmed', message: files.length > 0
          ? 'The key matches. Save it in two places away from this machine first. Then delete only the files listed here, which hold this same key, and confirm again by piping it from the saved copy.'
          : 'The key matches. Confirm again by typing or piping it from the saved copy, not from a file on this machine.', detail: { files } }]),
        ...(object === null ? [{ code: 'custody_no_backup_yet', message: 'No backup of this machine is in storage yet. Run this again after the first one, so that gbrain can prove it restores.' }] : []),
      ],
    };
  });
}

export interface ProtectionCheck { ok: boolean; unprotected: Array<{ id: string; reason: string }>; excluded: Array<{ id: string; reason: string }>; pending_bundles: string[]; drafts: string[]; unfinished_change: boolean; readable_pending: string | null; leftovers: Leftover[]; old_stores: OldStore[] }

/** Downloads every backup it relies on again. Covers credentials only, and never says that a machine is safe to retire. */
export async function checkProtected(dirs: CustodyDirs, target: StoreTarget | null): Promise<ProtectionCheck> {
  const state = readState(dirs);
  const before = essentials(dirs, state);
  const unprotected: Array<{ id: string; reason: string }> = notProtected(dirs, state, target?.destination ?? null);
  const checked = new Map<string, boolean>();
  for (const entry of state.credentials) {
    if (unprotected.some(row => row.id === entry.id) || entry.current.excluded) continue;
    for (const record of [entry.current, ...entry.previous]) {
      const why = whyUnprotected(state, record, target?.destination ?? null);
      if (why === 'excluded') continue;
      if (why || !await heldInStorage(target, state, [record], checked)) { unprotected.push({ id: entry.id, reason: why ?? 'stored_backup_missing_or_changed' }); break; }
    }
  }
  const after = readState(dirs);
  // A download takes time: a change, damage or a key file that came meanwhile counts too.
  if (essentials(dirs, after) !== before) throw custodyError('custody_not_protected', 'The store or a recovery key file changed during the check, so nothing is known about it.', { next: 'Run the check again when no other custody command is running.', reason: 'changed_during_check' });
  const old = oldStores(dirs);
  const pending = keptBundles(dirs).map(item => item.bundle_id);
  const drafts = state.drafts.map(draft => draft.draft_id);
  const left = await leftovers(dirs);
  return { ok: after.applying === null && after.readable_pending === null && left.length === 0 && old.length === 0 && unprotected.length === 0 && pending.length === 0 && drafts.length === 0 && state.live_pending.length === 0, unprotected, pending_bundles: pending, drafts, unfinished_change: after.applying !== null, readable_pending: after.readable_pending?.folder ?? null, leftovers: left, old_stores: old, excluded: state.credentials.filter(entry => entry.current.excluded).map(entry => ({ id: entry.id, reason: 'backup_false' })) };
}
const essentials = (dirs: CustodyDirs, state: CustodyState): string => JSON.stringify([state.recovery.recovery_id, state.recovery.confirmed_at, keyFilesPresent(state), [...damagedVersions(dirs, state)], state.credentials, state.unverified, state.drafts, state.live_pending]);
