/**
 * The list of files that hold or held a credential, so that a readable backup never picks one up under another name.
 * Content is recognised by an HMAC under a random key that is itself sealed: a plain digest would confirm a guess at a
 * short secret.
 */
import { createHmac, randomBytes } from 'node:crypto';
import { statSync, type BigIntStats } from 'node:fs';
import { dirname } from 'node:path';
import { EnvelopeError, openRaw, sealRaw } from './envelope.ts';
import { custodyError } from './errors.ts';
import type { CustodyState, NeverReadable } from './types.ts';

/** The store's own key, or a new one for a new store. */
export async function matchKeyOf(state: Pick<CustodyState, 'match_key_sealed_b64'> | null, identity?: string): Promise<Buffer> {
  if (!state) return randomBytes(32);
  try { return await openRaw(Buffer.from(state.match_key_sealed_b64, 'base64'), identity!, 2); }
  catch (error) {
    if (error instanceof EnvelopeError) throw custodyError('custody_state_unusable', 'The key that recognises credential files cannot be opened.', { reason: 'check_failed' });
    throw error;
  }
}
export const sealMatchKey = async (key: Buffer, recipients: readonly [string, string]): Promise<string> => (await sealRaw(key, recipients)).toString('base64');
export const matchOf = (key: Buffer, bytes: Uint8Array): string => createHmac('sha256', key).update(bytes).digest('hex');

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

export interface SeenFile { path: string; stat: BigIntStats | null; size: number; match: string | null }

/** Adds one row per version seen. Rows are never dropped. A version with no file on this machine is kept by its content alone. */
export function neverReadable(state: Pick<CustodyState, 'never_readable'>, seen: readonly SeenFile[]): NeverReadable[] {
  const rows = [...state.never_readable];
  const keyOf = (row: NeverReadable) => JSON.stringify([row.path, row.dev, row.ino, row.birthtime_ns, row.size, row.match]);
  const known = new Set(rows.map(keyOf));
  for (const file of seen) {
    const row: NeverReadable = {
      path: file.path, dev: file.stat ? String(file.stat.dev) : '', ino: file.stat ? String(file.stat.ino) : '',
      birthtime_ns: file.stat ? creationTime(file.path, file.stat) : null, size: file.size, match: file.match,
    };
    if (!known.has(keyOf(row))) { known.add(keyOf(row)); rows.push(row); }
  }
  return rows;
}
