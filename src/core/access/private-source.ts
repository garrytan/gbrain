/**
 * A private source (#295631): a source whose own Git repository belongs to one person, so pages marked private may live
 * in it as committed files. `sources.config.private_to` names that person: `owner` (the brain's owner) or a member id
 * (access/members.ts). Set with `gbrain sources set-private`.
 *
 * It says who the repository belongs to, and only that: it grants nobody a read, and the private mark on each page keeps
 * deciding who gets the page through GBrain. `owner_only: true` does not count, it says nothing about the repository.
 *
 * Its one effect is on a git-canonical source (persistence/git-declared.ts): there a private page is database-only,
 * because the repository may be shared. In a private source that reason is gone, so the page takes its file and its
 * commit like any other. Anything but a non-empty string counts as
 * "not private", which keeps private text out of Git.
 */
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { parseSourceConfig } from '../sources-load.ts';

export const PRIVATE_TO_KEY = 'private_to';
/** The `private_to` value for the brain's owner; any other value is a member id. */
export const PRIVATE_TO_OWNER = 'owner';

/** Whose private source a config describes, or null when it is not one. */
export function privateSourceOwner(config: unknown): string | null {
  const value = typeof config === 'object' && config !== null ? (config as Record<string, unknown>)[PRIVATE_TO_KEY] : null;
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

/** Refuses `gbrain sources federate` on a private source: every connection without a source grant would then search it. */
export function assertNotPrivateSource(sourceId: string, config: unknown): void {
  if (privateSourceOwner(config) === null) return;
  throw opError('invalid_params', `Source ${sourceId} is a private source, so it can't be federated.`,
    `Leave it unfederated and give its owner's connection access to it, or first run gbrain sources set-private ${sourceId} --off.`);
}

/** Is `sourceId` someone's private source? */
export async function isPrivateSource(engine: Pick<BrainEngine, 'readScopeSourceConfigs'>, sourceId: string): Promise<boolean> {
  return privateSourceOwner(parseSourceConfig((await engine.readScopeSourceConfigs([sourceId]))[0]?.config)) !== null;
}
