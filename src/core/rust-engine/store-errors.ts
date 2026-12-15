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
 *  - `numeric_value_out_of_range`, `invalid_row_count_in_limit_clause` and `timestamp_out_of_range` are the errors Postgres raises
 *    for an integer sum past int4, a negative LIMIT and a time outside the stored range: the same message under SQLSTATE
 *    `22003`, `2201W` and `22008`.
 *  - `unsupported_unicode_escape` is the error Postgres raises for a NUL byte inside a `jsonb` parameter: the same message under
 *    SQLSTATE `22P05`.
 *  - `invalid_datetime_format`, `interval_field_overflow`, `invalid_text_representation`, `value_out_of_range`,
 *    `invalid_byte_sequence`, `datetime_field_overflow` and `invalid_time_zone_displacement` carry the message Postgres
 *    gives, the input text included, under SQLSTATE `22007`, `22015`, `22P02`, `22003`, `22021`, `22008` and `22009`.
 *  - Every other code stays on the original error, which already carries it (`invalid_slug`, `empty_overwrite`, ...).
 */
import { opError } from '../ops/contract.ts';
import { originAlreadyClaimed } from '../persistence/origin-guard.ts';
import { PageMissingError } from '../engine-errors.ts';
import { PageRevisionConflictError } from '../page-state/types.ts';
import { READ_ONLY_SQLSTATE } from '../postgres-engine/read-write-transactions.ts';
import { capabilityMissing } from './errors.ts';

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

/**
 * What Postgres and PGLite throw for a statement sent on a transaction a failed statement aborted: SQLSTATE `25P02`
 * (`in_failed_sql_transaction`) with this message. The settings member `markTransactionReadOnly` answers the store's
 * aborted-transaction refusal with it; the other members pass the store's error through.
 */
export function inFailedSqlTransaction(): Error {
  return Object.assign(new Error('current transaction is aborted, commands ignored until end of transaction block'), { code: '25P02' });
}

/** Maps what a transaction settings member's store call rejected with: the aborted refusal as Postgres words it, else `mapStoreError`. */
export function mapSettingsError(error: unknown, member: string): unknown {
  return isAbortedTransaction(error) ? inFailedSqlTransaction() : mapStoreError(error, { member });
}

/** True for the rejections that are about a page's revision, which the page members re-read before they map. */
export function isRevisionRejection(error: unknown): boolean {
  const code = storeErrorCode(error);
  return code === 'revision_conflict' || code === 'revision_required';
}

/** The errors the store raises under its own code, as `[SQLSTATE, message]` the SQL engines give for the same statement. */
const SQL_ERRORS = {
  numeric_value_out_of_range: ['22003', 'integer out of range'],
  invalid_row_count_in_limit_clause: ['2201W', 'LIMIT must not be negative'],
  timestamp_out_of_range: ['22008', 'timestamp out of range'],
  interval_out_of_range: ['22008', 'interval out of range'],
  unsupported_unicode_escape: ['22P05', 'unsupported Unicode escape sequence'],
} as const;
/** The errors the store raises under its own code with the SQL engines' message, the input text included: `[code] = SQLSTATE`. */
const SQL_ERRORS_WITH_TEXT = {
  invalid_datetime_format: '22007',
  interval_field_overflow: '22015',
  invalid_text_representation: '22P02',
  value_out_of_range: '22003',
  invalid_byte_sequence: '22021',
  datetime_field_overflow: '22008',
  invalid_time_zone_displacement: '22009',
} as const;

export function mapStoreError(error: unknown, ctx: StoreErrorContext): unknown {
  const code = storeErrorCode(error);
  const detail = error instanceof Error ? error.message : String(error);
  switch (code) {
    case 'store_closed':
      return opError('engine_closed', `The Rust engine's store is closed, so ${ctx.member} did not run.`,
        'Open the brain again with openEngine or connect() before calling it.', { detail: `member=${ctx.member}` });
    case 'store_locked':
      return opError('rust_store_locked', 'Another gbrain process or engine has this brain open, so the Rust engine opened nothing.',
        'Stop the other process that is using this brain, or disconnect the other engine, then try again.', { retryable: true, detail });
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
    case 'numeric_value_out_of_range':
    case 'invalid_row_count_in_limit_clause':
    case 'timestamp_out_of_range':
    case 'interval_out_of_range':
    case 'unsupported_unicode_escape':
      return Object.assign(new Error(SQL_ERRORS[code][1]), { code: SQL_ERRORS[code][0] });
    case 'invalid_datetime_format':
    case 'interval_field_overflow':
    case 'invalid_text_representation':
    case 'value_out_of_range':
    case 'invalid_byte_sequence':
    case 'datetime_field_overflow':
    case 'invalid_time_zone_displacement':
      return Object.assign(new Error(detail), { code: SQL_ERRORS_WITH_TEXT[code] });
    case 'unmodeled_input':
      if (ctx.member === 'listEffectRecoveries') return capabilityMissing('persistence_journal', ctx.member);
      return error;
    default:
      return error;
  }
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
