/** creds/onepassword-state: when the 1Password sync ran, how it went and when it runs next, in a file beside the saved keys. Names only. */
import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import type { OnePasswordRow } from './onepassword.ts';

export interface SyncError { code: string; message: string; what_helps: string; at: string }
export interface SyncState { version: 1; last_attempt_at: string | null; last_success_at: string | null; /** Null: nothing runs by itself yet. */ next_at: string | null; failures: number; error: SyncError | null; rows: OnePasswordRow[]; /** Whether 1Password let this token write, when it was last tried. Null: not tried yet. */ can_write?: boolean | null; /** Which token that was, as the start of its hash: one in a file or a variable can change without a word to GBrain. */ token_hash?: string; /** What opening an item for a key from here gave, by the key's name. It is the same until one of the two changes, so the item isn't opened for it each hour. */ looked?: Record<string, Looked>; /** The Connect server that the last sync asked. Null: 1Password itself. */ server?: string | null; /** Items that a Connect server no longer listed, or only in an older version, each with when that was first seen. */ missing?: Record<string, string> }
export interface Looked { item_id: string; changed: string; generation: number | null; state: 'conflict' | 'skipped'; reason: string }
export const BLANK: SyncState = { version: 1, last_attempt_at: null, last_success_at: null, next_at: null, failures: 0, error: null, rows: [], can_write: null };

export const statePath = (vaultPath: string): string => join(dirname(vaultPath), 'onepassword-sync.json');
export function readSyncState(vaultPath: string): SyncState {
  try {
    const read = JSON.parse(readFileSync(statePath(vaultPath), 'utf8')) as Partial<SyncState> | null;
    return read?.version === 1 && Array.isArray(read.rows) ? { ...BLANK, ...read } : { ...BLANK };
  } catch { return { ...BLANK }; } // silent-read-ok: it only says when the last sync was; without it the next one starts afresh
}
export const writeState = (vaultPath: string, state: SyncState): void => atomicWriteFileSync(statePath(vaultPath), JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });

/**
 * What GBrain itself asked 1Password, one line for each request, in a file of its own: 1Password's limit is for the whole
 * account, so the count goes on after a disconnect. Numbers only.
 */
export interface Asked { /** Web requests, signing in included. */ requests: number; /** Items opened. 1Password doesn't say whether 50 in one request count as 1 or as 50. */ items: number; writes: number }
const DAY_MS = 86_400_000, MOST_LINES = 5_000;
export const askedPath = (vaultPath: string): string => join(dirname(vaultPath), 'onepassword-requests.jsonl');
export function noteAsked(vaultPath: string, what: Partial<Asked>, now: number): void {
  try { mkdirSync(dirname(vaultPath), { recursive: true, mode: 0o700 }); appendFileSync(askedPath(vaultPath), JSON.stringify({ at: now, ...what }) + '\n', { mode: 0o600 }); } catch { /* silent-read-ok: a folder that takes no file can't save the keys either, and that is reported */ }
}
export function askedSince(vaultPath: string, since: number): Asked {
  const sum: Asked = { requests: 0, items: 0, writes: 0 };
  for (const line of linesOf(vaultPath)) if (line.at > since) { sum.requests += line.requests ?? 0; sum.items += line.items ?? 0; sum.writes += line.writes ?? 0; }
  return sum;
}
export const askedToday = (vaultPath: string, now: number): Asked => askedSince(vaultPath, now - DAY_MS);
function linesOf(vaultPath: string): Array<Partial<Asked> & { at: number }> {
  let text: string;
  try { text = readFileSync(askedPath(vaultPath), 'utf8'); } catch { return []; } // silent-read-ok: nothing was asked yet
  return text.split('\n').flatMap(line => { try { const read = JSON.parse(line) as Partial<Asked> & { at: number }; return typeof read?.at === 'number' ? [read] : []; } catch { return []; } }); // silent-read-ok: a line cut off by a killed process
}
/** Drops what is older than a day, once the file is long. */
export function trimAsked(vaultPath: string, now: number): void {
  const lines = linesOf(vaultPath);
  if (lines.length > MOST_LINES) atomicWriteFileSync(askedPath(vaultPath), lines.filter(line => line.at > now - DAY_MS).map(line => JSON.stringify(line) + '\n').join(''), { mode: 0o600 });
}

/** For the timer: whether a sync is due. It reads one small file without a secret in it. */
export const syncDue = (vaultPath: string, now = Date.now()): boolean => { const { next_at } = readSyncState(vaultPath); return !!next_at && Date.parse(next_at) <= now; };
