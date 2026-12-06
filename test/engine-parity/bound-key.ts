/**
 * Parity fixture: bind an access key to a member, the same way on every arm.
 *
 * A multi-user brain's session gate admits only a key bound to an enabled member of a brain with a live owner member
 * (src/core/rust-engine/principal-session.ts), and a served client's front admits only the owner's key
 * (served/http-session.ts `ownerOnlyGate`; member keys stay off the served wire by design). A case that serves a call
 * through a key calls `bindKey` once the key's row exists, so the same fixture runs on PGLite, Postgres, the Rust arm,
 * the served arm and both multi-user routes.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import { addMember, bindCredential, getMember, legacyTokenByName } from '../../src/core/access/members.ts';

export const FIXTURE_OWNER = 'owner-example';
export const FIXTURE_MEMBER = 'member-example';

/** A key to bind: an access token by its name, or an OAuth client by its id. */
export type KeyRef = { token: string } | { client: string };

/**
 * Binds `key` to the brain owner (`as` owner) or to a member that is not the owner (`as` member). The owner is the brain's configured
 * `access.owner_member` when it has one (a case that seeds its own owner keeps it), else `FIXTURE_OWNER`, set here; the owner member is
 * created when missing, since a multi-user brain refuses every key while it has no live owner. Safe to call again on the same brain.
 */
export async function bindKey(engine: BrainEngine, key: KeyRef, as: 'owner' | 'member' = 'owner'): Promise<void> {
  const owner = (await engine.getConfig('access.owner_member'))?.trim() || FIXTURE_OWNER;
  if (!await getMember(engine, owner)) await addMember(engine, owner);
  if ((await engine.getConfig('access.owner_member'))?.trim() !== owner) await engine.setConfig('access.owner_member', owner);
  if (as === 'member' && !await getMember(engine, FIXTURE_MEMBER)) await addMember(engine, FIXTURE_MEMBER);
  const target = 'token' in key ? await legacyTokenByName(engine, key.token) : { kind: 'client' as const, id: key.client };
  await bindCredential(engine, target, { member: as === 'owner' ? owner : FIXTURE_MEMBER });
}
