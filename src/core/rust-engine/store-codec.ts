/**
 * Converts what the Rust store returns into the shapes the BrainEngine members return on PGLite. The store speaks plain
 * JSON values (rust/README.md, "The brain store"): dates are ISO strings with microsecond precision, never `Date`.
 */

import { validDate } from '../valid-time.ts';
import { guardSegmentedBody } from '../page-body/page-shape.ts';
import { inTimelineColumnOrder } from '../timeline-columns.ts';

type Row = Record<string, unknown>;

/** An ISO string (or null/undefined) to a `Date`; null and undefined stay as they are. */
function reviveDate(value: unknown): unknown {
  return typeof value === 'string' ? new Date(value) : value;
}

/** A copy of `row` with the named date fields turned into `Date`. A field the row lacks stays absent. */
export function withDates<T extends object>(row: T, fields: readonly string[]): T {
  const out: Row = { ...(row as Row) };
  for (const field of fields) if (field in out) out[field] = reviveDate(out[field]);
  return out as T;
}

/** A `PageInput` or any write body with its `Date` values as ISO strings, which is what the store reads. */
export function withIsoDates<T extends object>(row: T): T {
  const out: Row = { ...(row as Row) };
  for (const [key, value] of Object.entries(out)) if (value instanceof Date) out[key] = value.toISOString();
  return out as T;
}

/** Every date column of `Page`, including `salience_touched_at`, which a family adds through the store's page-columns hook. */
const PAGE_DATES = ['created_at', 'updated_at', 'deleted_at', 'effective_date', 'ingested_at', 'salience_touched_at'] as const;

/**
 * What PGLite's page rows carry that the page record has no field for. A family that owns one of these columns adds it
 * through the store's page-columns hook (`page_columns.rs`); the store's value then replaces the default here, so no
 * family edits this list.
 */
const PAGE_ROW_DEFAULTS = { contextual_retrieval_mode: null, emotional_weight: 0, salience_touched_at: null, withheld_source_path: null } as const;

function pageDates(page: Row): Row {
  const { page_kind: _kind, ...rest } = page;
  return withDates(rest, PAGE_DATES);
}

/**
 * Nullable page fields (shared item 12, `PageText` in `rust/crates/gbrain-store/src/pages.rs`). The store sends a
 * segmented shell page's `compiled_truth` and `timeline` as null, the only page PGLite's `pages_body_storage_chk` lets
 * hold NULL there. PGLite's `rowToPage` reads them as `''` behind getters that throw `page_body_segmented`; this does
 * the same, last, because spreading a guarded page would run the getters. `content_hash` stays null, as PGLite's row
 * has it.
 */
function guardNullBody(page: Row): Row {
  if (page.compiled_truth !== null && page.timeline !== null) return page;
  return guardSegmentedBody({ ...page, compiled_truth: '', timeline: '' }, 'rowToPage');
}

/**
 * The page `putPage` returns. PGLite's `RETURNING` list names neither `source_path`, `deleted_at` nor `updated_at_iso`,
 * and its `emotional_weight` key is present and undefined.
 */
export function toPutPage<T extends object>(page: T): T {
  const { source_path: _path, deleted_at: _deleted, updated_at_iso: _iso, ...rest } = pageDates(page as Row);
  return { ...rest, emotional_weight: undefined } as T;
}

/**
 * The key order of PGLite's `rowToPage` (src/core/utils.ts). `get --json` prints the page object as is, so a page in
 * another key order is a byte difference. `test/rust-engine-store.test.ts` pins this list to `rowToPage`.
 */
const ROW_TO_PAGE_KEY_ORDER = [
  'id', 'slug', 'type', 'title', 'compiled_truth', 'timeline', 'frontmatter', 'content_hash', 'body_storage', 'body_bytes',
  'source_path', 'knowledge_revision', 'text_projection_revision', 'emotional_weight', 'created_at', 'updated_at',
  'updated_at_iso', 'deleted_at', 'effective_date', 'effective_date_source', 'import_filename', 'salience_touched_at',
  'source_kind', 'source_uri', 'withheld_source_path', 'ingested_via', 'ingested_at', 'contextual_retrieval_mode', 'source_id',
] as const;

/** `page` with the keys `rowToPage` emits first, in its order; any other key follows in the order it had. */
function inRowToPageOrder(page: Row): Row {
  const out: Row = {};
  for (const key of ROW_TO_PAGE_KEY_ORDER) if (key in page) out[key] = page[key];
  for (const [key, value] of Object.entries(page)) if (!(key in out)) out[key] = value;
  return out;
}

/** The page `getPage` and `readPageSnapshot` return: PGLite's row has the defaulted columns and no `updated_at_iso`. */
export function toGetPage<T extends object>(page: T): T {
  const { updated_at_iso: _iso, ...rest } = pageDates(page as Row);
  return guardNullBody(inRowToPageOrder({ ...PAGE_ROW_DEFAULTS, ...rest })) as T;
}

/** A row of `listPages`: the table's columns plus `updated_at_iso`. */
export function toListPage<T extends object>(page: T): T {
  return guardNullBody({ ...PAGE_ROW_DEFAULTS, ...pageDates(page as Row) }) as T;
}

/** The nullable columns of a chunk row, which PGLite returns as null when a chunk has no value. */
const CHUNK_DEFAULTS = {
  language: null, symbol_name: null, symbol_type: null, start_line: null, end_line: null, parent_symbol_path: null,
  doc_comment: null, symbol_name_qualified: null, projected_byte_start: null, projected_byte_end: null, token_count: null,
} as const;

/**
 * A chunk as PGLite's `getChunks` returns it: every nullable column present, `embedded_at` a Date, and the vector a
 * Float32Array when the read asked for it (null otherwise).
 */
export function toChunk<T extends object>(chunk: T): T {
  const row = { embedding: null, ...CHUNK_DEFAULTS, ...withDates(chunk, ['embedded_at']) } as Row;
  row.embedding = Array.isArray(row.embedding) ? new Float32Array(row.embedding as number[]) : null;
  return row as T;
}

/** The provenance columns PGLite's timeline rows carry and the store does not keep. */
const TIMELINE_DEFAULTS = {
  write_request_id: null, write_principal_kind: null, write_principal_id: null, last_write_request_id: null,
  last_write_principal_kind: null, last_write_principal_id: null, last_written_at: null, trust_tier: 'unknown', write_origin: null,
} as const;

/**
 * A timeline row, keyed in a fresh SQL brain's table order (timeline-columns.ts). The entry's `date` (a calendar day,
 * "2026-03-04") reads back as the Date at that day's midnight UTC, as PGLite's DATE column does, and the stamps read
 * back as Dates (milliseconds), as PGLite's timestamptz columns do.
 */
export function toTimelineEntry<T extends object>(entry: T): T {
  const merged = { ...TIMELINE_DEFAULTS, ...withDates(entry, ['created_at', 'last_written_at']) } as Record<string, unknown>;
  if (typeof merged.date === 'string') merged.date = new Date(`${merged.date.slice(0, 10)}T00:00:00.000Z`);
  return inTimelineColumnOrder(merged) as T;
}

/**
 * `getVersions` includes valid-time dates and the next write's reason. Only segmented versions carry
 * `content_hash` (null for an unpublished shell), whether or not the body was requested.
 */
export function toVersion<T extends object>(version: T): T {
  const { content_hash, ...rest } = withDates(version, ['snapshot_at']) as Row;
  if (rest.body_storage === 'segmented') rest.content_hash = content_hash ?? null;
  const frontmatter = (rest.frontmatter ?? {}) as Row;
  return { ...rest, replaced_because: rest.replaced_because ?? null, valid_from: validDate(frontmatter.valid_from), valid_until: validDate(frontmatter.valid_until) } as T;
}

/** `createVersion` returns the whole inserted row: the segmented generation's hash, or NULL for inline versions. */
export function toCreatedVersion<T extends object>(version: T): T {
  const { content_hash, ...rest } = withDates(version, ['snapshot_at']) as Row;
  return {
    archived_principal_id: null, archived_principal_kind: null, archived_write_request_id: null, body_bytes: null,
    body_generation: null, body_storage: 'inline', change_reason: null,
    content_hash: rest.body_storage === 'segmented' ? content_hash ?? null : null, successor_pruned: null,
    trust_tier: 'unknown', write_origin: null, write_principal_id: null, write_principal_kind: null, write_request_id: null,
    ...rest,
  } as T;
}

export function toSource<T extends object>(source: T): T {
  const { incarnation: _incarnation, ...rest } = source as Row;
  return withDates(rest as T, ['last_sync_at']);
}

const REQUEST_DATES = ['claim_expires_at', 'created_at', 'updated_at', 'completed_at', 'published_at', 'next_attempt_at'];

/** A stored write-journal request row as PGLite returns it: the timestamps as Dates, every other column as stored. */
export function requestRow<R extends object>(row: unknown): R | null {
  return row === null || row === undefined ? null : withDates(row as R, REQUEST_DATES);
}

/** The `timestamptz` columns of `minion_jobs`. */
const JOB_DATES = ['lock_until', 'delay_until', 'timeout_at', 'private_queue_lease_until', 'created_at', 'started_at', 'finished_at', 'updated_at'];

/** A stored `minion_jobs` row as PGLite returns it: the timestamps as Dates, every other column as stored. */
export function minionJobRow<R extends object>(row: R): R {
  return withDates(row, JOB_DATES);
}

/** A stored topology change row as PGLite returns it: created_at and updated_at as Dates. */
export function topologyRow<R extends object>(row: unknown): R | null {
  return row === null || row === undefined ? null : withDates(row as R, ['created_at', 'updated_at']);
}

/**
 * Postgres checks each text parameter's encoding before it reads any parameter's value, and refuses a NUL byte with
 * 22021; the store would refuse it with its own code, or read it. Called with the statement's text parameters.
 */
export function refuseNulText(...values: readonly string[]): void {
  if (values.some(value => value.includes('\0'))) throw Object.assign(new Error('invalid byte sequence for encoding "UTF8": 0x00'), { code: '22021' });
}

export function uuidText(value: string): string {
  const bare = value.startsWith('{') && value.endsWith('}') ? value.slice(1, -1) : value;
  if (!/^[0-9a-f]{4}(?:-?[0-9a-f]{4}){7}$/i.test(bare)) throw Object.assign(new Error(`invalid input syntax for type uuid: "${value}"`), { code: '22P02' });
  const hex = bare.replace(/-/g, '').toLowerCase();
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
