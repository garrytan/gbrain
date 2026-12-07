/**
 * The check a front with no store of its own (a served client, or the owner's second process) makes after a call ran
 * (served/http-session.ts ownerOnlyGate gates once, when the call starts): the credential's member must still be the
 * brain's owner, and the key's row still live and unchanged. If either moved while the call ran, the caller is not told
 * it succeeded: its result becomes `permission_denied` (reason `grant_moved_during_call`), as a call on the store's own
 * session does (principal-session.ts). A write that committed before the change was seen stays committed and is not
 * undone here, so the refusal says the call may have written (the store's transaction read set closes the write side).
 * http-session.ts calls it only for a call the owner-only gate admitted; a result that is already a tool error passes unchanged.
 */
import { hashToken } from '../../utils.ts';

type Engine = { getConfig(key: string): Promise<string | null>;
  readActiveAccessTokenByHash?: (hash: string, caller: 'transport') => Promise<Record<string, unknown> | null> };

/** What the owner-only gate admitted the call on: the owner's own legacy key (its bearer and row id), the member and the grant revision it saw. */
interface Held { engine: Engine; bearer: string; member: { id?: unknown } | null | undefined; grantRevision: number | undefined; credentialId: string }

/**
 * Whether the key's row, just read, is still the owner's own live key: the id the handler saw, not revoked, bound to the owner,
 * at the revision the handler saw. The owner-only gate (http-session.ts) and the check after the call share it.
 */
export function ownerKeyIsLive(row: Record<string, unknown> | null, owner: string, id: string, grantRevision: number | undefined): boolean {
  return row !== null && String(row.id) === id && (row.revoked_at ?? null) === null && row.member_id === owner
    && (grantRevision === undefined || Number(row.grant_revision ?? 0) === grantRevision);
}

/** True when the owner is still the credential's member and the key's row is still live at the revision the handler saw (ownerKeyIsLive). */
async function stillHeld({ engine, bearer, member, grantRevision, credentialId }: Held): Promise<boolean> {
  const { readOwnerMemberId } = await import('../../access/owner.ts');
  const owner = await readOwnerMemberId(engine);
  if (!owner || typeof member?.id !== 'string' || member.id !== owner) return false;
  if (typeof engine.readActiveAccessTokenByHash !== 'function') return false;
  return ownerKeyIsLive(await engine.readActiveAccessTokenByHash(hashToken(bearer), 'transport'), owner, credentialId, grantRevision);
}

/**
 * `result` as it is, or (the owner or key moved while the call ran) the refusal in the tool error envelope, else thrown.
 * `readOnly`: the caller knows the call only read (a resource request), so the refusal says nothing was written.
 */
export async function withheldIfMoved<T>(result: T, held: Held, readOnly = false): Promise<T> {
  if ((result as { isError?: unknown } | null)?.isError === true) return result;
  if (await stillHeld(held)) return result;
  const { movedDuringCall } = await import('../principal-session.ts');
  const refusal = movedDuringCall(readOnly); // a tool call's front cannot tell a read from a write: it says the call may have written
  if (!Array.isArray((result as { content?: unknown } | null)?.content)) throw refusal;
  const { errorResult } = await import('../../../mcp/dispatch.ts');
  return errorResult(refusal, { remote: true, transport: 'http' }, { mutating: true }) as T;
}
