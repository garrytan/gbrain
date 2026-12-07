/**
 * Multi-user lane L4, interface I-6: a session a multi-user server opens for one authenticated connection.
 *
 * The contract for the server (lane L3): the hello's bearer token goes to `openPrincipalSession(store, token)`, which
 * asks the store to verify the token against its own `access_tokens` records and admit it (rust/crates/gbrain-store/
 * src/scope.rs; napi `mintScope`). Every call of that connection then runs through `session.admit(member)` first, which
 * has the store revalidate the session against its current records (a revoke, a disabled member, a changed owner or a
 * narrowed grant refuses the next call) and checks the grant's scopes. `member` is a store member or an MCP operation
 * name (serve --http passes the tool name): an operation is admitted by its own declared scope, as serve --http admits
 * it on any engine (`operationScopesAllowed`), so a read-scope key runs read tools and refuses write and admin tools;
 * a store member that only reads runs under any grant; anything else needs the `write` scope.
 * The call's grant comes from `session.grant`, the store-verified token row read through the same grant model the
 * HTTP transport uses (grants/model.ts), never from anything else the client sent. `session.release()` when the
 * connection closes.
 *
 * Fail closed: a live key bound to an enabled member of a brain with a live owner member opens a session, and each call
 * runs as that member (the store's own privacy derivation for it); every other credential refuses `permission_denied`
 * with one message that names no case. Sessions exist only on a store in multi-user mode (I-0.v2).
 */
import { opError } from '../ops/contract.ts';
import { grantFromTokenRow, type PrincipalGrant } from '../grants/model.ts';
import { hasScope, operationScopesAllowed } from '../scope.ts';
import { operationsByName } from '../operations.ts';
import { ownerMemberOnlyReads } from './owner-ipc/routes.ts';
import { readView, type RustStore } from './store.ts';
import { storeMultiuser, withAccessStore } from './access-self-check.ts';
import { denied } from './session-refusal.ts';
import { remotePrivacyHatch, withCallerAccess, withoutCallerAccess, type CallerAccess } from '../search/private-visibility.ts';

export { denied };

/**
 * The member a caller passes to `run` to ask only whether the key is still live, bound and admitted to this session (the
 * store's check), with no scope of its own: an MCP resource request (served/http-session.ts), whose reads each keep their
 * own scope check. Not an operation name.
 */
export const SESSION_CHECK_MEMBER = 'session_check';

/** One authenticated connection's session. */
export interface PrincipalSession {
  /** The store-minted handle (opaque). */
  readonly handle: string;
  /** The verified token's grant (scopes, sources, operations, private-pages and private-facts axes). */
  readonly grant: PrincipalGrant;
  /** The member the verified token is bound to when the session opened (its row's member_id), or null. */
  readonly memberId: string | null;
  /** Revalidates the session and checks the grant's write ceiling before `member` runs. */
  admit(member: string): Promise<void>;
  /**
   * Runs one call of `member` for the principal: admits it, then runs `fn` under the caller record the store builds
   * for the principal (`scopeCallerRecord`) and in server mode, where every privacy policy is the store's derivation
   * alone. A caller record or policy the client sent never applies.
   */
  run<T>(member: string, opts: SessionCallOptions, fn: () => Promise<T>): Promise<T>;
  /** Forgets the session. */
  release(): void;
}

/** What a call adds to the store's caller record: whether it only reads, and the grant's private sources it may read. */
export interface SessionCallOptions {
  readOnly: boolean;
  privateReadableSources?: readonly string[];
  privateFactSources?: readonly string[];
}

/**
 * The refusal for a call that ran to the end but whose key, member or brain owner changed while it ran (the store's own
 * check, run again after the call): its result is withheld. A read wrote nothing; a write may already have committed
 * before the change was seen, and this code cannot undo a commit (the store's transaction read set closes the write side).
 */
export function movedDuringCall(readOnly: boolean) {
  return opError('permission_denied', readOnly
    ? 'The key or the brain owner changed while this call ran, so its result is withheld. The call only read; nothing was written.'
    : 'The key or the brain owner changed while this call ran, so its result is withheld. The call may already have written before the change was seen, and this server cannot undo a write that committed.',
  readOnly ? 'Connect with a live key bound to an enabled member of this brain and repeat the call.'
    : 'Read the brain to see whether the write landed before you repeat it, then connect with a live key bound to an enabled member of this brain.',
  { detail: `reason=grant_moved_during_call written=${readOnly ? 'nothing' : 'maybe'}` });
}

/**
 * Whether the store dropped the session when its check failed: only a refusal does (`settle_check` in the addon). A store
 * fault (`store_io`, `store_corrupt`) leaves the session in the store's capped table, so `release()` must still free it.
 */
function storeDropped(error: unknown): boolean {
  try { return (error as { code?: unknown } | null)?.code === 'permission_denied'; } catch { return false; }
}

/** Maps the store's refusal to the one `permission_denied` every session refusal gives. */
function asDenied(error: unknown, detail: string): never {
  if ((error as { code?: unknown } | null)?.code === 'permission_denied') throw denied(detail);
  throw error;
}

function asMoved(error: unknown, readOnly: boolean): never {
  if ((error as { code?: unknown } | null)?.code === 'permission_denied') throw movedDuringCall(readOnly);
  throw error;
}

/** Opens a session for `bearer` on `store`, or refuses `permission_denied`. */
export async function openPrincipalSession(store: RustStore, bearer: string, addon: object = {}): Promise<PrincipalSession> {
  if (!storeMultiuser(store)) throw denied('reason=multiuser_off');
  // Admission only reads (the token rows, the session table in memory), so it waits in the read lane, not behind writes.
  const brain = readView(store);
  let handle: string;
  let row: Record<string, unknown>;
  try {
    handle = String((await brain.mintScope(bearer) as { handle: string }).handle);
    row = await brain.scopeGrant(handle) as Record<string, unknown>;
  } catch (error) { asDenied(error, 'reason=mint'); }
  const grant = grantFromTokenRow(row as never);
  const writes = hasScope(grant.scopes, 'write');
  let released = false;
  const admit = async (member: string) => {
    if (released) throw denied('reason=released');
    try { await brain.checkScope(handle); } catch (error) { released ||= storeDropped(error); asDenied(error, `reason=revalidate member=${member}`); }
    // An operation by its own declared scope (never anything the client sent); a store member by whether it only reads.
    if (member === SESSION_CHECK_MEMBER) return;
    const op = Object.hasOwn(operationsByName, member) ? operationsByName[member] : undefined;
    if (op ? !operationScopesAllowed(grant.scopes, op) : !ownerMemberOnlyReads(member) && !writes) {
      throw denied(`reason=${op ? 'operation_scope' : 'read_only_grant'} member=${member}`);
    }
  };
  return {
    handle,
    grant,
    memberId: typeof row.member_id === 'string' ? row.member_id : null,
    admit,
    async run<T>(member: string, opts: SessionCallOptions, fn: () => Promise<T>): Promise<T> {
      await admit(member);
      let record: Record<string, unknown>;
      try {
        record = await brain.scopeCallerRecord(handle, {
          readOnly: opts.readOnly, privateReadableSources: [...opts.privateReadableSources ?? []],
          privateFactSources: [...opts.privateFactSources ?? []], processPrivacyRelaxed: remotePrivacyHatch(),
        }) as Record<string, unknown>;
        // A refused record leaves the session in the store's capped table (only a failed check removes it): free it here.
      } catch (error) { released = true; brain.releaseScope(handle); asDenied(error, `reason=record member=${member}`); }
      // The owner-only form's schema version is the store's own: the one in the record it built (A12).
      const version = (record.remotePolicy as { schemaVersion?: unknown } | undefined)?.schemaVersion;
      const storeSchemaVersion = typeof version === 'number' && Number.isInteger(version) ? version : null;
      const result = await withoutCallerAccess(() => withCallerAccess(record as Partial<CallerAccess>,
        () => withAccessStore(store, addon, fn, { server: true, storeSchemaVersion, scopeHandle: handle, readOnly: opts.readOnly })));
      // The store's check again once the call ended: a key revoked or rescoped, a member disabled or an owner moved mid-call
      // means the caller is not told it succeeded (an error the call itself raised passes unchanged above).
      try { await brain.checkScope(handle); } catch (error) { released ||= storeDropped(error); asMoved(error, opts.readOnly); }
      return result;
    },
    release() {
      if (released) return;
      released = true;
      brain.releaseScope(handle);
    },
  };
}
