/** `recovery confirm`: whether the saved key is right, and whether a stored backup really restores with it. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeState, type CustodyDirs } from './change.ts';
import { listStoredBundles, proveRestore, readStoredBundle, receiptHolds, notProtected, keptBundles, type StoreTarget } from './bundle.ts';
import type { DestinationRules } from './destination.ts';
import { confirmation, openAllWithRecoveryKey, recordKeyFile, requireRecoveryKey, type GivenKey, type Notice } from './entries.ts';
import { custodyError } from './errors.ts';
import { keyFilesPresent, readState, whyUnprotected, withStore } from './state.ts';
import type { CustodyState } from './types.ts';

export interface ConfirmResult {
  recovery_id: string; matches: true; confirmed: boolean; unconfirmed_reason: string | null; restore_proven: boolean; restore_failed: boolean; entries_opened: number;
  damaged: string[]; known_key_files: string[]; recovery_key_on_machine: boolean; bundle: string | null; destination: string | null; notices: Notice[];
}

export async function confirmRecovery(dirs: CustodyDirs, given: GivenKey, target: StoreTarget | null, rules: DestinationRules): Promise<ConfirmResult> {
  const before = readState(dirs);
  requireRecoveryKey(before, given.key);
  const { opened, damaged } = await openAllWithRecoveryKey(dirs, before, given.key);
  let object: string | null = null, bundleId: string | null = null, proven = false, failed = false;
  if (target) {
    const newest = (await listStoredBundles(target)).find(item => item.recovery_id === given.key.id && item.origin_id === before.origin_id);
    if (newest) {
      object = newest.object;
      const temporary = mkdtempSync(join(tmpdir(), 'gbrain-custody-proof-'));
      try {
        const { bytes } = await readStoredBundle(target, newest.object);
        bundleId = /cb_[0-9a-f]{16}/.exec(newest.object)![0];
        proven = (await proveRestore(bytes, given, temporary, rules)).complete;
      } catch { proven = false; } finally { rmSync(temporary, { recursive: true, force: true }); }
      failed = !proven;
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
    const files = keyFilesPresent(state);
    return {
      recovery_id: given.key.id, matches: true, ...result, restore_proven: proven, restore_failed: failed, entries_opened: opened, damaged, known_key_files: files, recovery_key_on_machine: files.length > 0,
      bundle: object, destination: target?.destination ?? null,
      notices: [
        ...(result.confirmed ? [] : [{ code: 'custody_recovery_unconfirmed', message: files.length > 0
          ? 'The key matches. Save it in two places away from this machine first. Then delete only the files listed here, which hold this same key, and confirm again by piping it from the saved copy.'
          : 'The key matches. Confirm again by typing or piping it from the saved copy, not from a file on this machine.', detail: { files } }]),
        ...(object === null ? [{ code: 'custody_no_backup_yet', message: 'No backup of this machine is in storage yet. Run this again after the first one, so that gbrain can prove it restores.' }] : []),
      ],
    };
  });
}

export interface ProtectionCheck { ok: boolean; unprotected: Array<{ id: string; reason: string }>; excluded: Array<{ id: string; reason: string }>; pending_bundles: string[]; drafts: string[] }

/** Downloads every backup it relies on again. Covers credentials only, and never says that a machine is safe to retire. */
export async function checkProtected(dirs: CustodyDirs, target: StoreTarget | null): Promise<ProtectionCheck> {
  const state = readState(dirs);
  const unprotected: Array<{ id: string; reason: string }> = notProtected(state);
  const checked = new Map<string, boolean>();
  for (const entry of state.credentials) {
    if (unprotected.some(row => row.id === entry.id) || entry.current.excluded) continue;
    for (const record of [entry.current, ...entry.previous]) {
      const why = whyUnprotected(state, record);
      if (why && why !== 'excluded') { unprotected.push({ id: entry.id, reason: why }); break; }
      const receipts = state.receipts.filter(receipt => receipt.state === 'uploaded' && receipt.versions[record.version_id] === record.sealed_sha256);
      let held = false;
      for (const receipt of receipts) {
        if (!checked.has(receipt.bundle_id)) checked.set(receipt.bundle_id, await receiptHolds(target, receipt));
        if (checked.get(receipt.bundle_id)) { held = true; break; }
      }
      if (!held && !record.excluded) { unprotected.push({ id: entry.id, reason: 'stored_backup_missing_or_changed' }); break; }
    }
  }
  const after = readState(dirs);
  if (essentials(after) !== essentials(state)) throw custodyError('custody_not_protected', 'The store changed during the check, so nothing is known about it.', { next: 'Run the check again when no other custody command is running.', reason: 'changed_during_check' });
  const pending = keptBundles(dirs).map(item => item.bundle_id);
  const drafts = state.drafts.map(draft => draft.draft_id);
  return { ok: unprotected.length === 0 && pending.length === 0 && drafts.length === 0 && state.live_pending.length === 0, unprotected, pending_bundles: pending, drafts, excluded: state.credentials.filter(entry => entry.current.excluded).map(entry => ({ id: entry.id, reason: 'backup_false' })) };
}
const essentials = (state: CustodyState): string => JSON.stringify([state.recovery.recovery_id, state.credentials, state.unverified, state.drafts, state.live_pending]);
