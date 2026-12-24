/** `recovery confirm`: whether the saved key is right, and whether a stored backup really restores with it. */
import { randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { writeState, type CustodyDirs } from './change.ts';
import { countedPlace, listStoredBundles, openBundle, proveRestore, readStoredBundle, notProtected, keptBundles, type StoreTarget } from './bundle.ts';
import type { DestinationRules } from './destination.ts';
import { heldInStorage } from './cover.ts';
import { confirmation, keyFileNotices, openAllWithRecoveryKey, recordKeyFile, requireRecoveryKey, type GivenKey, type Notice } from './entries.ts';
import { sealedDigest } from './envelope.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { filesHolding } from './keys.ts';
import { leftovers, withTemporary, type Leftover } from './output.ts';
import { requireOwnerOnly, safeFolder } from './owner-only.ts';
import { readableLeft } from './readable.ts';
import { whatIsBehind, type Reserved } from './seal.ts';
import { damagedVersions, keyFilesPresent, oldStores, readState, strayFiles, whyUnprotected, withStore, type OldStore } from './state.ts';
import { shellPath } from './shown.ts';
import type { CustodyState } from './types.ts';
import { requireTrialFiles } from './unnamed.ts';

export interface ConfirmResult {
  recovery_id: string; matches: true; confirmed: boolean; unconfirmed_reason: string | null; restore_proven: boolean; restore_failed: boolean; entries_opened: number;
  damaged: string[]; known_key_files: string[]; recovery_key_on_machine: boolean; bundle: string | null; destination: string | null; notices: Notice[];
}

export async function confirmRecovery(dirs: CustodyDirs, given: GivenKey, target: StoreTarget | null, rules: DestinationRules): Promise<ConfirmResult> {
  const before = readState(dirs);
  requireRecoveryKey(before, given.key);
  const trial = target ? safeFolder(resolve(tmpdir()), 'temporary') : '';
  if (target) requireOwnerOnly(join(trial, 'proof'), 'temporary');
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
        const bundle = await openBundle(bytes, given.key);
        requireTrialFiles(bundle.entries.length);
        const temporary = join(trial, `gbrain-custody-proof-${randomBytes(8).toString('hex')}`);
        const done = await withTemporary(dirs, temporary, () => proveRestore(bundle, given, temporary, rules), () => new Error('The trial folder is still there. Every answer names it.'));
        if (done.complete && done.entries === 0) object = null;
        else proven = done.complete && (!latest || sealedDigest(bytes) === latest.bundle_sha256);
      } catch (error) { if (isCustodyError(error, 'custody_input_invalid') && error.reason === 'too_many_files') throw error; } // silent-read-ok: a failed trial restore is reported as failed below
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
export async function checkProtected(dirs: CustodyDirs, target: StoreTarget | null, reserved: Reserved): Promise<ProtectionCheck> {
  const state = readState(dirs), { behind } = await whatIsBehind(dirs, state, reserved(state));
  const before = essentials(dirs, state);
  const unprotected: Array<{ id: string; reason: string }> = notProtected(dirs, state, countedPlace(target), behind);
  const checked = new Map<string, boolean>();
  for (const entry of state.credentials) {
    if (unprotected.some(row => row.id === entry.id) || entry.current.excluded) continue;
    for (const record of [entry.current, ...entry.previous]) {
      const why = whyUnprotected(state, record, countedPlace(target));
      if (why === 'excluded') continue;
      if (why || !await heldInStorage(target, state, [record], checked)) { unprotected.push({ id: entry.id, reason: why ?? 'stored_backup_missing_or_changed' }); break; }
    }
  }
  const left = await leftovers(dirs, true), readable = readableLeft(dirs)?.folder ?? null;
  const after = readState(dirs);
  // A download takes time, and so does waiting for another command: a change, damage or a key file that came meanwhile counts too.
  if (essentials(dirs, after) !== before || [...(await whatIsBehind(dirs, after, reserved(after))).behind].join() !== [...behind].join()) throw custodyError('custody_not_protected', 'The store, a native file or a recovery key file changed during the check, so nothing is known about it.', { next: 'Run the check again when no other custody command is running.', reason: 'changed_during_check' });
  const old = oldStores(dirs);
  const pending = keptBundles(dirs).map(item => item.bundle_id);
  const drafts = state.drafts.map(draft => draft.draft_id);
  return { ok: after.applying === null && readable === null && left.length === 0 && old.length === 0 && unprotected.length === 0 && pending.length === 0 && drafts.length === 0 && state.live_pending.length === 0, unprotected, pending_bundles: pending, drafts, unfinished_change: after.applying !== null, readable_pending: readable, leftovers: left, old_stores: old, excluded: state.credentials.filter(entry => entry.current.excluded).map(entry => ({ id: entry.id, reason: 'backup_false' })) };
}
const essentials = (dirs: CustodyDirs, state: CustodyState): string => JSON.stringify([state.recovery.recovery_id, state.recovery.confirmed_at, keyFilesPresent(state), [...damagedVersions(dirs, state)], strayFiles(dirs, state), state.credentials, state.unverified, state.drafts, state.live_pending]);
