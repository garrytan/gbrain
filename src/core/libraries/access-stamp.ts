/**
 * Ties an excerpt read over a connection to who could read the library at that moment. OpenClaw's prompt gate checks
 * access for the first time before the next model call; without the stamp, access that ended in between was never
 * noticed and the text stayed in that conversation. The nonce makes each stamp different, so a reader can't tell from
 * two of them whether anyone's access changed.
 */
import { createHash, randomBytes } from 'node:crypto';

/** What lets anyone read a library over a connection, by library slug, with '' for what applies to all (readLibraryAccessDigests). */
export type AccessDigests = Readonly<Record<string, readonly string[]>>;

const NONCE_CHARS = 8;

export function libraryAccessStamp(access: AccessDigests, slug: string, nonce = randomBytes(NONCE_CHARS / 2).toString('hex')): string {
  const facts = [...new Set([...access[''] ?? [], ...access[slug] ?? []])].sort().join(' ');
  return nonce + createHash('sha256').update(`${nonce} ${facts}`).digest('hex').slice(0, 12);
}

/** Whether access is still exactly what it was when the stamp was made. */
export const accessStampHolds = (stamp: string, access: AccessDigests, slug: string): boolean =>
  libraryAccessStamp(access, slug, stamp.slice(0, NONCE_CHARS)) === stamp;
