/**
 * Ties an excerpt read over a connection to who could read the library at that moment. OpenClaw's prompt gate checks
 * access for the first time before the next model call; without the stamp, access that ended in between was never
 * noticed and the text stayed in that conversation. An OAuth access token that runs out isn't an end of access, since its
 * client can get the next one: readLibraryAccessDigests has the client, whose row every way of ending it changes. The nonce makes each stamp different, so a reader can't tell from
 * two of them whether anyone's access changed.
 */
import { createHash, randomBytes } from 'node:crypto';

/** What lets anyone read a library over a connection, by library slug, with '' for what applies to all (readLibraryAccessDigests). */
export type AccessDigests = Readonly<Record<string, readonly string[]>>;

const NONCE_CHARS = 8;
const HASH_CHARS = 12;

/** The digests that count for one library. */
export const accessDigestsFor = (access: AccessDigests, slug: string): string[] =>
  [...new Set(['', slug].flatMap((scope) => (Object.hasOwn(access, scope) ? access[scope]! : [])))];

export function libraryAccessStamp(access: AccessDigests, slug: string, nonce = randomBytes(NONCE_CHARS / 2).toString('hex')): string {
  return nonce + createHash('sha256').update(`${nonce} ${accessDigestsFor(access, slug).sort().join(' ')}`).digest('hex').slice(0, HASH_CHARS);
}

/** Tells a stamp from one of the shorter digests it is made of. */
export const isAccessStamp = (entry: string): boolean => entry.length === NONCE_CHARS + HASH_CHARS;

/** Whether access is still exactly what it was when the stamp was made. */
export const accessStampHolds = (stamp: string, access: AccessDigests, slug: string): boolean =>
  libraryAccessStamp(access, slug, stamp.slice(0, NONCE_CHARS)) === stamp;
