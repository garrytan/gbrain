/**
 * Multi-user Rust over HTTP (rust-engine/served/http-session.ts; design note I-6): a remote call in the store session the
 * request's bearer token opened runs in `session.run`, under the caller record the store builds. The record dispatch.ts
 * would build, and the access_control refusal, do not apply to it.
 */
import type { BrainEngine } from '../core/engine.ts';
import { audienceInArguments } from '../core/access/audience.ts';
import { ACTOR_ARGUMENT } from '../core/access/actor-model.ts';
import { boundIdentity } from '../core/access/caller.ts';
import { boundMemberId, memberFloorScope, type ReadScopeOpts } from '../core/access/member-sources.ts';
import { ownerMemberId } from '../core/access/owner.ts';
import { collectReturnedPages, recordAccessRead, resultCode } from '../core/access/read-log.ts';
import { readRoomDeclaration } from '../core/access/room.ts';
import { opError, type OperationError } from '../core/ops/contract.ts';
import type { DispatchOpts } from './dispatch.ts';

export interface PrincipalSessionRunner {
  /** The member the session's key is bound to (principal-session.ts); absent on a front that opens no store session. */
  readonly memberId?: string | null;
  run<T>(member: string, opts: { readOnly: boolean; privateReadableSources?: readonly string[]; privateFactSources?: readonly string[] }, fn: () => Promise<T>): Promise<T>;
}

/** Runs one call in the session, with the grant's private sources a read may use. */
export function runInSession<T>(session: PrincipalSessionRunner, name: string, readOnly: boolean, privateSources: readonly string[] | undefined,
  privateFactSources: readonly string[] | undefined, fn: () => Promise<T>): Promise<T> {
  return session.run(name, { readOnly, privateReadableSources: privateSources ?? [], privateFactSources: privateFactSources ?? [] }, fn);
}

/** The member the call's credential (or, unauthenticated over stdio, the stdio member) is bound to, as the ordinary read path looks it up. */
export const floorMember = (engine: BrainEngine, opts: DispatchOpts) => async (): Promise<string | null> =>
  boundMemberId(await boundIdentity(engine, opts.auth, opts.transport, opts.transport === 'stdio' && !opts.auth ? opts.stdioMember : undefined));

type ToolResultLike = { isError?: boolean; content?: Array<{ text?: string }> };

/**
 * Runs one call in the session. A read first takes the narrowing the ordinary path gives a member's no-source-list key (another
 * member's personal source leaves its federated floor, memberFloorScope), outside the session, so both paths read the same sources.
 * A read logged as the ordinary path logs it (`call.logRead`: a non-mutating call whose caller did not turn the log off) by a
 * session bound to a member other than the owner records that member and the pages it returned (access/read-log.ts), so
 * `gbrain access who-read` shows it; the owner's reads are not logged on either path.
 */
export async function runSessionCall<T extends ReadScopeOpts, R extends ToolResultLike>(session: PrincipalSessionRunner, engine: BrainEngine, name: string,
  call: { readOnly: boolean; readScope: boolean; privateSources: readonly string[] | undefined; privateFactSources: readonly string[] | undefined; logRead?: { transport: string } },
  resolved: T, member: () => Promise<string | null>, fn: (scoped: T) => Promise<R>): Promise<R> {
  const scoped = call.readScope ? await memberFloorScope(engine, resolved, member) : resolved;
  const reader = call.logRead && typeof session.memberId === 'string' && session.memberId !== await ownerMemberId(engine) ? session.memberId : null;
  if (!reader || !call.logRead) return runInSession(session, name, call.readOnly, call.privateSources, call.privateFactSources, () => fn(scoped));
  const { transport } = call.logRead;
  return runInSession(session, name, call.readOnly, call.privateSources, call.privateFactSources, async () => {
    const { value, pageIds } = await collectReturnedPages(true, () => fn(scoped));
    recordAccessRead(engine, { member: reader, audience: null, operation: name, transport, result_code: resultCode(value), page_ids: pageIds });
    return value;
  });
}

/**
 * A request in a multi-user Rust session that names another identity (an actor, an audience, an on-behalf-of person, a
 * guest or a room): refused, because the store session does not model them yet and ignoring them could widen access.
 * `args` are the call's arguments as sent: an audience, a room or an actor named there, or an audience, a guest or a room
 * in the request-level `_meta` (present at all, even malformed), is refused the same way, since the session would answer
 * the call unmarked with the member's own notes.
 */
export function sessionHeaderRefusal(opts: DispatchOpts, args?: Record<string, unknown>): OperationError | null {
  const meta = [opts.onBehalfOf, opts.guest, opts.room].map(c => (c as { requestMeta?: unknown } | undefined)?.requestMeta)
    .find(m => m !== null && typeof m === 'object' && !Array.isArray(m)) as Record<string, unknown> | undefined;
  const inArguments = (!!args && (audienceInArguments(args) || Object.prototype.hasOwnProperty.call(args, ACTOR_ARGUMENT)))
    || readRoomDeclaration(opts.room, args).declaration !== null
    || (!!meta && (Object.prototype.hasOwnProperty.call(meta, 'on_behalf_of') || Object.prototype.hasOwnProperty.call(meta, 'guest')));
  if (inArguments) {
    return opError('permission_denied', 'A multi-user session on this brain runs each call as its own key\'s member only, so a call that names another person, audience or room in its arguments is refused.',
      'Send the call without on_behalf_of, acting_user, guest or room, in its arguments or its request _meta.', { detail: 'reason=session_identity_argument' });
  }
  const named = [opts.actor?.header, opts.actor?.audience, (opts.onBehalfOf as { header?: unknown } | undefined)?.header,
    (opts.guest as { header?: unknown } | undefined)?.header, (opts.room as { header?: unknown } | undefined)?.header];
  // A header sent empty is present, as parseAudience reads it: refused, never read as no header (an absent one is undefined).
  if (!named.some(v => typeof v === 'string') && !opts.enforcedMember) return null;
  return opError('permission_denied', 'A multi-user session on this brain runs each call as its own key\'s member only, so a request that names another person, audience, guest or room is refused.',
    'Send the request without x-qm-actor, audience, on-behalf-of, guest or room headers.', { detail: 'reason=session_identity_header' });
}

