//! Store errors. Every error carries a stable `code` string; the binding passes it to JavaScript
//! unchanged. The codes are listed in `rust/README.md`.

use std::fmt;

pub type Result<T> = std::result::Result<T, StoreError>;

/// Another process (or another handle in this process) owns the brain.
pub const STORE_LOCKED: &str = "store_locked";
/// `open_dir` with `OpenOptions::create_missing` false found no brain in the directory (no `FORMAT`, no record file):
/// nothing was created.
pub const STORE_MISSING: &str = "store_missing";
/// `FORMAT` or the format record is not a version this build reads and writes.
pub const FORMAT_UNKNOWN: &str = "format_unknown";
/// The file system or the storage engine failed. The write that hit it did not commit.
pub const STORE_IO: &str = "store_io";
/// The records on disk do not pass the storage engine's own checks.
pub const STORE_CORRUPT: &str = "store_corrupt";
/// The handle was closed.
pub const STORE_CLOSED: &str = "store_closed";
/// A caller's argument is malformed (bad slug, bad revision text, wrong JSON shape).
pub const INVALID_ARGUMENT: &str = "invalid_argument";
/// The slug failed `validateSlug`.
pub const INVALID_SLUG: &str = "invalid_slug";
/// The named source does not exist.
pub const SOURCE_NOT_FOUND: &str = "source_not_found";
/// `expectedRevision` does not match the stored page.
pub const REVISION_CONFLICT: &str = "revision_conflict";
/// The caller gave no `expectedRevision` and the page already exists (`revision_required`).
pub const REVISION_REQUIRED: &str = "revision_required";
/// The named page does not exist (only where PGLite throws instead of returning null).
pub const PAGE_NOT_FOUND: &str = "page_not_found";
/// `readPageSnapshot` under `requireUnambiguous` found more than one readable page for the
/// identifier (PGLite's `PageSnapshotAmbiguousError`).
pub const PAGE_AMBIGUOUS: &str = "page_ambiguous";
/// The write breaks a table constraint that PGLite enforces (a CHECK list or a unique key). The
/// whole write rolls back.
pub const CONSTRAINT_VIOLATION: &str = "constraint_violation";
/// The write would make a page a second live page of its source recording one `source_path`.
/// The message is a JSON object: `source_id`, `source_path`, `holders` (the live pages that
/// record it, by slug) and `slug` (the page written). Nothing was written.
pub const ORIGIN_CLAIMED: &str = "origin_claimed";
/// The write replaces a non-empty page with an empty one and did not ask for it.
pub const EMPTY_OVERWRITE: &str = "empty_overwrite";
/// A request id was used for a different write.
pub const IDEMPOTENCY_CONFLICT: &str = "idempotency_conflict";
/// The journal refused to admit another write (too many outstanding).
pub const ADMISSION_REFUSED: &str = "admission_refused";
/// The brain has no persistence metadata row.
pub const WRITER_NOT_INITIALIZED: &str = "writer_not_initialized";
/// A local writer registration was revoked, or its lane or credential does not match.
pub const WRITER_REJECTED: &str = "writer_rejected";
/// The source was replaced (its incarnation changed) after the caller read it.
pub const SOURCE_CHANGED: &str = "source_changed";
/// A journal request is not in a state that allows the call.
pub const INVALID_STATE: &str = "invalid_state";
/// The store is fenced by an engine swap run until its route probe passes (`swap_fence.rs`). Nothing
/// was written.
pub const ENGINE_SWAP_WRITE_FENCED: &str = "engine_swap_write_fenced";
/// Internal: an optimistic write transaction read something another transaction changed before
/// it committed. `Store::write` runs the transaction again; callers do not see this code unless
/// a write keeps losing until its retry budget is spent.
pub const WRITE_CONFLICT: &str = "write_conflict";
/// The brain is a shadow store the v0.60.766.0 Rust addon wrote (store format 5) and holds a record this
/// build cannot carry over to its own shape (`seed/format_5.rs`); nothing was changed. The message names the
/// record and the re-seed steps.
pub const SHADOW_RESEED_REQUIRED: &str = "shadow_reseed_required";
/// A restore changed nothing because the store holds work or state it cannot make safe: the message
/// names the first blocker (`pending_requests`, `recovery_required`, `purge_replay` or
/// `unclassified_state`) and its count.
pub const RESTORE_REFUSED: &str = "restore_refused";
/// A write inside a read-only transaction (Postgres SQLSTATE 25006, `read_only_sql_transaction`).
pub const READ_ONLY_TRANSACTION: &str = "read_only_transaction";
/// An input written in a form the store does not read the way Postgres does (a resolved date with
/// a zone it does not know). Nothing was written; the engine refuses the call by name.
pub const UNMODELED_INPUT: &str = "unmodeled_input";

/// A number the store computes does not fit the integer column it belongs to (Postgres SQLSTATE 22003,
/// `numeric_value_out_of_range`). Nothing was written; the engine raises the SQL error code.
pub const NUMERIC_VALUE_OUT_OF_RANGE: &str = "numeric_value_out_of_range";
/// A `LIMIT` below zero (Postgres SQLSTATE 2201W, `invalid_row_count_in_limit_clause`, "LIMIT must not be negative").
/// Nothing was read; the engine raises the SQL error code. A limit of zero is a legal, empty answer.
pub const INVALID_ROW_COUNT_IN_LIMIT_CLAUSE: &str = "invalid_row_count_in_limit_clause";
/// A date or time the store computes is outside the range Postgres stores (SQLSTATE 22008, `datetime_field_overflow`,
/// "timestamp out of range"). Nothing was written; the engine raises the SQL error code.
pub const TIMESTAMP_OUT_OF_RANGE: &str = "timestamp_out_of_range";
/// An interval the store computes is outside the range Postgres stores (SQLSTATE 22008, "interval out of range").
/// Nothing was written; the engine raises the SQL error code.
pub const INTERVAL_OUT_OF_RANGE: &str = "interval_out_of_range";
/// A text an interval cast cannot read (Postgres SQLSTATE 22007, `invalid_datetime_format`). The message is the one
/// Postgres gives, the text included; the engine raises the SQL error code with it.
pub const INVALID_DATETIME_FORMAT: &str = "invalid_datetime_format";
/// An interval field that does not fit its integer (Postgres SQLSTATE 22015, `interval_field_overflow`). The message is
/// the one Postgres gives, the text included; the engine raises the SQL error code with it.
pub const INTERVAL_FIELD_OVERFLOW: &str = "interval_field_overflow";
/// A text parameter holds a NUL byte (Postgres SQLSTATE 22021, `character_not_in_repertoire`, `invalid byte sequence for
/// encoding "UTF8": 0x00`). The message is the one Postgres gives; the engine raises the SQL error code with it.
pub const INVALID_BYTE_SEQUENCE: &str = "invalid_byte_sequence";
/// A date or time text with a field past its range, or a timestamp outside the range Postgres stores (SQLSTATE 22008,
/// `datetime_field_overflow`: `date/time field value out of range: "<text>"`, `timestamp out of range: "<text>"`). The
/// message is the one Postgres gives, the text included; the engine raises the SQL error code with it.
pub const DATETIME_FIELD_OVERFLOW: &str = "datetime_field_overflow";
/// A timestamp text whose zone is beyond +/-15:59:59 (SQLSTATE 22009, `invalid_time_zone_displacement_value`,
/// `time zone displacement out of range: "<text>"`). The message is the one Postgres gives, the text included; the engine
/// raises the SQL error code with it.
pub const INVALID_TIME_ZONE_DISPLACEMENT: &str = "invalid_time_zone_displacement";
/// A text an integer cast cannot read (Postgres SQLSTATE 22P02, `invalid_text_representation`). The message is the one
/// Postgres gives, the text included; the engine raises the SQL error code with it.
pub const INVALID_TEXT_REPRESENTATION: &str = "invalid_text_representation";
/// A text an integer cast reads past the range of its type (Postgres SQLSTATE 22003, `numeric_value_out_of_range`,
/// `value "<text>" is out of range for type <type>`). The message is the one Postgres gives, the text included; the
/// engine raises the SQL error code with it.
pub const VALUE_OUT_OF_RANGE: &str = "value_out_of_range";
/// One write names the same row twice (Postgres SQLSTATE 21000, `cardinality_violation`, `ON CONFLICT DO UPDATE command
/// cannot affect row a second time`): a chunk write that gives one `chunk_index` more than once. The message is the one
/// Postgres gives. Nothing was written; the engine raises the SQL error code.
pub const CARDINALITY_VIOLATION: &str = "cardinality_violation";

/// A store snapshot was cancelled (`snapshot.rs`). It removed what it had written and released
/// its read before this error returned.
pub const SNAPSHOT_CANCELLED: &str = "snapshot_cancelled";

/// A write to a row of a managed brain that its writer's scope does not cover (`write_scope.rs`,
/// the SQL engines' `managed_writer_guard` trigger). The message is JSON
/// `{message, table, constraint, detail}`; nothing was written.
pub const MANAGED_WRITER_GUARD: &str = "managed_writer_guard";
/// A write whose transaction passed a drain lease fence while the lock expired, was released or
/// was taken by another holder (`write_scope.rs`). The message is the lock id; nothing was written.
pub const LEASE_LOST: &str = "lease_lost";
/// An open that keeps the format number (`OpenOptions::keep_seed_format`) found a store this build would upgrade: one an
/// older build wrote, a partial seed or not. No record was written, so the build that wrote it still opens it (a
/// record file a crash left open gets redb's own recovery first, which rewrites pages but no record). The message names
/// the store's format number and this build's.
pub const FORMAT_UPGRADE_REFUSED: &str = "format_upgrade_refused";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoreError {
    pub code: &'static str,
    pub message: String,
}

impl StoreError {
    pub fn new(code: &'static str, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }

    pub fn invalid(message: impl Into<String>) -> Self {
        Self::new(INVALID_ARGUMENT, message)
    }

    pub fn io(message: impl Into<String>) -> Self {
        Self::new(STORE_IO, message)
    }

    /// Whether the file system or the storage engine failed (`store_io`, `store_corrupt`), as
    /// against a record the caller's data does not fit. A failure like this says nothing about
    /// any one record, so a step that turns a bad record into a refusal must pass it on as it is.
    pub fn is_storage_failure(&self) -> bool {
        matches!(self.code, STORE_IO | STORE_CORRUPT)
    }
}

impl fmt::Display for StoreError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}: {}", self.code, self.message)
    }
}

impl std::error::Error for StoreError {}

impl From<serde_json::Error> for StoreError {
    fn from(error: serde_json::Error) -> Self {
        Self::new(
            STORE_CORRUPT,
            format!("a stored record is not valid JSON: {error}"),
        )
    }
}
