/**
 * Maps what the Rust store rejects with (an `Error` carrying a `code`, rust/README.md "Error codes") onto the errors
 * the same BrainEngine member throws on PGLite, so callers branch on one set of errors:
 *
 *  - `store_closed` is `engine_closed`; `store_locked` is `rust_store_locked`; `format_unknown`, `store_corrupt` and
 *    `store_io` are `rust_store_unreadable` with that reason.
 *  - `revision_conflict` and `revision_required` are `PageRevisionConflictError`; a missing page is the error
 *    PGLite's member throws (`PageMissingError` for addLink and addTimelineEntry).
 *  - `origin_claimed` is `page_identity_changed` with detail `origin_already_claimed`, PGLite's origin-guard refusal.
 *  - `read_only_transaction` is Postgres's refusal of a write in a READ ONLY transaction: code `25006`
 *    (`read_only_sql_transaction`), message `cannot execute <member> in a read-only transaction`.
 *  - `page_ambiguous` is `PageSnapshotAmbiguousError`, what readPageSnapshot throws under `requireUnambiguous`.
 *  - A `constraint_violation` that names a unique index of the facts table (`idx_facts_ontology_stint_dedup`,
 *    `idx_facts_fence_key`) is the error Postgres and PGLite raise for it: SQLSTATE `23505` in `code`, the same message,
 *    and the constraint, table and schema names. The Postgres `detail` line (the key values) is not reproduced.
 *  - `engine_capability_missing` is a guarantee the store cannot give (today `serialized_transactions`, which every lock
 *    skip asserts): `capabilityMissing` with the capability and site the store's message names.
 *  - `timeout` (multi-user mode only: a deadline passed in the store) is the `timeout` operation error with the reason
 *    the store's message starts with (`transaction_deadline`, `key_wait`); nothing was committed.
 *  - `managed_writer_guard` is the managed writer trigger's refusal (`gbrain_require_managed_writer`, SQLSTATE `P0001`)
 *    with the trigger's message, table, constraint and DETAIL, read from the store's JSON message.
 *  - `lease_lost` has two messages: multi-user mode's lease fence sends JSON (`leaseLostError`, the typed `lease_lost`
 *    operation error with its reason); the managed write's drain-lease fence sends the lock id, which is `LockStolenError`
 *    for the lock the store names: a lock row a fence of this transaction read changed before the write (Postgres's
 *    fence holds the row, so it cannot).
 *  - `engine_swap_write_fenced` is the typed refusal of the same name: an engine swap run fences the store until its
 *    route probe passes (rust/docs/store/swap-fence.md). It names the member and the run, never a value.
 *  - Every other code stays on the original error, which already carries it (`invalid_slug`, `empty_overwrite`, ...).
 */
import { ENGINE_CAPABILITIES, type Capability } from '../engine-capabilities.ts';
import { opError } from '../ops/contract.ts';
import { originAlreadyClaimed } from '../persistence/origin-guard.ts';
import { LockStolenError } from '../db-lock.ts';
import { PageMissingError } from '../engine-errors.ts';
import { PageRevisionConflictError, PageSnapshotAmbiguousError } from '../page-state/types.ts';
import { READ_ONLY_SQLSTATE } from '../postgres-engine/read-write-transactions.ts';
import { capabilityMissing } from './errors.ts';
import { RUST_ENGINE_MEMBERS } from './members.ts';

export interface StoreErrorContext {
  member: string;
  slug?: string;
  sourceId?: string;
  /** What the caller expected, for `revision_conflict` and `revision_required`. */
  expectedRevision?: string | null;
  /** The page's current revision, read after the rejection; `null` when there is none. */
  currentRevision?: string | null;
}

export function storeErrorCode(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' ? code : undefined;
}

/**
 * True for the store's refusal of a call on a transaction a panic or a failed undo left rollback-only (`invalid_state`,
 * message `the transaction is aborted: ...`; rust/docs/store/transactions.md). A member that maps its own
 * `invalid_state` refusal passes this one through unchanged.
 */
export function isAbortedTransaction(error: unknown): boolean {
  return storeErrorCode(error) === 'invalid_state' && error instanceof Error && error.message.startsWith('the transaction is aborted:');
}

/** True for the rejections that are about a page's revision, which the page members re-read before they map. */
export function isRevisionRejection(error: unknown): boolean {
  const code = storeErrorCode(error);
  return code === 'revision_conflict' || code === 'revision_required';
}

export function mapStoreError(error: unknown, ctx: StoreErrorContext): unknown {
  const code = storeErrorCode(error);
  const detail = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'store_closed':
      return opError('engine_closed', `The Rust engine's store is closed, so ${ctx.member} did not run.`,
        'Open the brain again with openEngine or connect() before calling it.', { detail: `member=${ctx.member}` });
    case 'store_missing':
      // The store's own last line (the CLI's connect refuses first, src/core/engine-connect.ts): a store that must be
      // there was not, and the open created nothing.
      return opError('brain_missing', `The Rust store is not there (an unmounted drive or a moved folder?), so ${ctx.member} did not open it. Nothing was created there.`,
        'Mount or move the brain back, or point `database_path` in the gbrain config at where it lives now.', { reason: 'missing_brain', detail });
    case 'store_locked':
      return opError('rust_store_locked', 'Another gbrain process or engine has this brain open, so the Rust engine opened nothing.',
        'Stop the other process that is using this brain, or disconnect the other engine, then try again.', { retryable: true, detail });
    case 'engine_swap_write_fenced':
      return swapWriteFenced(detail, ctx);
    case 'format_unknown':
    case 'store_corrupt':
    case 'store_io':
      return opError('rust_store_unreadable', `The Rust store could not complete ${ctx.member}: ${detail}`,
        'Check the brain directory and the disk. For a newer format, upgrade gbrain; for damaged records, restore a backup.', { reason: code, detail });
    case 'revision_conflict':
    case 'revision_required':
      return new PageRevisionConflictError(code === 'revision_required' ? undefined : (ctx.expectedRevision ?? null), ctx.currentRevision ?? null);
    case 'page_not_found':
      return pageNotFound(error, ctx);
    case 'origin_claimed':
      return originClaimed(error);
    case 'read_only_transaction':
      return Object.assign(new Error(`cannot execute ${ctx.member} in a read-only transaction`), { code: READ_ONLY_SQLSTATE });
    case 'page_ambiguous':
      return new PageSnapshotAmbiguousError();
    case 'constraint_violation':
      return factsUniqueViolation(error);
    case 'timeout':
      return storeTimeout(detail, ctx.member);
    case 'lease_lost': {
      // A lease fence failed: nothing was written. Multi-user mode's fence (rust/crates/gbrain-store/src/leases.rs) sends a
      // JSON message, which leaseLostError reads; the managed write's drain-lease fence (write_scope.rs) sends the lock id.
      const lost = leaseLostError(error);
      return lost !== error ? lost : new LockStolenError(detail, `the lock row ${detail} that this transaction fenced changed before its write`);
    }
    case 'guest_source_guard:pages':
    case 'guest_source_guard:facts':
    case 'guest_source_guard:takes':
    case 'guest_source_guard:timeline_entries':
      return guestSourceGuard(error, code.slice('guest_source_guard:'.length));
    case 'engine_capability_missing':
      // A guarantee the store cannot give (Store::assert_serialized_transactions): `<capability>: <site> ...`.
      return storeCapabilityRefusal(ctx.member, detail);
    case 'managed_writer_guard':
      return managedWriterGuard(error);
    case 'unmodeled_input':
      // An input the store does not read as Postgres does: refused by name, before anything is written.
      return refusalFor(ctx.member, detail);
    default:
      return error;
  }
}

/**
 * The `lease_lost` reasons the store sends (`leases::LostReason`). `fence_missing` is retired: a protected call with no
 * fence is no longer refused for lacking one, but a receipt an older build wrote may carry it, so it still parses.
 */
export const LEASE_LOST_REASONS = ['not_found', 'epoch_moved', 'released', 'expired', 'claim_epoch_mismatch', 'held_by_another', 'fence_missing'] as const;
export type LeaseLostReason = typeof LEASE_LOST_REASONS[number];

/** The store's `lease_lost` message as `opError('lease_lost')` with its reason, or the error unchanged. */
export function leaseLostError(error: unknown): unknown {
  let at: { reason?: string; name?: string; epoch?: number; current_epoch?: number | null };
  try { at = JSON.parse(error instanceof Error ? error.message : ''); } catch { return error; }
  const reason = (LEASE_LOST_REASONS as readonly string[]).includes(String(at.reason)) ? String(at.reason) : 'epoch_moved';
  return opError('lease_lost',
    `The lease "${at.name ?? ''}" at epoch ${at.epoch ?? '?'} no longer fences this write (${reason}), so nothing was written.`,
    'Stop the work this lease protected, take the lease again (a new epoch) and re-read the state before writing.',
    { reason, detail: `name=${at.name ?? ''} epoch=${at.epoch ?? ''} current_epoch=${at.current_epoch ?? 'unknown'}` });
}

/**
 * A guest-source rule of the trust trigger (rust/crates/gbrain-store/src/guest_sources.rs): the error the trigger
 * raises, SQLSTATE `P0001` with the same message, constraint `guest_source_guard`, the table, and the trigger function
 * in `where`, so persistence/publication-failure.ts reads it as it reads the SQL engines' refusal.
 */
function guestSourceGuard(error: unknown, table: string): Error {
  const message = error instanceof Error ? error.message : String(error);
  return Object.assign(new Error(message), {
    severity: 'ERROR', code: 'P0001', schema_name: 'public', table_name: table, constraint_name: 'guest_source_guard',
    where: 'PL/pgSQL function gbrain_stamp_trust_tier() line 1 at RAISE',
  });
}

/** The store's own capability refusal: the capability and site its message names, under `member`. */
function storeCapabilityRefusal(member: string, message: string): Error {
  const named = /^([a-z_]+): (\S+)/.exec(message);
  const capability = named && (ENGINE_CAPABILITIES as readonly string[]).includes(named[1]!) ? named[1] as Capability : 'serialized_transactions';
  return capabilityMissing(capability, named ? `${member} (${named[2]})` : member);
}

/**
 * The managed writer guard (rust/crates/gbrain-store/src/write_scope.rs): the error the trigger raises, SQLSTATE `P0001`
 * with its message, table, constraint and DETAIL, so persistence/publication-failure.ts reads it as it reads the SQL
 * engines' refusal. The store's message is JSON: `{ message, table, constraint, detail }`.
 */
function managedWriterGuard(error: unknown): unknown {
  let at: { message: string; table: string; constraint: string; detail: string };
  try {
    at = JSON.parse(error instanceof Error ? error.message : '') as typeof at;
  } catch {
    return error;
  }
  return Object.assign(new Error(at.message), {
    severity: 'ERROR', code: 'P0001', schema_name: 'public', table_name: at.table, constraint_name: at.constraint, detail: at.detail,
    where: 'PL/pgSQL function gbrain_require_managed_writer() line 1 at RAISE',
  });
}

/** `engine_capability_missing` for `member`, under the capability the member table gives it, naming what was refused. */
function refusalFor(member: string, what: string): Error {
  return capabilityMissing((RUST_ENGINE_MEMBERS as Record<string, string>)[member] as Capability, `${member} (${what})`);
}

/** The unique indexes of the facts table the store enforces, by the name Postgres reports. */
const FACTS_UNIQUE_INDEXES: ReadonlySet<string> = new Set(['idx_facts_ontology_stint_dedup', 'idx_facts_fence_key']);

/** SQLSTATE `unique_violation`. */
export const UNIQUE_VIOLATION_SQLSTATE = '23505';

function factsUniqueViolation(error: unknown): unknown {
  const message = error instanceof Error ? error.message : '';
  const named = /^duplicate key value violates unique constraint "(.+)"$/s.exec(message);
  if (!named || !FACTS_UNIQUE_INDEXES.has(named[1]!)) return error;
  return Object.assign(new Error(message), {
    severity: 'ERROR', code: UNIQUE_VIOLATION_SQLSTATE, schema_name: 'public', table_name: 'facts', constraint_name: named[1],
  });
}

function pageNotFound(error: unknown, ctx: StoreErrorContext): unknown {
  const slug = ctx.slug ?? '';
  const sourceId = ctx.sourceId ?? 'default';
  if (ctx.member === 'addTimelineEntry') return new PageMissingError('addTimelineEntry', 'page', slug, sourceId);
  if (ctx.member === 'addLink') {
    // The store's message names the endpoint and the page it could not find: `addLink failed: to page "x" (source=default) not found`.
    const named = /failed: (from|to) page "(.*)" \(source=(.*)\) not found$/s.exec(error instanceof Error ? error.message : '');
    return named ? new PageMissingError('addLink', named[1] as 'from' | 'to', named[2]!, named[3]!) : error;
  }
  if (ctx.member === 'addTag' || ctx.member === 'createVersion') {
    return new Error(`${ctx.member} failed: page "${slug}" (source=${sourceId}) not found`);
  }
  return error;
}

/** The store's message is JSON: `{ source_id, source_path, holders, slug }` (rust/README.md "Error codes"). */
function originClaimed(error: unknown): unknown {
  try {
    const at = JSON.parse(error instanceof Error ? error.message : '') as { source_id: string; source_path: string; holders: string[]; slug: string };
    return originAlreadyClaimed(at.source_id, at.source_path, at.holders, at.slug);
  } catch {
    return error;
  }
}

/** The reasons a store `timeout` message starts with (`gbrain_store::error::TIMEOUT`). */
const STORE_TIMEOUT_REASONS = new Set(['transaction_deadline', 'key_wait']);

/** A store `timeout`: its reason decoded from the message prefix, with what happened and what to do. */
function storeTimeout(message: string, member: string): unknown {
  const match = /^([a-z_]+): /.exec(message);
  const reason = match && STORE_TIMEOUT_REASONS.has(match[1]!) ? match[1]! : 'transaction_deadline';
  const what = reason === 'key_wait'
    ? `${member} waited for a key another writer holds past its deadline`
    : `${member} ran past its transaction deadline`;
  return opError('timeout', `${what}, so nothing was committed (ids it took may be skipped).`,
    'Retry the call; if it keeps timing out, give it a longer deadline or retry when fewer writers use the same pages.',
    { reason, detail: `member=${member} written=nothing` });
}

/**
 * `engine_swap_write_fenced`: this write did not happen. A compound operation may have made writes before it. The
 * recovery runs on the brain's host (the swap holds it): read the run, then resume it, which either finishes the swap
 * or keeps the old engine. A remote client cannot run either, so it relays the fix to that host's operator.
 */
function swapWriteFenced(detail: string, ctx: StoreErrorContext): unknown {
  const run = /run ([A-Za-z0-9_-]{1,64})/.exec(detail)?.[1] ?? null;
  return opError('engine_swap_write_fenced',
    `An engine swap${run ? ` (run ${run})` : ''} fences this brain's Rust store until its route probe passes, so ${ctx.member} wrote nothing.`,
    'On the brain\'s host, read the run with `gbrain engine swap --status --json`, then finish it with `gbrain engine swap --to rust --resume`. Retry the write after the run reports succeeded.',
    {
      retryable: false, detail: `member=${ctx.member}${run ? ` run=${run}` : ''}`, docs: 'docs/guides/engine-swap.md#write-fence',
      fix: { argv: ['gbrain', 'engine', 'swap', '--status', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Reads the swap run that holds the fence, on the brain\'s host, without opening the brain.' },
    });
}
