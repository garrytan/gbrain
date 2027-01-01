/** creds/onepassword-state: when the 1Password sync ran, how it went and when it runs next, in a file beside the saved keys. Names only. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import type { OnePasswordRow } from './onepassword.ts';

export interface SyncError { code: string; message: string; what_helps: string; at: string }
export interface SyncState { version: 1; last_attempt_at: string | null; last_success_at: string | null; /** Null: nothing runs by itself yet. */ next_at: string | null; failures: number; error: SyncError | null; rows: OnePasswordRow[]; /** Whether 1Password let this token write, when it was last tried. Null: not tried yet. */ can_write?: boolean | null }
export const BLANK: SyncState = { version: 1, last_attempt_at: null, last_success_at: null, next_at: null, failures: 0, error: null, rows: [], can_write: null };

export const statePath = (vaultPath: string): string => join(dirname(vaultPath), 'onepassword-sync.json');
export function readSyncState(vaultPath: string): SyncState {
  try {
    const read = JSON.parse(readFileSync(statePath(vaultPath), 'utf8')) as Partial<SyncState> | null;
    return read?.version === 1 && Array.isArray(read.rows) ? { ...BLANK, ...read } : { ...BLANK };
  } catch { return { ...BLANK }; } // silent-read-ok: it only says when the last sync was; without it the next one starts afresh
}
export const writeState = (vaultPath: string, state: SyncState): void => atomicWriteFileSync(statePath(vaultPath), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });

/** For the timer: whether a sync is due. It reads one small file without a secret in it. */
export const syncDue = (vaultPath: string, now = Date.now()): boolean => { const { next_at } = readSyncState(vaultPath); return !!next_at && Date.parse(next_at) <= now; };
