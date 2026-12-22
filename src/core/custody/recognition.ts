/**
 * The list of files that hold or held a credential, so that a readable backup never picks one up under another name.
 * Content is recognised by an HMAC under a random key that is itself sealed: a plain digest would confirm a guess at a
 * short secret.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { statSync, type BigIntStats } from 'node:fs';
import { dirname } from 'node:path';
import { EnvelopeError, newId, openRaw, sealRaw } from './envelope.ts';
import { custodyError, isCustodyError } from './errors.ts';
import type { CustodyState, NeverReadable } from './types.ts';

export interface MatchKey { id: string; bytes: Buffer }
export type MatchList = Pick<CustodyState, 'match_keys' | 'never_readable' | 'managed_ok' | 'managed_inventory'>;

export const newMatchKey = (): MatchKey => ({ id: newId('hk'), bytes: randomBytes(32) });
export const sealMatchKeys = (keys: readonly MatchKey[], recipients: readonly [string, string]): Promise<CustodyState['match_keys']> =>
  Promise.all(keys.map(async key => ({ id: key.id, sealed_b64: (await sealRaw(key.bytes, recipients)).toString('base64') })));

/** Every key of the list, newest first. New rows use the first one. */
export async function openMatchKeys(state: Pick<CustodyState, 'match_keys'>, identity: string): Promise<MatchKey[]> {
  try {
    const keys = await Promise.all(state.match_keys.map(async key => ({ id: key.id, bytes: await openRaw(Buffer.from(key.sealed_b64, 'base64'), identity, 2) })));
    if (keys.length === 0 || keys.some(key => key.bytes.length !== 32)) throw new EnvelopeError('damaged');
    return keys;
  } catch (error) {
    if (error instanceof EnvelopeError) throw custodyError('custody_state_unusable', 'The key that recognises credential files cannot be opened.', { reason: 'check_failed' });
    throw error;
  }
}

/**
 * How one content is recognised. Final line endings don't count, so a copy with one more or one fewer is still caught.
 * Null when nothing else is left.
 */
export function matchOf(key: MatchKey, bytes: Uint8Array): { size: number; match: string; match_key: string } | null {
  let size = bytes.length;
  while (size > 0 && (bytes[size - 1] === 0x0a || bytes[size - 1] === 0x0d)) size--;
  return size === 0 ? null : { size, match: createHmac('sha256', key.bytes).update(bytes.subarray(0, size)).digest('hex'), match_key: key.id };
}

/**
 * The list for a store whose keys change. It gets a new key, so whoever took an older one can test no guess at a later
 * secret. Rows for `values`, which are still stored, move to it. The others stay under the key that made them.
 */
export async function turnMatchKeys(state: CustodyState, identity: string, recipients: readonly [string, string], values: readonly Uint8Array[]): Promise<MatchList> {
  const next = newMatchKey();
  let old: MatchKey[] = [], managed_inventory = state.managed_inventory;
  try { old = await openMatchKeys(state, identity); }
  catch (error) { if (!isCustodyError(error, 'custody_state_unusable')) throw error; managed_inventory = 'unknown'; }
  const moved = new Map(old.flatMap(key => values.map(value => [matchOf(key, value)?.match, matchOf(next, value)] as const)));
  const move = <Row extends { match: string; match_key: string }>(row: Row): Row => { const to = moved.get(row.match); return to ? { ...row, match: to.match, match_key: to.match_key } : row; };
  const never_readable = state.never_readable.map(move), managed_ok = state.managed_ok.map(move);
  const used = new Set([...never_readable, ...managed_ok].map(row => row.match_key));
  return { match_keys: await sealMatchKeys([next, ...old.filter(key => used.has(key.id))], recipients), never_readable, managed_ok, managed_inventory };
}

/**
 * A creation time only when the disk really has one. Systems without it report zero or repeat the change time, and that
 * must never be used to tell two files apart. A new file can honestly have equal times, so its folder decides then.
 */
export function creationTime(path: string, stat: BigIntStats): string | null {
  if (stat.birthtimeNs <= 0n) return null;
  if (stat.birthtimeNs !== stat.ctimeNs) return String(stat.birthtimeNs);
  try {
    const folder = statSync(dirname(path), { bigint: true });
    return folder.dev === stat.dev && folder.birthtimeNs > 0n && folder.birthtimeNs !== folder.ctimeNs ? String(stat.birthtimeNs) : null;
  } catch { return null; }
}

export interface SeenFile { id: string; path: string | null; stat: BigIntStats | null; bytes: Uint8Array }

/** Adds one row per version seen. Rows are never dropped. A version with no file on this machine is kept by its content alone. */
export function neverReadable(state: Pick<CustodyState, 'never_readable'>, key: MatchKey, seen: readonly SeenFile[]): NeverReadable[] {
  const rows = [...state.never_readable];
  const keyOf = (row: NeverReadable) => JSON.stringify([row.id, row.path, row.dev, row.ino, row.birthtime_ns, row.size, row.match]);
  const known = new Set(rows.map(keyOf));
  for (const file of seen) {
    const content = matchOf(key, file.bytes);
    if (!content) continue;
    const row: NeverReadable = {
      id: file.id, path: file.path, dev: file.stat ? String(file.stat.dev) : null, ino: file.stat ? String(file.stat.ino) : null,
      birthtime_ns: file.stat && file.path ? creationTime(file.path, file.stat) : null, ...content,
    };
    if (!known.has(keyOf(row))) { known.add(keyOf(row)); rows.push(row); }
  }
  return rows;
}
