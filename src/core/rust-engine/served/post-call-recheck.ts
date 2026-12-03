/**
 * The check a front with no store of its own (a served client, or the owner's second process) makes after a call ran
 * (served/http-session.ts ownerOnlyGate gates once, when the call starts): the credential's member must still be the
 * brain's owner, and the key's row still live and unchanged. If either moved while the call ran, the caller is not told
 * it succeeded: its result becomes `permission_denied` (reason `grant_moved_during_call`), as a call on the store's own
 * session does (principal-session.ts). A write that committed before the change was seen stays committed and is not
 * undone here, so the refusal says the call may have written (the store's transaction read set closes the write side).
 * Off the storeless fronts, or for a call the gate already refused, the result passes unchanged.
 */
import { opError } from '../../ops/contract.ts';
import { hashToken } from '../../utils.ts';

type Engine = { getConfig(key: string): Promise<string | null>;
  readActiveAccessTokenByHash?: (hash: string, caller: 'transport') => Promise<Record<string, unknown> | null> };

interface Held { engine: Engine; bearer: string | undefined; member: { id?: unknown } | null | undefined; grantRevision: number | undefined; storeless: () => boolean }

/** True when the owner is still the credential's member and the key's row is still live at the revision the handler saw. */
async function stillHeld({ engine, bearer, member, grantRevision }: Held): Promise<boolean> {
  const { readOwnerMemberId } = await import('../../access/owner.ts');
  const owner = await readOwnerMemberId(engine);
  if (!owner || typeof member?.id !== 'string' || member.id !== owner) return false;
  if (!bearer || typeof engine.readActiveAccessTokenByHash !== 'function') return true;
  const row = await engine.readActiveAccessTokenByHash(hashToken(bearer), 'transport');
  return row !== null && (row.revoked_at ?? null) === null && row.member_id === owner
    && (grantRevision === undefined || Number(row.grant_revision ?? 0) === grantRevision);
}

/** `result` as it is, or (the owner or key moved while the call ran) the refusal in the tool error envelope, else thrown. */
export async function withheldIfMoved<T>(result: T, held: Held): Promise<T> {
  if (!held.storeless() || (result as { isError?: unknown } | null)?.isError === true) return result;
  if (await stillHeld(held)) return result;
  const { movedDuringCall } = await import('../principal-session.ts');
  const refusal = movedDuringCall(false); // the front cannot tell a read from a write: it says the call may have written
  if (!Array.isArray((result as { content?: unknown } | null)?.content)) throw refusal;
  const { errorResult } = await import('../../../mcp/dispatch.ts');
  return errorResult(refusal, { remote: true, transport: 'http' }, { mutating: true }) as T;
}
