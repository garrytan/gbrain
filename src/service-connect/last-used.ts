/**
 * When each agent last used each service, for the owner's page. The agents'
 * own processes write it, so it is a file of its own: the owner's rules are
 * only ever written by the owner's commands. The page makes the file; without
 * it, an agent's call leaves nothing behind.
 */
import { existsSync } from 'node:fs';
import { atomicWriteFileSync } from '../core/atomic-write.ts';
import { gbrainPath } from '../core/config.ts';
import { withVaultLockAsync } from '../core/creds/vault.ts';
import { readPrivateText } from '../core/harness/credentials.ts';

const MAX_BYTES = 256 * 1024;
/** Often enough for a date on a page, and no write for every call. */
const EVERY_MS = 60_000;
export const lastUsedPath = () => gbrainPath('services-last-used.json');

/** By `slotOf`. Anything unreadable counts as nothing known: this only informs, it decides nothing. */
export function readLastUsed(path = lastUsedPath()): Map<string, string> {
  try {
    const raw: unknown = existsSync(path) ? JSON.parse(readPrivateText(path, MAX_BYTES)) : {};
    return new Map(Object.entries(raw as object).filter((e): e is [string, string] => typeof e[1] === 'string' && !Number.isNaN(Date.parse(e[1]))));
  } catch {
    return new Map(); // silent-read-ok: a date for display, rebuilt by the next call
  }
}

/** From the first look at the page on. */
export async function keepLastUsed(path = lastUsedPath()): Promise<void> {
  if (existsSync(path)) return;
  await withVaultLockAsync(path, assertHeld => {
    if (!existsSync(path)) atomicWriteFileSync(path, '{}\n', { mode: 0o600, afterStagingFlush: assertHeld });
  });
}

/** `known` are the rules' slots; what belongs to a removed rule is dropped, so the file can't grow. */
export async function noteUse(slot: string, known: () => Iterable<string>, path = lastUsedPath()): Promise<void> {
  const recent = (used: Map<string, string>) => Date.now() - Date.parse(used.get(slot) ?? '1970-01-01T00:00:00Z') < EVERY_MS;
  if (!existsSync(path) || recent(readLastUsed(path))) return;
  await withVaultLockAsync(path, assertHeld => {
    const used = readLastUsed(path);
    if (recent(used)) return;
    used.set(slot, new Date().toISOString());
    const slots = new Set(known());
    atomicWriteFileSync(path, `${JSON.stringify(Object.fromEntries([...used].filter(([s]) => slots.has(s))))}\n`, { mode: 0o600, afterStagingFlush: assertHeld });
  });
}
