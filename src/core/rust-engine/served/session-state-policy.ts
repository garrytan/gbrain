/**
 * The brain server's check on the session cursor a remote caller reads and writes for `delta` (a stateful delta keeps one
 * cursor per source, caller namespace and session id: context/session-state.ts). The members are `readDeltaSessionRow`
 * (a remote read of owner-ipc/routes.ts), `upsertSessionState` (a remote side write) and the two session garbage-collection
 * members a first wake runs (`ageOutSessionState`, `capSessionStatePerClient`, also side writes). Called by
 * remote-member-policy.ts on both call paths, against the engine or the transaction handle the call runs on. A local
 * caller's call (and a local `--as <member>` preview's) runs unchanged.
 *
 * A remote caller may touch only its own row, and the server decides which row that is, never the client's arguments:
 *   - the call frame carries a claim (member-claim.ts); a member key's is the one the store holds for it;
 *   - the source argument is the claim's source, and one the claim's grant holds;
 *   - the client argument is the caller's session namespace as ops/caller-session.ts readerSessionNamespace names it for that
 *     claim (its client id, or the shared 'remote' name of a keyless caller, plus the person the access record serves), so
 *     one member can neither read nor advance another member's cursor, and nobody reaches the reserved 'local' one;
 *   - the session argument is a non-empty string no longer than the cap resolveClientId and normSession keep.
 * Anything else is refused with `permission_denied` and nothing is read or written.
 *
 * The two garbage-collection members delete rows across every caller, so they cross only with the arguments delta itself
 * passes (GC_AGE_DAYS and MAX_ROWS_PER_CLIENT): the same maintenance a remote first wake runs in process, nothing wider.
 */
import { opError } from '../../ops/contract.ts';
import { currentMemberClaim } from '../../member-claim.ts';
import { callerSessionKey } from '../../access/member-facts.ts';
import { MAX_ROWS_PER_CLIENT, GC_AGE_DAYS, resolveClientId } from '../../context/session-state.ts';

type Member = (...args: unknown[]) => Promise<unknown>;

/** The longest session id a row keeps (context/session-state.ts ID_MAX_LEN): a longer id is cut to it before it reaches a member. */
const SESSION_ID_MAX = 200;

function refused(member: string, reason: string, why: string): Error {
  const writes = member !== 'readDeltaSessionRow';
  return opError('permission_denied', `${member} was refused: ${why}, so nothing was ${writes ? 'written' : 'read'}.`,
    'A remote caller reads and advances only its own delta session; this is a client bug if it repeats.',
    { reason, retryable: false, detail: `member=${member} via=served ${writes ? 'written' : 'read'}=nothing` });
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** The client name a remote caller's cursor rows are stored under for `claim`, as the delta operation derives it. */
export function remoteSessionNamespace(claimClientId: string): string {
  const id = claimClientId.trim();
  // A caller with no client id of its own claims 'local' (member-claim.ts memberClaimOf) and keeps the shared 'remote' name.
  return resolveClientId(callerSessionKey(id && id !== 'local' ? id : 'remote'));
}

/** The call target for a session member on `engine`: the remote caller's checks first, else the member itself. */
export function sessionStatePolicy(member: string, plain: Member, isRemote: () => boolean): Member {
  return async (...args) => {
    if (!isRemote()) return plain(...args);
    const claim = currentMemberClaim();
    if (!claim) throw refused(member, 'claim_required', 'the call names no client it is for');
    if (member === 'ageOutSessionState' || member === 'capSessionStatePerClient') {
      const expected = member === 'ageOutSessionState' ? GC_AGE_DAYS : MAX_ROWS_PER_CLIENT;
      if (args.length !== 1 || args[0] !== expected) throw refused(member, 'gc_args', `its argument is not the ${expected} that delta passes`);
      return plain(...args);
    }
    const [source, client, session, write] = args;
    if (args.length !== (member === 'upsertSessionState' ? 4 : 3) || typeof source !== 'string' || typeof client !== 'string' || typeof session !== 'string') {
      throw refused(member, 'session_malformed', 'its arguments are not a source, a client and a session id');
    }
    if (member === 'upsertSessionState' && !isObject(write)) throw refused(member, 'session_malformed', 'its write is not an object');
    if (session.length === 0 || session.length > SESSION_ID_MAX) throw refused(member, 'session_malformed', `its session id is not 1 to ${SESSION_ID_MAX} characters`);
    if (source !== claim.sourceId || (claim.allowedSources !== null && !claim.allowedSources.includes(source))) {
      throw refused(member, 'session_out_of_scope', 'its source is not the caller\'s source');
    }
    if (client !== remoteSessionNamespace(claim.clientId)) throw refused(member, 'session_out_of_scope', 'its client is not the caller\'s own session namespace');
    return plain(...args);
  };
}
