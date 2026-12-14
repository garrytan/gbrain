//! Vector search (core): an exact flat scan over the stored chunk and take vectors.
//!
//! Members: searchVector, searchTakesVector. `cosinesByChunkIds` is served beside the chunk
//! vector reads (`embeddings.rs`), with the scoring rule of this file (`served_cosine`).
//!
//! Keys: this family writes no records, so nothing lives under `keys::VECTOR` (`X`). The vectors
//! are the embeddings family's records (`B 'c'` chunk vectors, `B 't'` take vectors and the
//! `B 'g'` vector generation, `embeddings.rs`); this file only reads them, through
//! `scan_chunk_vectors`, `scan_take_vectors` and `vector_generation`.
//!
//! The contract is PGLite's (`src/core/search/vector-statement.ts`, `engine-sql/takes.ts`), with
//! the differences listed in `rust/docs/store/vectors.md`:
//! - There is no HNSW index: every stored vector is scored exactly. `searchVector` takes PGLite's
//!   candidate window over that exact order: the nearest `offset + max(limit * 5, 100)` admitted
//!   chunks by distance, then chunk id, keeps each page's best chunk among them, and widens the
//!   window x4 (at most three times, to at most `max(initial, 20000)`) while it is full and holds
//!   fewer than `offset + limit` pages, as `searchVectorPool` does.
//! - `searchVector` walks the chunks nearest first, reading each page once, until the window is
//!   full (`window_walk`); equal distances are ordered by the chunk id the index keeps, a batch at a time, so a run of
//!   equal distances reads its pages one at a time, only as far as the window takes them. When every vector fits the first window, the window holds every
//!   admitted chunk, so it reads pages in order of the best score each can reach and stops once
//!   the result is settled (`bounded_scan`). The full scan (`full_scan`) reads every page and is
//!   the reference both answer as.
//! - The score is the cosine of the stored float32 vectors, summed in float64 and kept in
//!   [-1, 1] as pgvector keeps it. A zero vector on either side gives NaN, which ranks above every
//!   number (Postgres orders NaN as the largest value).
//! - A query vector PGLite cannot parse, and an offset its LIMIT/OFFSET cannot take, refuse with
//!   `invalid_argument` and the PostgreSQL message.
//!
//! The decoded vectors and their norms are kept in a [`VectorIndex`]. A [`VectorCache`] holds one
//! per store (`Store::vectors`), keyed by the vector generation, so a search after a vector write
//! rebuilds it and a search with no write between reuses the decoded vectors.

use crate::chunks::{ChunkRecord, visible_chunks};
use crate::config::read_config;
use crate::embeddings::{
    StoredVector, scan_chunk_vectors, scan_take_vectors, text_hash, vector_generation,
};
use crate::error::{Result, StoreError};
use crate::facts::{OwnerOnlyCache, PrivacyPolicy};
use crate::generations::needs_rederive::page_marked;
use crate::js_number::js_number;
use crate::keyword::{DateBound, DateWindow, frontmatter_holds, parse_trust_floor};
use crate::kv::{KvRead, KvWrite};
use crate::pages::{PageRecord, read_page_by_id};
use crate::sources::read_source;
use crate::takes::{TakeRecord, all_takes, real_out};
use crate::trust::{TrustTier, activation_suppressed};
use crate::{Store, env::iso, keys};
use serde::Deserialize;
use serde_json::{Value, json};
use std::cmp::Ordering;
use std::collections::{BinaryHeap, HashMap};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering as AtomicOrdering};
use std::sync::{Arc, Mutex};

/// `limit` default of `searchVector` (`clampSearchLimit(opts.limit, 20, cap)`).
const DEFAULT_VECTOR_LIMIT: u64 = 20;
/// `limit` default of `searchTakesVector` (`clampSearchLimit(opts.limit, 30, 100)`).
const DEFAULT_TAKES_LIMIT: u64 = 30;
/// The hard-exclude prefixes `resolveHardExcludes` starts from, for a caller that sends none.
const DEFAULT_HARD_EXCLUDES: &[&str] = &["test/", "attachments/", ".raw/", "atoms/_"];
/// Frontmatter keys that hide a page whatever their value is (`buildVisibilityClause`).
const HIDING_FRONTMATTER_KEYS: &[&str] = &["quarantine", "pinned_question"];
/// `text_projection_revision` of a page whose pre-activation index is still served
/// (`ACTIVATION_SERVED_REVISION`, src/core/search/safe-chunks.ts).
const ACTIVATION_SERVED_REVISION: &str = "00000000-0000-0000-0000-000000000153";
/// `SAFE_FENCE_CHUNKER_VERSION` (src/core/search/safe-chunks.ts).
const SAFE_FENCE_CHUNKER_VERSION: i16 = 4;
/// A config row that, while present, hides every vector when no model is named.
const MIGRATION_STATE_KEY: &str = "embedding_migration.state";

/// `searchVector(embedding, opts)`, resolved by the TypeScript member: the limit is clamped,
/// the hard excludes, source scope and source factors are resolved, and the options this engine
/// cannot answer exactly have already refused.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct VectorSearchOptions {
    /// The clamped limit (default 20).
    pub limit: Option<u64>,
    /// `opts.offset || 0`: a number, or the text `Infinity` / `-Infinity` (JSON has no
    /// infinities).
    pub offset: Option<Value>,
    #[serde(rename = "type")]
    pub page_type: Option<String>,
    pub types: Option<Vec<String>>,
    pub exclude_slugs: Option<Vec<String>>,
    /// `frontmatterWhereClauses`: every entry must hold; an entry holds when the top-level field
    /// equals one of its values or is a list holding one (`keyword::frontmatter_holds`).
    #[serde(rename = "where")]
    pub where_fields: Vec<(String, Vec<Value>)>,
    /// `opts.where` was given, even as an empty object: the SQL builder reads any `where` as a narrowing and takes the
    /// bigint statement (`offset_form`), though an empty one adds no predicate.
    pub where_given: bool,
    /// The column holds more dimensions than an HNSW index takes (`hnswIndexExpected` is false): the SQL builder
    /// has no index walk for it and takes the bigint statement.
    pub unindexed_column: bool,
    /// `afterDate` / `beforeDate` with their `*Inclusive` flags, the bound in UTC microseconds
    /// (`search-filters.ts` `dateMicros`).
    pub after_date: Option<DateBound>,
    pub before_date: Option<DateBound>,
    /// `minTrust`: the trust floor (`trustFloorSql(p)`), a page's stamped tier at or above it.
    /// `None` or empty keeps every tier; a name that is no tier refuses.
    pub min_trust: Option<String>,
    /// `suppressFlagged`: drop a page at or below `agent_written` that holds a `flag` receipt in an
    /// activation reason family (`activationSuppressedSql`).
    pub suppress_flagged: bool,
    /// `resolveHardExcludes(exclude_slug_prefixes, include_slug_prefixes)`. Absent: the defaults.
    pub hard_excludes: Option<Vec<String>>,
    pub detail: Option<String>,
    pub language: Option<String>,
    #[serde(rename = "symbolKind")]
    pub symbol_kind: Option<String>,
    /// The source scope: `None` reads every source.
    pub source_ids: Option<Vec<String>>,
    /// The embedding model the guard requires. `None` is PGLite's NULL model: every vector, unless
    /// an embedding migration is running.
    pub model: Option<String>,
    /// Source factors as `[prefix, factor]`, already filtered and sorted longest prefix first.
    /// Empty when `detail` is high or no prefix applies.
    pub source_factors: Vec<(String, f64)>,
    /// `requiresSafeChunks(opts)`: only pages chunked by the safe fence chunker.
    pub require_safe_chunks: bool,
    /// `excludePrivate`: the page policy `buildVisibilityClause` adds (`privatePagesFilterForCaller('p')`), as
    /// `facts/privacy.rs` `page_hidden` reads it. `None` hides nothing.
    pub exclude_private: Option<PrivacyPolicy>,
    /// `vectorLegacyGuard`: the caller asked for the joined statement, not the index walk. The exact scan answers the
    /// same either way; it only decides which refusals an offset gets (`offset_form`).
    pub vector_legacy_guard: bool,
}

/// `searchTakesVector(embedding, opts)`, resolved: `limit` is clamped by the TypeScript member.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(default)]
pub struct TakesVectorOptions {
    pub limit: Option<u64>,
    pub allow_list: Option<Vec<Option<String>>>,
    pub source_ids: Option<Vec<Option<String>>>,
    /// A read-eligibility policy was given: hide takes of soft-deleted and quarantined pages.
    pub eligible_only: bool,
    /// `eligibility.floor`: `trustFloorSql` over the take's stored tier; null sets none.
    pub min_trust: Option<String>,
    /// `eligibility.suppressFlagged`: drop a take `activationSuppressedSql('takes')` flags.
    pub suppress_flagged: bool,
    /// `excludePrivate`: the page policy (`facts/privacy.rs` `page_hidden`); null reads every page.
    pub exclude_private: Option<PrivacyPolicy>,
}

// ---------------------------------------------------------------------------------------------
// The index and its cache.

/// One decoded vector and its squared norm.
#[derive(Debug, Clone)]
struct IndexedVector {
    /// The page id of a chunk vector, the take id of a take vector.
    id: u64,
    chunk_index: u32,
    norm_sq: f64,
    vector: Box<[f32]>,
}

impl IndexedVector {
    fn new(stored: &StoredVector) -> Self {
        IndexedVector {
            id: stored.id,
            chunk_index: stored.chunk_index,
            norm_sq: dot(&stored.vector, &stored.vector),
            vector: stored.vector.clone().into_boxed_slice(),
        }
    }
}

/// Each chunk vector's chunk id (`content_chunks.id`, the window's tie-break), read from its chunk
/// record by key: one read per vector, so the work follows the vectors, not every chunk of the
/// store, and no range is scanned (a scan inside a transaction copies the staged entries of its
/// range). A vector with no chunk record has none (no page read finds a chunk for it).
fn read_chunk_ids(read: &dyn KvRead, chunks: &[IndexedVector]) -> Result<Vec<Option<u64>>> {
    #[derive(Deserialize)]
    struct ChunkId {
        id: u64,
    }
    chunks
        .iter()
        .map(|stored| {
            Ok(
                match read.get(&keys::chunk(stored.id, stored.chunk_index))? {
                    Some(bytes) => Some(serde_json::from_slice::<ChunkId>(&bytes)?.id),
                    None => None,
                },
            )
        })
        .collect()
}

/// Every stored vector of one snapshot: chunk vectors in (page id, chunk index) order, take
/// vectors in take id order.
#[derive(Debug, Default)]
pub(crate) struct VectorIndex {
    generation: u64,
    chunks: Vec<IndexedVector>,
    /// Each chunk vector's chunk id (`read_chunk_ids`), read by the first window walk that needs
    /// them and kept with the index when no statement of a shared transaction and no clear
    /// overlapped the read (`CacheGuard`). Building the index reads no chunk record, so a search
    /// that never walks (takes, the bounded and full scans) never pays for them. The index lives
    /// only in memory and is rebuilt when the vector generation moves; a statement that changes the
    /// chunk id at a place that holds a vector moves the generation
    /// (`keyed_index::KeyedWriter::flush`).
    chunk_ids: Mutex<Option<Arc<[Option<u64>]>>>,
    /// The guard of the cache the index was built for; `None` for an index built for one call.
    guard: Option<Arc<CacheGuard>>,
    takes: Vec<IndexedVector>,
    /// Each page's run of vectors in `chunks`, as `start..end`, in page id order (a page's
    /// vectors are adjacent because `chunks` is in page id order).
    page_runs: Vec<(usize, usize)>,
    /// The width every chunk vector has; `None` when the widths differ or there is no vector.
    chunk_width: Option<usize>,
}

impl VectorIndex {
    fn build(read: &dyn KvRead, generation: u64) -> Result<Self> {
        let mut chunks = Vec::new();
        scan_chunk_vectors(read, &mut |v| {
            chunks.push(IndexedVector::new(v));
            true
        })?;
        let mut takes = Vec::new();
        scan_take_vectors(read, &mut |v| {
            takes.push(IndexedVector::new(v));
            true
        })?;
        let mut page_runs = Vec::new();
        let mut start = 0;
        for group in chunks.chunk_by(|a, b| a.id == b.id) {
            page_runs.push((start, start + group.len()));
            start += group.len();
        }
        let chunk_width = chunks
            .first()
            .map(|v| v.vector.len())
            .filter(|width| chunks.iter().all(|v| v.vector.len() == *width));
        Ok(VectorIndex {
            generation,
            chunks,
            chunk_ids: Mutex::new(None),
            guard: None,
            takes,
            page_runs,
            chunk_width,
        })
    }
}

impl VectorIndex {
    /// Each chunk vector's chunk id: the ids an earlier walk kept with the index, or read now
    /// (`read_chunk_ids`) and kept when no statement and no clear overlapped the read.
    fn chunk_ids(&self, read: &dyn KvRead) -> Result<Arc<[Option<u64>]>> {
        if let Some(ids) = self
            .chunk_ids
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
        {
            return Ok(Arc::clone(ids));
        }
        let ticket = self.guard.as_ref().map(|guard| guard.ticket());
        let ids: Arc<[Option<u64>]> = read_chunk_ids(read, &self.chunks)?.into();
        let keep = match (&self.guard, ticket) {
            (Some(guard), Some(ticket)) => guard.still(ticket),
            _ => true,
        };
        if keep {
            let mut slot = self.chunk_ids.lock().unwrap_or_else(|e| e.into_inner());
            slot.get_or_insert_with(|| Arc::clone(&ids));
        }
        Ok(ids)
    }
}

/// Tells a cache whether what it read may be kept. A transaction's store is one handle that
/// native callers can share across threads; its reads see a sibling statement's writes as they
/// are made, and a statement that fails takes them back. So nothing read while a statement of the
/// transaction runs, or across a clear (a rollback), is kept. `epoch` moves at every statement's
/// start and end and at every clear; `open` counts the statements running.
#[derive(Debug, Default)]
pub(crate) struct CacheGuard {
    epoch: AtomicU64,
    open: AtomicUsize,
}

impl CacheGuard {
    /// Taken before a read: `None` while a statement runs (nothing read now may be kept).
    fn ticket(&self) -> Option<u64> {
        if self.open.load(AtomicOrdering::SeqCst) > 0 {
            return None;
        }
        Some(self.epoch.load(AtomicOrdering::SeqCst))
    }

    /// After the read: whether no statement and no clear overlapped it since `ticket`.
    fn still(&self, ticket: Option<u64>) -> bool {
        ticket.is_some_and(|t| {
            self.open.load(AtomicOrdering::SeqCst) == 0
                && self.epoch.load(AtomicOrdering::SeqCst) == t
        })
    }
}

/// Marks one statement of a transaction's store as running until it is dropped.
pub(crate) struct StatementMark<'a>(&'a CacheGuard);

impl Drop for StatementMark<'_> {
    fn drop(&mut self) {
        self.0.epoch.fetch_add(1, AtomicOrdering::SeqCst);
        self.0.open.fetch_sub(1, AtomicOrdering::SeqCst);
    }
}

/// One [`VectorIndex`] per store, rebuilt when the vector generation moves. Reads only committed
/// snapshots (`Store::read`), so a rolled-back write never reaches it. An older snapshot never
/// replaces a newer index.
#[derive(Debug, Default)]
pub(crate) struct VectorCache {
    slot: Mutex<Option<Arc<VectorIndex>>>,
    guard: Arc<CacheGuard>,
}

impl VectorCache {
    /// Drops the cached index. A transaction's store calls it when a savepoint or the transaction
    /// rolls back: the vector generation goes back with the dropped writes, so the next write
    /// would reach a cached generation number again with other vectors.
    pub(crate) fn clear(&self) {
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        self.guard.epoch.fetch_add(1, AtomicOrdering::SeqCst);
        *slot = None;
    }

    /// Marks a statement of the store's transaction as running until the mark is dropped
    /// (`CacheGuard`).
    pub(crate) fn statement(&self) -> StatementMark<'_> {
        self.guard.open.fetch_add(1, AtomicOrdering::SeqCst);
        self.guard.epoch.fetch_add(1, AtomicOrdering::SeqCst);
        StatementMark(&self.guard)
    }

    /// The index of `read`'s snapshot, from the cache when its generation matches. While a
    /// statement of the store's transaction runs, the index is built for the call and is neither
    /// taken from nor kept in the cache; an index whose build overlapped a statement or a clear is
    /// not kept either (`CacheGuard`).
    pub(crate) fn index(&self, read: &dyn KvRead) -> Result<Arc<VectorIndex>> {
        let ticket = self.guard.ticket();
        let generation = vector_generation(read)?;
        if ticket.is_some() {
            let slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(index) = slot.as_ref().filter(|i| i.generation == generation) {
                return Ok(Arc::clone(index));
            }
        }
        let mut built = VectorIndex::build(read, generation)?;
        built.guard = Some(Arc::clone(&self.guard));
        let built = Arc::new(built);
        let mut slot = self.slot.lock().unwrap_or_else(|e| e.into_inner());
        if self.guard.still(ticket) && slot.as_ref().is_none_or(|i| i.generation < generation) {
            *slot = Some(Arc::clone(&built));
        }
        Ok(built)
    }
}

/// The index for one read: from `cache` when given, built from the snapshot otherwise.
fn load_index(read: &dyn KvRead, cache: Option<&VectorCache>) -> Result<Arc<VectorIndex>> {
    match cache {
        Some(cache) => cache.index(read),
        None => Ok(Arc::new(VectorIndex::build(
            read,
            vector_generation(read)?,
        )?)),
    }
}

// ---------------------------------------------------------------------------------------------
// Scoring.

/// The float64 dot product of two float32 vectors of one length. Eight independent lanes let the
/// compiler use SIMD registers; the lanes are added in a fixed order, so a result never depends on
/// the machine.
fn dot(a: &[f32], b: &[f32]) -> f64 {
    const LANES: usize = 8;
    let mut acc = [0f64; LANES];
    let (a_body, a_tail) = a.as_chunks::<LANES>();
    let (b_body, b_tail) = b.as_chunks::<LANES>();
    for (x, y) in a_body.iter().zip(b_body) {
        for lane in 0..LANES {
            acc[lane] += f64::from(x[lane]) * f64::from(y[lane]);
        }
    }
    let mut sum = acc.iter().sum::<f64>();
    for (x, y) in a_tail.iter().zip(b_tail) {
        sum += f64::from(*x) * f64::from(*y);
    }
    sum
}

/// pgvector's cosine similarity: `dot / sqrt(|a|² |b|²)`, kept in [-1, 1]. A zero vector gives
/// NaN (positive, so it orders as the largest value).
fn cosine(query: &[f32], query_norm_sq: f64, stored: &IndexedVector) -> f64 {
    let similarity = dot(query, &stored.vector) / (query_norm_sq * stored.norm_sq).sqrt();
    if similarity.is_nan() {
        f64::NAN
    } else {
        similarity.clamp(-1.0, 1.0)
    }
}

/// The squared length of a vector, summed in float64.
pub(crate) fn norm_sq(vector: &[f32]) -> f64 {
    dot(vector, vector)
}

/// The text-space cosine `cosinesByChunkIds` reports for one served stored vector
/// (`cosineByChunkIdsStatement`): another dimension count, a zero vector or a zero query scores 0
/// without a comparison; otherwise `1 - (stored <=> query)`, with pgvector's cosine kept in [-1, 1].
pub(crate) fn served_cosine(query: &[f32], query_norm_sq: f64, stored: &[f32]) -> f64 {
    if stored.len() != query.len() {
        return 0.0;
    }
    let stored_norm_sq = dot(stored, stored);
    if stored_norm_sq == 0.0 || query_norm_sq == 0.0 {
        return 0.0;
    }
    let similarity = dot(query, stored) / (query_norm_sq * stored_norm_sq).sqrt();
    1.0 - (1.0 - similarity.clamp(-1.0, 1.0))
}

/// `ORDER BY score DESC` with NaN first, as Postgres orders a float.
fn score_desc(a: f64, b: f64) -> Ordering {
    b.total_cmp(&a)
}

// ---------------------------------------------------------------------------------------------
// Refusals PGLite raises before it reads a row.

/// pgvector's parse of the query vector: at least one dimension, every value finite and within float4 range (pgvector
/// reads each value as a float4 and refuses one out of range; a plain cast would turn it into an infinity).
pub(crate) fn check_query(query: &[f64]) -> Result<Vec<f32>> {
    if query.is_empty() {
        return Err(StoreError::invalid("vector must have at least 1 dimension"));
    }
    for value in query {
        if value.is_nan() {
            return Err(StoreError::invalid("NaN not allowed in vector"));
        }
        if value.is_infinite() {
            return Err(StoreError::invalid("infinite value not allowed in vector"));
        }
        // Rounds as strtof does: a value that rounds past f32::MAX overflows (ERANGE in pgvector).
        if (*value as f32).is_infinite() {
            return Err(StoreError::invalid(format!(
                "\"{}\" is out of range for type vector",
                js_number(*value)
            )));
        }
    }
    Ok(query.iter().map(|v| *v as f32).collect())
}

fn dims_mismatch(query: usize, stored: usize) -> StoreError {
    StoreError::invalid(format!("different vector dimensions {query} and {stored}"))
}

/// The statement forms of `buildVectorSearchStatement` that differ in what they refuse.
#[derive(Clone, Copy, PartialEq, Eq)]
enum OffsetForm {
    /// The index walk, for a search with no type or date filter (a scoped one included): it first sets
    /// `hnsw.max_scan_tuples` to `max(2000, 2 * window)` as an int4, then binds the window as `::int` (and doubles it
    /// in int4) and the offset as bigint.
    Walk,
    /// The joined statement (a type or date filter, a `where`, the legacy guard, a column with no HNSW index): the
    /// window and the offset both bind as bigint.
    Joined,
}

/// The statement form this search takes. A source-scoped search is read as the walk: the SQL engines walk the index for
/// it too (with a larger overfetch for a small scope), or run a plain pool statement when the scope's share of pages
/// is large or tiny against a big table, a state this store does not weigh. The walk's refusal is the one every
/// scope shares at the least overfetch; the TypeScript adapter refuses a scoped search whose offset plus candidate
/// window is past 2^31 / 50 in either direction, within which no scope's statement refuses and a negative window gets
/// `LIMIT must not be negative` from every one (`SCOPED_WINDOW_LIMIT` in store-members/vectors.ts).
fn offset_form(options: &VectorSearchOptions) -> OffsetForm {
    let narrowed = options.page_type.as_deref().is_some_and(|t| !t.is_empty())
        || options.types.as_ref().is_some_and(|t| !t.is_empty())
        || options.where_given
        || !options.where_fields.is_empty()
        || options.after_date.is_some()
        || options.before_date.is_some();
    // The statement follows the column descriptor (`hnswIndexExpected`, passed as `unindexed_column`), never the length of
    // the query vector.
    if options.vector_legacy_guard || options.unindexed_column || narrowed {
        OffsetForm::Joined
    } else {
        OffsetForm::Walk
    }
}

/// How Postgres reads the text JavaScript gives a number as the integer type `kind` (bounds `min..=max`): `Ok` for
/// the value, else the refusal it raises. Postgres adds the digits one at a time and refuses `out of range` as soon as
/// the next digit would overflow the type's 10-based accumulator (the value so far is past `-min / 10`); it then looks at
/// what follows the digits, so text that is not digits (`1e+21`, `Infinity`) or has a fraction is `invalid input syntax`
/// even when the whole part is the one just past the minimum (`-2147483649.5`); only after that does it compare the
/// whole value with the type's own bound, which is the `out of range` of a whole part such as `-2147483649` with
/// nothing after it. This is Postgres 16 and later; a 15 holds a signed value and refuses at the last digit.
fn integer_text(value: f64, kind: &str, min: i128, max: i128) -> Result<i128> {
    let text = js_number(value);
    let (negative, unsigned) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text.as_str()),
    };
    let whole_len = unsigned.bytes().take_while(u8::is_ascii_digit).count();
    let out_of_range =
        || StoreError::invalid(format!("value \"{text}\" is out of range for type {kind}"));
    let invalid_syntax =
        || StoreError::invalid(format!("invalid input syntax for type {kind}: \"{text}\""));
    if whole_len == 0 {
        return Err(invalid_syntax());
    }
    // `tmp > -(min / 10)` before each digit: the same test for int4 (214748364) and int8 (922337203685477580).
    let overflow_before_a_digit = -(min / 10);
    let mut accumulated: i128 = 0;
    for digit in unsigned[..whole_len].bytes().map(|b| i128::from(b - b'0')) {
        if accumulated > overflow_before_a_digit {
            return Err(out_of_range());
        }
        accumulated = accumulated * 10 + digit;
    }
    if whole_len < unsigned.len() {
        return Err(invalid_syntax());
    }
    let whole = if negative { -accumulated } else { accumulated };
    if !(min..=max).contains(&whole) {
        return Err(out_of_range());
    }
    Ok(whole)
}

/// The offset as a row count, after the checks the SQL statement makes, in the order it makes them. The statement is
/// `LIMIT offset + max(limit * 5, 100) OFFSET offset`; both numbers are computed here as doubles, as JavaScript does,
/// and refused with the text JavaScript prints for the value Postgres is sent.
fn resolve_offset(options: &VectorSearchOptions, limit: u64) -> Result<usize> {
    let offset = match &options.offset {
        None | Some(Value::Null) => 0.0,
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) if s == "Infinity" => f64::INFINITY,
        Some(Value::String(s)) if s == "-Infinity" => f64::NEG_INFINITY,
        Some(other) => {
            return Err(StoreError::invalid(format!(
                "searchVector: offset must be a number, got {other}"
            )));
        }
    };
    let inner = offset + (limit as f64 * 5.0).max(100.0);
    let walk = offset_form(options) == OffsetForm::Walk;
    let (kind, min, max) = match walk {
        true => {
            // `SET hnsw.max_scan_tuples = max(2000, inner * 2)`: the GUC is an int4 and reads its text as a double.
            let scan = (inner * 2.0).max(2000.0);
            if !scan.is_finite() || scan.round_ties_even() > f64::from(i32::MAX) {
                return Err(StoreError::invalid(format!(
                    "invalid value for parameter \"hnsw.max_scan_tuples\": \"{}\"",
                    js_number(scan)
                )));
            }
            ("integer", i128::from(i32::MIN), i128::from(i32::MAX))
        }
        false => ("bigint", i128::from(i64::MIN), i128::from(i64::MAX)),
    };
    let window = integer_text(inner, kind, min, max)?;
    if walk && window * 2 < min {
        return Err(StoreError::invalid("integer out of range"));
    }
    if window < 0 {
        return Err(StoreError::invalid("LIMIT must not be negative"));
    }
    // The offset binds as bigint in both forms; it differs from the window only when the fraction is lost in the sum.
    integer_text(offset, "bigint", i128::from(i64::MIN), i128::from(i64::MAX))?;
    if offset < 0.0 {
        return Err(StoreError::invalid("OFFSET must not be negative"));
    }
    // A float past usize::MAX saturates; the statement has refused every offset it cannot hold by now.
    Ok(offset as usize)
}

// ---------------------------------------------------------------------------------------------
// Filters.

/// `p.frontmatter->>key`: a string as is, JSON null as NULL, anything else as its jsonb text.
fn frontmatter_text(page: &PageRecord, key: &str) -> Option<String> {
    page.frontmatter.field_text(key)
}

/// Postgres `[[:space:]]`.
fn pg_space(c: char) -> bool {
    matches!(c, ' ' | '\t' | '\n' | '\x0b' | '\x0c' | '\r')
}

/// An unverified auto-extracted stub never takes a source factor (issue #160).
fn unverified_stub(page: &PageRecord) -> bool {
    frontmatter_text(page, "provenance").as_deref() == Some("auto-extracted")
        && frontmatter_text(page, "status").as_deref() == Some("unverified")
}

/// `buildSourceFactorCase('slug', boosts, detail, 'unverified_stub')`.
fn source_factor(page: &PageRecord, factors: &[(String, f64)]) -> f64 {
    if factors.is_empty() || unverified_stub(page) {
        return 1.0;
    }
    factors
        .iter()
        .find(|(prefix, _)| page.slug.starts_with(prefix.as_str()))
        .map_or(1.0, |(_, factor)| *factor)
}

/// The page filters of a read parsed once before the scan.
struct ScanBounds {
    hard_excludes: Vec<String>,
    dates: DateWindow,
    floor: Option<TrustTier>,
}

impl ScanBounds {
    fn parse(options: &VectorSearchOptions) -> Result<Self> {
        let hard_excludes = options.hard_excludes.clone().unwrap_or_else(|| {
            DEFAULT_HARD_EXCLUDES
                .iter()
                .map(|s| s.to_string())
                .collect()
        });
        Ok(Self {
            hard_excludes,
            dates: DateWindow::parse(options.after_date.as_ref(), options.before_date.as_ref())?,
            floor: parse_trust_floor(options.min_trust.as_deref())?,
        })
    }
}

/// The page-level filters of the scan; `archived` caches each source's archive flag.
fn page_passes(
    read: &dyn KvRead,
    page: &PageRecord,
    options: &VectorSearchOptions,
    bounds: &ScanBounds,
    archived: &mut HashMap<String, bool>,
    owner_only: &mut OwnerOnlyCache,
) -> Result<bool> {
    let served = page.text_projection_revision.as_deref() == Some(page.knowledge_revision.as_str())
        || page.text_projection_revision.as_deref() == Some(ACTIVATION_SERVED_REVISION);
    let hidden = page.deleted_at_us.is_some()
        || !served
        || HIDING_FRONTMATTER_KEYS
            .iter()
            .any(|key| page.frontmatter.contains_key(*key))
        || options
            .page_type
            .as_ref()
            .is_some_and(|t| !t.is_empty() && *t != page.page_type)
        || options
            .types
            .as_ref()
            .is_some_and(|ts| !ts.is_empty() && !ts.contains(&page.page_type))
        || options
            .exclude_slugs
            .as_ref()
            .is_some_and(|slugs| slugs.contains(&page.slug))
        || !bounds.dates.admits(page)
        || bounds
            .hard_excludes
            .iter()
            .any(|p| crate::search::slug_matches_hard_exclude(&page.slug, p.as_str()))
        || options
            .source_ids
            .as_ref()
            .is_some_and(|ids| !ids.contains(&page.source_id))
        || !options
            .where_fields
            .iter()
            .all(|(key, values)| frontmatter_holds(&page.frontmatter, key, values))
        // `safeChunksFilter` is `chunker_version >= 4`: a page that records no version is not safe (the SQL
        // comparison is NULL), the same rule as the keyword gate and the relational evidence gate.
        || (options.require_safe_chunks
            && !page
                .chunker_version
                .is_some_and(|v| v >= SAFE_FENCE_CHUNKER_VERSION));
    if hidden || page_marked(read, page.id)? {
        return Ok(false);
    }
    if let Some(policy) = &options.exclude_private
        && owner_only.page_hidden(read, page, policy)?
    {
        return Ok(false);
    }
    // `pageEligibleSql(p)`: the trust floor, then the flagged-page filter.
    let tier = TrustTier::stored(page.trust_tier.as_deref());
    if bounds
        .floor
        .as_ref()
        .is_some_and(|floor| tier.rank() < floor.rank())
    {
        return Ok(false);
    }
    if options.suppress_flagged && activation_suppressed(read, "pages", page.id, tier)? {
        return Ok(false);
    }
    let is_archived = match archived.get(&page.source_id) {
        Some(a) => *a,
        None => {
            let a = read_source(read, &page.source_id)?.is_some_and(|s| s.archived);
            archived.insert(page.source_id.clone(), a);
            a
        }
    };
    Ok(!is_archived)
}

/// PGLite's generation filter for a named model inside its candidate window: `cc.model = $model`.
/// The chunk record keeps the model label (`chunks::EmbedState`).
fn model_wrote(chunk: &ChunkRecord, model: &str) -> bool {
    chunk.meta.get("model").and_then(Value::as_str) == Some(model)
}

/// PGLite's freshness filter for a named model, outside its candidate window:
/// `cc.embedded_text_hash = md5(cc.chunk_text) OR cc.embedded_text_hash IS NULL`. The chunk record
/// keeps the hash of the text its vector was computed from.
fn hash_current(chunk: &ChunkRecord) -> bool {
    chunk
        .embed
        .text_hash
        .as_deref()
        .is_none_or(|hash| hash == text_hash(&chunk.chunk_text))
}

/// The chunk-level filters of the scan.
fn chunk_passes(chunk: &ChunkRecord, options: &VectorSearchOptions) -> bool {
    let meta_is = |key: &str, want: &Option<String>| match want.as_deref() {
        None | Some("") => true,
        Some(want) => chunk.meta.get(key).and_then(Value::as_str) == Some(want),
    };
    chunk.modality == "text"
        && !(options.detail.as_deref() == Some("low") && chunk.chunk_source != "compiled_truth")
        && meta_is("language", &options.language)
        && meta_is("symbol_type", &options.symbol_kind)
}

/// `holder = ANY(list)` when a list is given (a null element matches nothing).
fn holder_allowed(list: &Option<Vec<Option<String>>>, holder: &str) -> bool {
    list.as_ref()
        .is_none_or(|l| l.iter().any(|h| h.as_deref() == Some(holder)))
}

/// `p.source_id = ANY(list)` when a scope is given.
fn take_in_scope(scope: &Option<Vec<Option<String>>>, source_id: &str) -> bool {
    scope
        .as_ref()
        .is_none_or(|l| l.iter().any(|s| s.as_deref() == Some(source_id)))
}

// ---------------------------------------------------------------------------------------------
// The searches.

/// One page's best chunk so far.
struct Hit {
    page: PageRecord,
    chunk: ChunkRecord,
    score: f64,
}

/// One page as the scans read it: the record, its source factor and its visible chunks by chunk
/// index. `None` in a cache means the page is gone or a page filter refuses it.
struct ScannedPage {
    page: PageRecord,
    factor: f64,
    chunks: HashMap<u32, ChunkRecord>,
}

/// The page and chunk filters of one `searchVector` call, with the caches its page checks share.
struct ChunkScan<'a> {
    read: &'a dyn KvRead,
    options: &'a VectorSearchOptions,
    bounds: ScanBounds,
    query_len: usize,
    /// Read once, and only when the guard needs it.
    migrating: Option<bool>,
    archived: HashMap<String, bool>,
    owner_only: OwnerOnlyCache,
}

impl ChunkScan<'_> {
    /// Whether a running embedding migration hides every vector (only when no model is named).
    fn migrating(&mut self) -> Result<bool> {
        if let Some(migrating) = self.migrating {
            return Ok(migrating);
        }
        let migrating = read_config(self.read, MIGRATION_STATE_KEY)?.is_some();
        self.migrating = Some(migrating);
        Ok(migrating)
    }

    /// Reads one page and its visible chunks, or `None` when the page is gone or filtered out.
    fn load_page(&mut self, page_id: u64) -> Result<Option<ScannedPage>> {
        #[cfg(test)]
        tests::PAGES_READ.with(|n| n.set(n.get() + 1));
        let Some(page) = read_page_by_id(self.read, page_id)? else {
            return Ok(None);
        };
        if !page_passes(
            self.read,
            &page,
            self.options,
            &self.bounds,
            &mut self.archived,
            &mut self.owner_only,
        )? {
            return Ok(None);
        }
        let chunks = visible_chunks(self.read, page_id)?
            .into_iter()
            .map(|c| (c.chunk_index, c))
            .collect();
        let factor = source_factor(&page, &self.options.source_factors);
        Ok(Some(ScannedPage {
            page,
            factor,
            chunks,
        }))
    }

    /// One page's source factor and the body generation its chunks are visible at, after the page
    /// filters, without reading its chunks; `None` when the page is gone or filtered out. The window
    /// walk reads a page's chunk records one at a time, only those its window takes.
    fn page_terms(&mut self, page_id: u64) -> Result<Option<(f64, u64)>> {
        #[cfg(test)]
        tests::PAGES_READ.with(|n| n.set(n.get() + 1));
        Ok(self.page_view(page_id)?.map(|(_, terms)| terms))
    }

    /// The page record with its terms (`page_terms`).
    fn page_view(&mut self, page_id: u64) -> Result<Option<(PageRecord, (f64, u64))>> {
        let Some(page) = read_page_by_id(self.read, page_id)? else {
            return Ok(None);
        };
        if !page_passes(
            self.read,
            &page,
            self.options,
            &self.bounds,
            &mut self.archived,
            &mut self.owner_only,
        )? {
            return Ok(None);
        }
        let generation = crate::chunks::read_segment_generation(self.read, page_id)?;
        let factor = source_factor(&page, &self.options.source_factors);
        Ok(Some((page, (factor, generation))))
    }

    /// The generation filter of the candidate window: the named model wrote the chunk, or no model
    /// is named and no embedding migration runs. The content hash is checked after the window
    /// (`fresh`), as PGLite's statement checks it outside its candidate window.
    fn admits(&mut self, chunk: &ChunkRecord) -> Result<bool> {
        Ok(match self.options.model.as_deref() {
            Some(model) => model_wrote(chunk, model),
            None => !self.migrating()?,
        })
    }

    /// Whether an admitted chunk's vector is current: with a model named, the chunk text is the
    /// text that was embedded.
    fn fresh(&self, chunk: &ChunkRecord) -> bool {
        self.options.model.is_none() || hash_current(chunk)
    }

    /// The best admitted chunk of one page, whose vectors are `group` (one page's run of the
    /// index), or `None` when the page or every chunk is filtered out. `raw(i)` is
    /// `1 - (embedding <=> q)` for `group[i]`.
    fn best_chunk(
        &mut self,
        group: &[IndexedVector],
        raw: impl Fn(usize, &IndexedVector) -> f64,
    ) -> Result<Option<Hit>> {
        let Some(mut scanned) = self.load_page(group[0].id)? else {
            return Ok(None);
        };
        let mut best: Option<(f64, ChunkRecord)> = None;
        for (i, stored) in group.iter().enumerate() {
            let Some(chunk) = scanned.chunks.get(&stored.chunk_index) else {
                continue;
            };
            if !chunk_passes(chunk, self.options) {
                continue;
            }
            if stored.vector.len() != self.query_len {
                return Err(dims_mismatch(self.query_len, stored.vector.len()));
            }
            if !self.admits(chunk)? || !self.fresh(chunk) {
                continue;
            }
            // `1 - (embedding <=> q)`, then the source factor.
            let raw = raw(i, stored);
            let score = if raw.is_nan() {
                f64::NAN
            } else {
                raw * scanned.factor
            };
            let replace = match &best {
                None => true,
                Some((current, kept)) => match score_desc(score, *current) {
                    Ordering::Less => true,
                    Ordering::Equal => chunk.id < kept.id,
                    Ordering::Greater => false,
                },
            };
            if replace {
                let chunk = scanned
                    .chunks
                    .remove(&stored.chunk_index)
                    .expect("present above");
                best = Some((score, chunk));
            }
        }
        Ok(best.map(|(score, chunk)| Hit {
            page: scanned.page,
            chunk,
            score,
        }))
    }
}

/// The result order: score (NaN first), then page id, then chunk id.
fn hit_order(a: &Hit, b: &Hit) -> Ordering {
    score_desc(a.score, b.score)
        .then(a.page.id.cmp(&b.page.id))
        .then(a.chunk.id.cmp(&b.chunk.id))
}

/// A hit in a max-heap whose top is the hit that ranks last.
struct Ranked(Hit);

impl PartialEq for Ranked {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}
impl Eq for Ranked {}
impl PartialOrd for Ranked {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}
impl Ord for Ranked {
    fn cmp(&self, other: &Self) -> Ordering {
        hit_order(&self.0, &other.0)
    }
}

/// `GBRAIN_RUST_VECTOR_SCAN=full` makes every `searchVector` take the full scan and `=walk` the
/// window walk (the bench and its verify mode compare the paths on one store). Read on every call.
fn forced_scan_path() -> ScanPath {
    match std::env::var_os("GBRAIN_RUST_VECTOR_SCAN") {
        Some(v) if v == "full" => ScanPath::Full,
        Some(v) if v == "walk" => ScanPath::Walk,
        _ => ScanPath::Default,
    }
}

/// Below this many vectors the raw scores are computed on the calling thread.
const PARALLEL_MIN_VECTORS: usize = 4096;

/// Helper threads the raw-score passes of all searches hold right now. The process-wide budget is
/// the core count minus one, so concurrent searches share the cores instead of each starting a
/// thread per core.
static HELPERS_IN_USE: AtomicUsize = AtomicUsize::new(0);

/// Up to `wanted` helper threads from the process-wide budget, given back when dropped.
struct Helpers(usize);

impl Helpers {
    fn take(wanted: usize) -> Self {
        let budget = std::thread::available_parallelism().map_or(1, |n| n.get()) - 1;
        let mut used = HELPERS_IN_USE.load(AtomicOrdering::Relaxed);
        loop {
            let granted = wanted.min(budget.saturating_sub(used));
            if granted == 0 {
                return Helpers(0);
            }
            match HELPERS_IN_USE.compare_exchange_weak(
                used,
                used + granted,
                AtomicOrdering::AcqRel,
                AtomicOrdering::Relaxed,
            ) {
                Ok(_) => return Helpers(granted),
                Err(now) => used = now,
            }
        }
    }
}

impl Drop for Helpers {
    fn drop(&mut self) {
        if self.0 > 0 {
            HELPERS_IN_USE.fetch_sub(self.0, AtomicOrdering::AcqRel);
        }
    }
}

/// `embedding <=> q` of every vector, in index order, split across the machine's cores for a
/// large index. Each value is computed exactly as the full scan computes it.
fn distances(query: &[f32], query_norm_sq: f64, vectors: &[IndexedVector]) -> Vec<f64> {
    let score = |stored: &IndexedVector| 1.0 - cosine(query, query_norm_sq, stored);
    let mut out = vec![0.0; vectors.len()];
    let helpers = if vectors.len() < PARALLEL_MIN_VECTORS {
        Helpers(0)
    } else {
        Helpers::take(vectors.len() / (PARALLEL_MIN_VECTORS / 2))
    };
    // The calling thread scores one part too.
    let threads = helpers.0 + 1;
    if threads <= 1 {
        for (slot, stored) in out.iter_mut().zip(vectors) {
            *slot = score(stored);
        }
        return out;
    }
    let per = vectors.len().div_ceil(threads);
    let failed = std::thread::scope(|scope| {
        let mut failed = false;
        let mut parts = out.chunks_mut(per).zip(vectors.chunks(per));
        let own = parts.next();
        for (slots, part) in parts {
            let work = move || {
                for (slot, stored) in slots.iter_mut().zip(part) {
                    *slot = score(stored);
                }
            };
            failed |= std::thread::Builder::new()
                .spawn_scoped(scope, work)
                .is_err();
        }
        if let Some((slots, part)) = own {
            for (slot, stored) in slots.iter_mut().zip(part) {
                *slot = score(stored);
            }
        }
        failed
    });
    drop(helpers);
    // A thread the system could not start left its part unscored: score everything here.
    if failed {
        for (slot, stored) in out.iter_mut().zip(vectors) {
            *slot = score(stored);
        }
    }
    out
}

/// The largest score a page whose raw scores are `raws` can reach under any factor in `factors`:
/// the score is one raw times one factor, and a product is monotone in the raw for a fixed
/// factor, so the largest product over the raws' maximum and minimum bounds it. A NaN raw makes
/// the bound NaN, which ranks above every number, as the score would.
fn page_bound(raws: &[f64], factors: &[f64]) -> f64 {
    let (mut high, mut low) = (raws[0], raws[0]);
    for &raw in raws {
        if raw.is_nan() {
            return f64::NAN;
        }
        if raw.total_cmp(&high).is_gt() {
            high = raw;
        }
        if raw.total_cmp(&low).is_lt() {
            low = raw;
        }
    }
    let mut bound = high * factors[0];
    for factor in factors {
        for product in [high * factor, low * factor] {
            if product.total_cmp(&bound).is_gt() {
                bound = product;
            }
        }
    }
    bound
}

/// The bounded scan: read pages in order of the largest score each can reach, and stop once the
/// best `keep` hits are settled. Every page that could rank goes through `ChunkScan::best_chunk`,
/// so the hits are the best `keep` pages over every admitted chunk, with no candidate window.
/// The caller runs it only when every vector fits the first window.
fn bounded_scan(
    scan: &mut ChunkScan<'_>,
    index: &VectorIndex,
    raws: &[f64],
    keep: usize,
) -> Result<Vec<Hit>> {
    let factors: Vec<f64> = std::iter::once(1.0)
        .chain(scan.options.source_factors.iter().map(|(_, f)| *f))
        .collect();
    let mut order: Vec<(f64, usize)> = index
        .page_runs
        .iter()
        .enumerate()
        .map(|(run, &(start, end))| (page_bound(&raws[start..end], &factors), run))
        .collect();
    order.sort_unstable_by(|a, b| score_desc(a.0, b.0).then(a.1.cmp(&b.1)));
    let mut best: BinaryHeap<Ranked> = BinaryHeap::new();
    for (bound, run) in order {
        // Every page left can reach at most `bound`. Once that ranks below the last kept hit,
        // no page left can enter (a tie can, by a lower page id, so a tie is still read).
        if best.len() >= keep
            && best
                .peek()
                .is_some_and(|last| score_desc(bound, last.0.score) == Ordering::Greater)
        {
            break;
        }
        let (start, end) = index.page_runs[run];
        let page_raws = &raws[start..end];
        if let Some(hit) = scan.best_chunk(&index.chunks[start..end], |i, _| page_raws[i])? {
            best.push(Ranked(hit));
            if best.len() > keep {
                best.pop();
            }
        }
    }
    Ok(best.into_iter().map(|ranked| ranked.0).collect())
}

/// The candidate window's order: distance ascending, NaN last (Postgres orders NaN as the largest
/// value). Equal distances are ordered by chunk id where it is known.
fn distance_order(a: f64, b: f64) -> Ordering {
    match (a.is_nan(), b.is_nan()) {
        (true, true) => Ordering::Equal,
        (true, false) => Ordering::Greater,
        (false, true) => Ordering::Less,
        (false, false) => a.partial_cmp(&b).expect("no NaN here"),
    }
}

/// The first candidate window: PGLite's `offset + max(limit * 5, 100)`.
fn initial_window(offset: usize, limit: usize) -> usize {
    offset.saturating_add(limit.saturating_mul(5).max(100))
}

/// The pool's widening (`searchVectorPool`): while the window was full and its pages fall short of
/// `offset + limit`, it grows x4, to at most `max(initial, 20000)`, at most three times.
const WINDOW_ESCALATIONS: usize = 3;
const WINDOW_CAP: usize = 20_000;

/// The pages of a window: each page's best fresh chunk among the window's admitted chunks, which
/// are fed in window order. It holds that chunk's record (the one the filters admitted) and no
/// page record.
#[derive(Default)]
struct WindowPages {
    /// page id -> (score, best chunk)
    best: HashMap<u64, (f64, ChunkRecord)>,
    admitted: usize,
}

impl WindowPages {
    /// Takes one admitted chunk of page `page_id`, whose source factor is `factor`.
    fn take(
        &mut self,
        scan: &ChunkScan<'_>,
        (page_id, factor): (u64, f64),
        chunk: &ChunkRecord,
        raw: f64,
    ) {
        self.admitted += 1;
        if !scan.fresh(chunk) {
            return;
        }
        let score = if raw.is_nan() { f64::NAN } else { raw * factor };
        match self.best.entry(page_id) {
            std::collections::hash_map::Entry::Vacant(slot) => {
                slot.insert((score, chunk.clone()));
            }
            std::collections::hash_map::Entry::Occupied(mut slot) => {
                let (current, kept) = slot.get();
                let replace = match score_desc(score, *current) {
                    Ordering::Less => true,
                    Ordering::Equal => chunk.id < kept.id,
                    Ordering::Greater => false,
                };
                if replace {
                    slot.insert((score, chunk.clone()));
                }
            }
        }
    }

    /// The window's first `keep` hits in `hit_order` (score, page id, chunk id). `page` gives a
    /// hit's page record, or `None` to drop the hit; it is asked in rank order until `keep` hits
    /// stand, so a dropped hit leaves room for the next and only those pages' records are read.
    fn hits(
        self,
        keep: usize,
        mut page: impl FnMut(u64, &ChunkRecord) -> Result<Option<PageRecord>>,
    ) -> Result<Vec<Hit>> {
        let mut best: Vec<(u64, f64, ChunkRecord)> = self
            .best
            .into_iter()
            .map(|(page_id, (score, chunk))| (page_id, score, chunk))
            .collect();
        best.sort_by(|a, b| {
            score_desc(a.1, b.1)
                .then(a.0.cmp(&b.0))
                .then(a.2.id.cmp(&b.2.id))
        });
        let mut hits = Vec::with_capacity(keep.min(best.len()));
        for (page_id, score, chunk) in best {
            if hits.len() >= keep {
                break;
            }
            if let Some(page) = page(page_id, &chunk)? {
                hits.push(Hit { page, chunk, score });
            }
        }
        Ok(hits)
    }
}

/// The chunk vectors in window order, `(distance, chunk id)` as Postgres orders `dist, id`, then
/// vector position (the full scan's stable sort, for a chunk id a seed stored twice), sorted a
/// batch at a time: `order[..sorted]` is in window order and every position after it ranks later.
/// The order is total, so a run of equal distances is cut at the batch like any other run: no
/// batch reads or holds more than its own vectors. Each batch is at least as large as everything
/// sorted before it, so a walk whose filters keep rejecting vectors partitions the rest
/// O(log n) times, not once per fixed-size batch. A vector with no chunk record is left out (no
/// page read would find a chunk for it).
struct NearestFirst<'a> {
    dists: &'a [f64],
    ids: &'a [Option<u64>],
    order: Vec<usize>,
    sorted: usize,
    next: usize,
}

impl<'a> NearestFirst<'a> {
    fn new(dists: &'a [f64], ids: &'a [Option<u64>]) -> Self {
        NearestFirst {
            dists,
            ids,
            order: (0..dists.len()).filter(|&i| ids[i].is_some()).collect(),
            sorted: 0,
            next: 0,
        }
    }

    /// Sorts at least `more` further positions, and at least as many as are sorted already (fewer
    /// at the end).
    fn extend(&mut self, more: usize) {
        let (dists, ids) = (self.dists, self.ids);
        let by = |a: &usize, b: &usize| {
            distance_order(dists[*a], dists[*b])
                .then(ids[*a].cmp(&ids[*b]))
                .then(a.cmp(b))
        };
        let rest = &mut self.order[self.sorted..];
        let take = more.max(self.sorted).min(rest.len());
        if take == 0 {
            return;
        }
        #[cfg(test)]
        tests::NEAREST_SORTS.with(|n| n.set(n.get() + 1));
        if take < rest.len() {
            rest.select_nth_unstable_by(take - 1, by);
        }
        rest[..take].sort_unstable_by(by);
        self.sorted += take;
    }

    /// The next vector in window order, sorting `batch` more when the sorted ones are used up.
    fn next(&mut self, batch: usize) -> Option<usize> {
        if self.next == self.sorted {
            self.extend(batch);
        }
        let vector = *self.order.get(self.next)?;
        self.next += 1;
        Some(vector)
    }
}

/// The window walk: take admitted chunks nearest first (distance, then chunk id), until the window
/// is full; keep each page's best fresh chunk; widen the window as the pool does. Each page is read
/// once for its filters and factor, and each chunk record only when its vector comes up, so what
/// the walk reads and holds follows the window, not the pages or chunks behind it: a page's other
/// chunks are never read, and only each kept page's best chunk record is held; page records are
/// read at the end for the first `offset + limit` hits only. Every vector has the query's width
/// (the caller checks).
fn window_walk(
    scan: &mut ChunkScan<'_>,
    index: &VectorIndex,
    dists: &[f64],
    offset: usize,
    limit: usize,
) -> Result<Vec<Hit>> {
    let keep = offset.saturating_add(limit);
    let initial = initial_window(offset, limit);
    let cap = initial.max(WINDOW_CAP);
    let ids = index.chunk_ids(scan.read)?;
    let mut nearest = NearestFirst::new(dists, &ids);
    // page id -> (source factor, body generation), or `None` for a page that is gone or filtered
    // out: a fixed-size entry per page read and no record, like the ids of rejected pages a walk
    // must remember to read each page once.
    let mut pages: HashMap<u64, Option<(f64, u64)>> = HashMap::new();
    let mut window_pages = WindowPages::default();
    let mut window = initial;
    let mut escalations = 0;
    loop {
        while window_pages.admitted < window {
            let batch = (window - window_pages.admitted).saturating_mul(2).max(1024);
            let Some(vector) = nearest.next(batch) else {
                break;
            };
            let stored = &index.chunks[vector];
            let terms = match pages.get(&stored.id) {
                Some(terms) => *terms,
                None => {
                    let terms = scan.page_terms(stored.id)?;
                    pages.insert(stored.id, terms);
                    terms
                }
            };
            let Some((factor, generation)) = terms else {
                continue;
            };
            let Some(chunk) = crate::get_json::<ChunkRecord>(
                scan.read,
                &keys::chunk(stored.id, stored.chunk_index),
            )?
            else {
                continue;
            };
            if chunk.visible_at(generation)
                && chunk_passes(&chunk, scan.options)
                && scan.admits(&chunk)?
            {
                window_pages.take(scan, (stored.id, factor), &chunk, 1.0 - dists[vector]);
            }
            #[cfg(test)]
            tests::note_retained(window_pages.best.len());
        }
        let full = window_pages.admitted >= window;
        if window_pages.best.len() >= keep || !full || escalations >= WINDOW_ESCALATIONS {
            break;
        }
        window = window.saturating_mul(4).min(cap);
        escalations += 1;
    }
    // Only the returned pages' records are read. Each hit is read again first, its page with the
    // terms the walk used and its chunk as the walk admitted it: a hit that another statement of
    // a shared transaction changed since is dropped, rather than pair a page with a chunk it no
    // longer holds, and the next hit takes its place.
    window_pages.hits(keep, |page_id, admitted| {
        let used = pages.get(&page_id).copied().flatten();
        let Some((page, (factor, generation))) = scan.page_view(page_id)? else {
            return Ok(None);
        };
        let same_terms =
            used.is_some_and(|(f, g)| f.to_bits() == factor.to_bits() && g == generation);
        let now =
            crate::get_json::<ChunkRecord>(scan.read, &keys::chunk(page_id, admitted.chunk_index))?;
        let same_chunk = now
            .is_some_and(|now| serde_json::to_vec(&now).ok() == serde_json::to_vec(admitted).ok());
        Ok((same_terms && same_chunk).then_some(page))
    })
}

/// The full scan: read every page with a vector, admit its chunks (a stored vector of another width
/// refuses at the first one the filters admit, in page id order), sort the admitted chunks by
/// distance then chunk id, and take the windows from that list. The walk's reference, and the
/// path for an index whose widths differ from the query's.
fn full_scan(
    scan: &mut ChunkScan<'_>,
    index: &VectorIndex,
    query: &[f32],
    query_norm_sq: f64,
    offset: usize,
    limit: usize,
) -> Result<Vec<Hit>> {
    let mut pages: HashMap<u64, Option<ScannedPage>> = HashMap::new();
    let mut admitted: Vec<(f64, u64, usize)> = Vec::new();
    for &(start, end) in &index.page_runs {
        let page_id = index.chunks[start].id;
        let scanned = scan.load_page(page_id)?;
        if let Some(scanned) = &scanned {
            for (vector, stored) in index.chunks[start..end].iter().enumerate() {
                let vector = start + vector;
                let Some(chunk) = scanned.chunks.get(&stored.chunk_index) else {
                    continue;
                };
                if !chunk_passes(chunk, scan.options) {
                    continue;
                }
                if stored.vector.len() != scan.query_len {
                    return Err(dims_mismatch(scan.query_len, stored.vector.len()));
                }
                if scan.admits(chunk)? {
                    let distance = 1.0 - cosine(query, query_norm_sq, stored);
                    admitted.push((distance, chunk.id, vector));
                }
            }
        }
        pages.insert(page_id, scanned);
    }
    admitted.sort_by(|a, b| distance_order(a.0, b.0).then(a.1.cmp(&b.1)));
    let keep = offset.saturating_add(limit);
    let initial = initial_window(offset, limit);
    let cap = initial.max(WINDOW_CAP);
    let mut window = initial;
    let mut escalations = 0;
    loop {
        let mut window_pages = WindowPages::default();
        for &(distance, _, vector) in admitted.iter().take(window) {
            let stored = &index.chunks[vector];
            let scanned = pages[&stored.id]
                .as_ref()
                .expect("admitted from a read page");
            let chunk = &scanned.chunks[&stored.chunk_index];
            window_pages.take(
                scan,
                (scanned.page.id, scanned.factor),
                chunk,
                1.0 - distance,
            );
        }
        let full = admitted.len() >= window;
        if window_pages.best.len() >= keep || !full || escalations >= WINDOW_ESCALATIONS {
            return window_pages.hits(keep, |page_id, _| {
                Ok(pages[&page_id].as_ref().map(|scanned| scanned.page.clone()))
            });
        }
        window = window.saturating_mul(4).min(cap);
        escalations += 1;
    }
}

fn search_chunks(
    read: &dyn KvRead,
    index: &VectorIndex,
    query: &[f64],
    options: &VectorSearchOptions,
) -> Result<Vec<Value>> {
    search_chunks_by(read, index, query, options, forced_scan_path())
}

/// Which way `searchVector` reads; every path answers the same rows.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ScanPath {
    /// The bounded scan when the window cannot change its hits, else the window walk.
    Default,
    /// The window walk whatever the bounded scan could do.
    Walk,
    /// The full scan.
    Full,
}

/// `searchVector` over one snapshot, by `path`.
fn search_chunks_by(
    read: &dyn KvRead,
    index: &VectorIndex,
    query: &[f64],
    options: &VectorSearchOptions,
    path: ScanPath,
) -> Result<Vec<Value>> {
    let query = check_query(query)?;
    let limit = options.limit.unwrap_or(DEFAULT_VECTOR_LIMIT);
    let offset = resolve_offset(options, limit)?;
    let limit = limit as usize;
    let query_norm_sq = dot(&query, &query);
    let mut scan = ChunkScan {
        read,
        options,
        bounds: ScanBounds::parse(options)?,
        query_len: query.len(),
        migrating: None,
        archived: HashMap::new(),
        owner_only: OwnerOnlyCache::default(),
    };
    let mut hits = if index.chunks.is_empty() {
        Vec::new()
    } else if path == ScanPath::Full || index.chunk_width != Some(query.len()) {
        // A stored vector of another width refuses at the first one the filters admit.
        full_scan(&mut scan, index, &query, query_norm_sq, offset, limit)?
    } else if offset.saturating_add(limit) == 0 || (options.model.is_none() && scan.migrating()?) {
        // Nothing to keep, or a running embedding migration hides every vector.
        Vec::new()
    } else {
        let dists = distances(&query, query_norm_sq, &index.chunks);
        // When every vector fits the first window, the window holds every admitted chunk, so the
        // bounded scan's answer is the window's; it reads only the pages that can rank. A factor
        // that is not a finite number has no bound. Otherwise the walk reads the pages of the
        // nearest chunks, which costs less than bounding pages a filter or the window then drops.
        if path == ScanPath::Default
            && dists.len() <= initial_window(offset, limit)
            && options.source_factors.iter().all(|(_, f)| f.is_finite())
        {
            let raws: Vec<f64> = dists.iter().map(|d| 1.0 - d).collect();
            bounded_scan(&mut scan, index, &raws, offset.saturating_add(limit))?
        } else {
            window_walk(&mut scan, index, &dists, offset, limit)?
        }
    };
    hits.sort_by(hit_order);
    hits.into_iter()
        .skip(offset)
        .take(limit)
        .map(|hit| hit_row(read, hit))
        .collect()
}

/// The row `rowToSearchResult` reads. A NaN score goes out as null (JSON has no NaN).
fn hit_row(read: &dyn KvRead, hit: Hit) -> Result<Value> {
    let Hit {
        page, chunk, score, ..
    } = hit;
    // PGLite's rule: a page is stale when a timeline entry was added after its last write.
    let stale = crate::timeline::latest_entry_micros(read, page.id)?
        .is_some_and(|latest| page.updated_at_us < latest);
    let mut row = json!({
        "slug": page.slug,
        "page_id": page.id,
        "title": page.title,
        "type": page.page_type,
        "source_id": page.source_id,
        "chunk_text": chunk.chunk_text,
        "chunk_source": chunk.chunk_source,
        "chunk_id": chunk.id,
        "chunk_index": chunk.chunk_index,
        "score": if score.is_nan() { Value::Null } else { json!(score) },
        "stale": stale,
    });
    if let Some(us) = page.effective_date_us {
        row["effective_date"] = Value::String(iso(us)[..10].to_string());
    }
    if let Some(source) = &page.effective_date_source {
        row["effective_date_source"] = Value::String(source.clone());
    }
    let message_id =
        frontmatter_text(&page, "message_id").filter(|m| !m.trim_matches(pg_space).is_empty());
    if let Some(thread) = frontmatter_text(&page, "thread_id") {
        row["thread_id"] = Value::String(thread);
    }
    if let Some(message) = message_id {
        row["message_id"] = Value::String(message);
        if let Some(subject) = frontmatter_text(&page, "subject").filter(|s| !s.is_empty()) {
            row["source_subject"] = Value::String(subject);
        }
    }
    Ok(row)
}

fn search_takes(
    read: &dyn KvRead,
    index: &VectorIndex,
    query: &[f64],
    options: &TakesVectorOptions,
) -> Result<Vec<Value>> {
    // Postgres refuses a NUL byte in a text parameter before it runs the statement.
    let texts: Vec<(&str, &str)> = [
        ("takesHoldersAllowList", &options.allow_list),
        ("sourceIds", &options.source_ids),
    ]
    .into_iter()
    .flat_map(|(name, list)| {
        list.iter()
            .flatten()
            .flatten()
            .map(move |v| (name, v.as_str()))
    })
    .collect();
    crate::links::no_nul("searchTakesVector", &texts)?;
    let query = check_query(query)?;
    let limit = options.limit.unwrap_or(DEFAULT_TAKES_LIMIT) as usize;
    if index.takes.is_empty() {
        return Ok(Vec::new());
    }
    let query_norm_sq = dot(&query, &query);
    let trust =
        crate::trust::TrustPolicy::parse(options.min_trust.as_deref(), options.suppress_flagged)?;
    let mut takes: HashMap<u64, TakeRecord> =
        all_takes(read)?.into_iter().map(|t| (t.id, t)).collect();
    let mut pages: HashMap<u64, Option<PageRecord>> = HashMap::new();
    // (distance, take, page slug)
    let mut hits: Vec<(f64, TakeRecord, String)> = Vec::new();
    for stored in &index.takes {
        let Some(take) = takes.get(&stored.id) else {
            continue;
        };
        if !take.active || !holder_allowed(&options.allow_list, &take.holder) {
            continue;
        }
        let page = match pages.entry(take.page_id) {
            std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::hash_map::Entry::Vacant(entry) => {
                entry.insert(read_page_by_id(read, take.page_id)?)
            }
        };
        let Some(page) = page.as_ref() else {
            continue;
        };
        let eligible = page.deleted_at_us.is_none() && !page.frontmatter.contains_key("quarantine");
        if !take_in_scope(&options.source_ids, &page.source_id)
            || (options.eligible_only && !eligible)
            || crate::generations::take_hidden_by_rederive(read, take.id, take.page_id)?
        {
            continue;
        }
        if crate::takes::private_take(read, take, page, &options.exclude_private)? {
            continue;
        }
        if !trust.admits(read, "takes", take.id, take.trust.tier())? {
            continue;
        }
        if stored.vector.len() != query.len() {
            return Err(dims_mismatch(query.len(), stored.vector.len()));
        }
        let distance = 1.0 - cosine(&query, query_norm_sq, stored);
        let slug = page.slug.clone();
        let take = takes.remove(&stored.id).expect("present above");
        hits.push((distance, take, slug));
    }
    // `ORDER BY embedding <=> q`: nearest first, NaN last; equal distances by take id.
    hits.sort_by(|(da, a, _), (db, b, _)| {
        da.is_nan()
            .cmp(&db.is_nan())
            .then(da.total_cmp(db))
            .then(a.id.cmp(&b.id))
    });
    Ok(hits
        .iter()
        .take(limit)
        .map(|(distance, t, slug)| {
            let score = real_out((1.0 - distance) as f32);
            json!({
                "take_id": t.id,
                "page_id": t.page_id,
                "page_slug": slug,
                "row_num": t.row_num,
                "claim": t.claim,
                "kind": t.kind,
                "holder": t.holder,
                "weight": real_out(t.weight),
                "since_date": t.since_date,
                "until_date": t.until_date,
                "source": t.source,
                "score": if score.is_nan() { Value::Null } else { json!(score) },
            })
        })
        .collect())
}

impl Store {
    /// `searchVector(embedding, opts)`: one row per page (its best chunk), best score first,
    /// then page id, then chunk id.
    pub fn search_vector(
        &self,
        query: &[f64],
        options: &VectorSearchOptions,
    ) -> Result<Vec<Value>> {
        let _turn = self.statement_turn();
        let read = self.read()?;
        let index = load_index(&*read, Some(&self.vectors))?;
        search_chunks(&*read, &index, query, options)
    }

    /// `searchTakesVector(embedding, opts)`: active takes with a vector, nearest first.
    pub fn search_takes_vector(
        &self,
        query: &[f64],
        options: &TakesVectorOptions,
    ) -> Result<Vec<Value>> {
        let _turn = self.statement_turn();
        let read = self.read()?;
        let index = load_index(&*read, Some(&self.vectors))?;
        search_takes(&*read, &index, query, options)
    }
}

/// Deletes this family's records of a page that is deleted for good (`cascade::remove_page_rows`).
/// This family keeps no records: the vectors are the embeddings family's.
pub(crate) fn remove_page_rows(_tx: &mut dyn KvWrite, _page: &PageRecord) -> Result<()> {
    Ok(())
}

/// Deletes this family's records of chunks that are gone (`cascade::remove_chunk_rows`).
/// This family keeps no records: the vectors are the embeddings family's.
pub(crate) fn remove_chunk_rows(
    _tx: &mut dyn KvWrite,
    _page_id: u64,
    _chunk_ids: &[u64],
) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    //! Vectors are written through the members that write them (`upsertChunks` with an
    //! `embedding`, `updateTakeEmbeddings`); the crate-private cache is tested here too. The
    //! refusals through the public API are in `tests/vectors.rs`.
    use super::*;
    use crate::chunks::{ChunkInput, UpsertChunksOptions};
    use crate::embeddings::TakeEmbeddingInput;
    use crate::pages::{PageInput, PutPageOptions};
    use crate::sources::SourceInput;
    use crate::takes::TakeInput;
    use crate::test_support::store;

    thread_local! {
        /// Pages `ChunkScan::best_chunk` read on this thread, so a test can show the bounded scan
        /// reads fewer pages than the full scan.
        pub(super) static PAGES_READ: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        /// How many times the window walk's nearest-first order sorted a further batch.
        pub(super) static NEAREST_SORTS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
        /// The most pages and chunks the window walk held at once on this thread.
        pub(super) static WALK_RETAINED: std::cell::Cell<(usize, usize)> = const { std::cell::Cell::new((0, 0)) };
    }

    /// `HELPERS_IN_USE` is a process-global budget and cargo runs this crate's unit tests on
    /// parallel threads, so a test that asserts on the counter reads every other test's helpers
    /// too. Every test that can take helpers holds this lock first, so the counter is quiescent
    /// while it is asserted.
    static HELPER_TAKERS: Mutex<()> = Mutex::new(());

    /// Takes [`HELPER_TAKERS`], serializing this test against every other test that can hold a
    /// [`Helpers`] guard.
    fn lock_helper_takers() -> std::sync::MutexGuard<'static, ()> {
        HELPER_TAKERS
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    /// Records what the window walk holds after a vector, for the retention tests: the pages it
    /// keeps a candidate for, each with one chunk record. The walk holds no page record and no other
    /// chunk record; its fixed-size entry per page read (factor and generation) is not counted.
    pub(super) fn note_retained(kept: usize) {
        let now = (kept, kept);
        WALK_RETAINED.with(|peak| {
            let (p, c) = peak.get();
            peak.set((p.max(now.0), c.max(now.1)));
        });
    }

    #[test]
    fn a_query_value_beyond_float4_range_is_refused_not_turned_into_infinity() {
        // pgvector parses each value as a float4 and refuses one out of its range; a cast would make it infinite.
        for value in [1e39, -1e39, f64::from(f32::MAX) * 2.0] {
            let error = check_query(&[0.5, value]).expect_err("out of range");
            assert_eq!(error.code, crate::error::INVALID_ARGUMENT, "{value}");
        }
        assert_eq!(
            check_query(&[f64::from(f32::MAX), f64::from(f32::MIN)]).unwrap(),
            vec![f32::MAX, f32::MIN]
        );
    }

    const MODEL: &str = "openai:text-embedding-3-large";

    /// A sealed page whose chunk `i` holds `vectors[i]` (no vector for an empty one), written by
    /// `MODEL`. The brain's `embedding_dimensions` is set to the vectors' width first.
    fn page(store: &Store, source: &str, slug: &str, vectors: &[Vec<f32>], extra: Value) -> u64 {
        let mut input =
            json!({"type": "note", "title": slug, "compiled_truth": format!("body {slug}")});
        if let (Some(obj), Value::Object(more)) = (input.as_object_mut(), extra) {
            obj.extend(more);
        }
        let input: PageInput = serde_json::from_value(input).unwrap();
        let opts: PutPageOptions = serde_json::from_value(json!({"sourceId": source})).unwrap();
        store.put_page(slug, &input, &opts).unwrap();
        if let Some(v) = vectors.iter().find(|v| !v.is_empty()) {
            store
                .set_config("embedding_dimensions", &v.len().to_string())
                .unwrap();
        }
        let chunks: Vec<ChunkInput> = vectors
            .iter()
            .enumerate()
            .map(|(i, v)| {
                let mut chunk = json!({
                    "chunk_index": i, "chunk_text": format!("body {slug} {i}"),
                    "chunk_source": if i == 1 { "timeline" } else { "compiled_truth" },
                });
                if !v.is_empty() {
                    chunk["embedding"] = json!(v);
                    chunk["model"] = json!(MODEL);
                }
                serde_json::from_value(chunk).unwrap()
            })
            .collect();
        let up: UpsertChunksOptions =
            serde_json::from_value(json!({"sourceId": source, "seal": true})).unwrap();
        store.upsert_chunks(slug, &chunks, &up).unwrap();
        crate::pages::read_page(&*store.read().unwrap(), source, slug)
            .unwrap()
            .unwrap()
            .id
    }

    fn axis(i: usize, dims: usize) -> Vec<f32> {
        let mut v = vec![0.0; dims];
        v[i] = 1.0;
        v
    }

    fn q(values: &[f32]) -> Vec<f64> {
        values.iter().map(|v| f64::from(*v)).collect()
    }

    fn names(rows: &[Value]) -> Vec<String> {
        rows.iter()
            .map(|r| {
                let score = r["score"]
                    .as_f64()
                    .map_or("NaN".to_string(), |s| format!("{s:.4}"));
                format!(
                    "{}#{} {score}",
                    r["slug"].as_str().unwrap(),
                    r["chunk_index"]
                )
            })
            .collect()
    }

    fn opts(v: Value) -> VectorSearchOptions {
        serde_json::from_value(v).unwrap()
    }

    fn corpus() -> Store {
        let s = store();
        page(&s, "default", "a-exact", &[axis(0, 4)], json!({}));
        page(
            &s,
            "default",
            "b-tie1",
            &[vec![0.0, 1.0, 1.0, 0.0]],
            json!({}),
        );
        page(
            &s,
            "default",
            "c-tie2",
            &[vec![0.0, 1.0, 1.0, 0.0]],
            json!({}),
        );
        page(
            &s,
            "default",
            "d-multi",
            &[axis(1, 4), vec![1.0, 0.1, 0.0, 0.0]],
            json!({}),
        );
        page(
            &s,
            "default",
            "e-opposite",
            &[vec![-1.0, 0.0, 0.0, 0.0]],
            json!({}),
        );
        s
    }

    #[test]
    fn ranks_best_chunk_per_page_with_ties_by_page() {
        let s = corpus();
        let rows = s.search_vector(&q(&axis(0, 4)), &opts(json!({}))).unwrap();
        assert_eq!(
            names(&rows),
            [
                "a-exact#0 1.0000",
                "d-multi#1 0.9950",
                "b-tie1#0 0.0000",
                "c-tie2#0 0.0000",
                "e-opposite#0 -1.0000"
            ]
        );
        let mut keys: Vec<&String> = rows[0].as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(
            keys,
            [
                "chunk_id",
                "chunk_index",
                "chunk_source",
                "chunk_text",
                "page_id",
                "score",
                "slug",
                "source_id",
                "stale",
                "title",
                "type"
            ]
        );
        // A scaled query ranks the same; limit and offset cut the ranked list.
        let scaled = s
            .search_vector(&q(&[3.0, 0.0, 0.0, 0.0]), &opts(json!({})))
            .unwrap();
        assert_eq!(names(&scaled), names(&rows));
        let page2 = s
            .search_vector(&q(&axis(0, 4)), &opts(json!({"limit": 2, "offset": 2})))
            .unwrap();
        assert_eq!(names(&page2), ["b-tie1#0 0.0000", "c-tie2#0 0.0000"]);
        // An offset past int4 is refused by the index-walk statement; the joined (legacy guard) statement holds it
        // and skips every row.
        let past = s
            .search_vector(
                &q(&axis(0, 4)),
                &opts(json!({"offset": 3e9, "vector_legacy_guard": true})),
            )
            .unwrap();
        assert!(past.is_empty());
        let refused = s
            .search_vector(&q(&axis(0, 4)), &opts(json!({"offset": 3e9})))
            .unwrap_err();
        assert_eq!(
            refused.message,
            "invalid value for parameter \"hnsw.max_scan_tuples\": \"6000000200\""
        );
    }

    #[test]
    fn zero_query_gives_nan_rows_in_page_order() {
        let s = corpus();
        let rows = s.search_vector(&[0.0; 4], &opts(json!({}))).unwrap();
        assert_eq!(
            names(&rows),
            [
                "a-exact#0 NaN",
                "b-tie1#0 NaN",
                "c-tie2#0 NaN",
                "d-multi#0 NaN",
                "e-opposite#0 NaN"
            ]
        );
    }

    #[test]
    fn refuses_what_pglite_refuses_in_its_order() {
        let s = corpus();
        let err = |query: &[f64], o: Value| s.search_vector(query, &opts(o)).unwrap_err();
        let good = q(&axis(0, 4));
        let msg = |e: StoreError| (e.code, e.message);
        let invalid = |m: &str| ("invalid_argument", m.to_string());
        assert_eq!(
            msg(err(&[], json!({}))),
            invalid("vector must have at least 1 dimension")
        );
        assert_eq!(
            msg(err(&[1.0, f64::NAN, f64::INFINITY], json!({}))),
            invalid("NaN not allowed in vector")
        );
        assert_eq!(
            msg(err(&[f64::NEG_INFINITY], json!({}))),
            invalid("infinite value not allowed in vector")
        );
        assert_eq!(
            msg(err(&good, json!({"offset": 1.5}))),
            invalid("invalid input syntax for type integer: \"101.5\"")
        );
        assert_eq!(
            msg(err(&good, json!({"offset": "Infinity"}))),
            invalid("invalid value for parameter \"hnsw.max_scan_tuples\": \"Infinity\"")
        );
        assert_eq!(
            msg(err(&good, json!({"offset": "-Infinity"}))),
            invalid("invalid input syntax for type integer: \"-Infinity\"")
        );
        assert_eq!(
            msg(err(&good, json!({"offset": -200}))),
            invalid("LIMIT must not be negative")
        );
        assert_eq!(
            msg(err(&good, json!({"offset": -1}))),
            invalid("OFFSET must not be negative")
        );
        assert_eq!(
            msg(err(&[0.1; 8], json!({}))),
            invalid("different vector dimensions 8 and 4")
        );
        // A filter that leaves no candidate leaves nothing to compare.
        assert!(
            s.search_vector(&[0.1; 8], &opts(json!({"type": "person"})))
                .unwrap()
                .is_empty()
        );
        // The model guard runs after the dimension check.
        assert_eq!(
            msg(err(&[0.1; 8], json!({"model": "zzz"}))),
            invalid("different vector dimensions 8 and 4")
        );
        // An empty store has no vector to compare.
        assert!(
            store()
                .search_vector(&[0.1; 8], &opts(json!({})))
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn filters_apply_before_ranking() {
        let s = corpus();
        let src: SourceInput =
            serde_json::from_value(json!({"id": "src-b", "name": "src-b"})).unwrap();
        s.upsert_source(&src).unwrap();
        let arch: SourceInput =
            serde_json::from_value(json!({"id": "src-arch", "name": "src-arch"})).unwrap();
        s.upsert_source(&arch).unwrap();
        page(&s, "src-b", "f-srcb", &[axis(0, 4)], json!({}));
        page(&s, "src-arch", "g-archived", &[axis(0, 4)], json!({}));
        s.set_source_archived("src-arch", true).unwrap();
        page(&s, "default", "h-deleted", &[axis(0, 4)], json!({}));
        s.soft_delete_page("h-deleted", None).unwrap();
        page(
            &s,
            "default",
            "i-quarantined",
            &[axis(0, 4)],
            json!({"frontmatter": {"quarantine": true}}),
        );
        page(
            &s,
            "default",
            "j-pinned",
            &[axis(0, 4)],
            json!({"frontmatter": {"pinned_question": "x"}}),
        );
        page(&s, "default", "test/k-hidden", &[axis(0, 4)], json!({}));
        page(
            &s,
            "default",
            "l-person",
            &[axis(0, 4)],
            json!({"type": "person"}),
        );
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(top(json!({"limit": 3})), ["a-exact", "f-srcb", "l-person"]);
        assert_eq!(top(json!({"type": "person"})), ["l-person"]);
        assert_eq!(top(json!({"types": ["person", "x"]})), ["l-person"]);
        assert_eq!(top(json!({"source_ids": ["src-b"]})), ["f-srcb"]);
        assert_eq!(
            top(json!({"source_ids": ["src-arch"]})),
            Vec::<String>::new()
        );
        assert_eq!(
            top(json!({"exclude_slugs": ["a-exact"], "limit": 1})),
            ["f-srcb"]
        );
        assert_eq!(
            top(json!({"hard_excludes": [], "limit": 3})),
            ["a-exact", "f-srcb", "test/k-hidden"]
        );
        assert_eq!(
            top(json!({"hard_excludes": ["a-"], "limit": 1})),
            ["f-srcb"]
        );
        // Detail low drops the timeline chunk, so d-multi falls back to its other chunk.
        let low = s
            .search_vector(&q(&axis(0, 4)), &opts(json!({"detail": "low"})))
            .unwrap();
        assert!(names(&low).contains(&"d-multi#0 0.0000".to_string()));
        // Safe readers see a page only when its recorded chunker is at or above the safe fence chunker. A page
        // that records no version (a store written before chunks were stamped) is not certified safe: SQL's
        // `chunker_version >= 4` is NULL, and the keyword gate refuses it too.
        assert_eq!(
            top(json!({"require_safe_chunks": true, "limit": 1})),
            ["a-exact"]
        );
        let stamp = |version: Option<i16>| {
            s.write(|tx| {
                let mut p = crate::pages::read_page(&*tx, "default", "a-exact")?.unwrap();
                p.chunker_version = version;
                crate::pages::write_page(tx, &p)?;
                Ok(())
            })
            .unwrap();
        };
        stamp(None);
        assert_eq!(
            top(json!({"require_safe_chunks": true, "limit": 1})),
            ["f-srcb"]
        );
        // A page recorded as chunked before the safe fence chunker drops out too.
        stamp(Some(3));
        assert_eq!(
            top(json!({"require_safe_chunks": true, "limit": 1})),
            ["f-srcb"]
        );
        assert_eq!(top(json!({"limit": 1})), ["a-exact"]);
        // The model guard: the named model only; no model reads every vector until a migration starts.
        assert_eq!(top(json!({"model": MODEL, "limit": 1})), ["a-exact"]);
        assert!(top(json!({"model": "other:model"})).is_empty());
        s.set_config(MIGRATION_STATE_KEY, "running").unwrap();
        assert!(top(json!({})).is_empty());
        assert_eq!(top(json!({"model": MODEL, "limit": 1})), ["a-exact"]);
    }

    /// `excludePrivate` adds the page policy `privatePagesFilterForCaller('p')` before ranking: a hidden page never
    /// takes a result slot (so a limit counts only visible pages), whatever its score.
    #[test]
    fn exclude_private_hides_the_pages_the_page_policy_hides() {
        let s = corpus();
        page(
            &s,
            "default",
            "m-visibility",
            &[axis(0, 4)],
            json!({"frontmatter": {"visibility": "private"}}),
        );
        page(
            &s,
            "default",
            "n-access",
            &[axis(0, 4)],
            json!({"frontmatter": {"access": "private"}}),
        );
        page(
            &s,
            "default",
            "o-public",
            &[axis(0, 4)],
            json!({"frontmatter": {"visibility": "public", "access": "private"}}),
        );
        // A derived page (an atom) is private unless it says otherwise.
        page(
            &s,
            "default",
            "p-atom",
            &[axis(0, 4)],
            json!({"type": "atom"}),
        );
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        let all = ["a-exact", "m-visibility", "n-access", "o-public", "p-atom"];
        assert_eq!(top(json!({"limit": 5})), all);
        let policy = json!({"honorAliases": true, "entityPrivacy": true, "ownerOnly": "fn"});
        // The limit counts visible pages only: the hidden pages tie at the top score and take no slot.
        assert_eq!(
            top(json!({"limit": 3, "exclude_private": policy})),
            ["a-exact", "o-public", "d-multi"]
        );
        assert_eq!(
            top(json!({"limit": 2, "exclude_private": policy})),
            ["a-exact", "o-public"]
        );
        assert_eq!(
            top(json!({"limit": 1, "offset": 1, "exclude_private": policy})),
            ["o-public"]
        );
        // Without the alias keys only `visibility` (and a derived page's default) hides a page.
        let visibility_only =
            json!({"honorAliases": false, "entityPrivacy": true, "ownerOnly": "fn"});
        assert_eq!(
            top(json!({"limit": 3, "exclude_private": visibility_only})),
            ["a-exact", "n-access", "o-public"]
        );
        // With the privacy part of the entity gate relaxed, only the member-access part applies: nothing here is hidden.
        let relaxed = json!({"honorAliases": true, "entityPrivacy": false, "ownerOnly": "fn"});
        assert_eq!(top(json!({"limit": 5, "exclude_private": relaxed})), all);
        // `null` (excludePrivate off) hides nothing, and the policy composes with the other filters.
        assert_eq!(top(json!({"limit": 5, "exclude_private": null})), all);
        assert_eq!(
            top(json!({"exclude_private": policy, "type": "atom"})),
            Vec::<String>::new()
        );
        assert_eq!(
            top(json!({"exclude_private": policy, "exclude_slugs": ["a-exact"], "limit": 2})),
            ["o-public", "d-multi"]
        );
    }

    /// The owner-only part of the page policy: a page of an owner-only source never takes a result slot, nor (under the
    /// lineage form) a concept synthesized from one; under the closed form no page is served while the brain holds an
    /// owner-only source. A relaxed privacy part keeps it.
    #[test]
    fn exclude_private_hides_owner_only_pages_and_what_is_derived_from_them() {
        let s = corpus();
        let source: crate::sources::SourceInput =
            serde_json::from_value(json!({"id": "vault", "config": {"owner_only": true}})).unwrap();
        s.upsert_source(&source).unwrap();
        page(&s, "vault", "q-vault", &[axis(0, 4)], json!({}));
        let derived = json!({"frontmatter": {"synthesized_by": "dream", "visibility": "world"}, "type": "concept"});
        page(
            &s,
            "default",
            "r-from-vault",
            &[axis(0, 4)],
            derived.clone(),
        );
        page(&s, "default", "s-from-open", &[axis(0, 4)], derived);
        let link = |from: &str, to: &str, to_source: &str| {
            let options = crate::links::AddLinkOptions {
                link_type: Some("synthesized_from".into()),
                link_source: Some("concept-provenance".into()),
                to_source_id: Some(to_source.into()),
                ..Default::default()
            };
            s.add_link(from, to, &options).unwrap();
        };
        link("r-from-vault", "q-vault", "vault");
        link("s-from-open", "a-exact", "default");
        let top = |form: &str, privacy: bool| -> Vec<String> {
            let policy = json!({"honorAliases": true, "entityPrivacy": privacy, "ownerOnly": form});
            let o = opts(json!({"limit": 20, "exclude_private": policy}));
            let rows = s.search_vector(&q(&axis(0, 4)), &o).unwrap();
            let mut slugs: Vec<String> = rows
                .iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect();
            slugs.sort();
            slugs
        };
        let plain = opts(json!({"limit": 20}));
        let every = s.search_vector(&q(&axis(0, 4)), &plain).unwrap();
        let has = |slug: &str| every.iter().any(|r| r["slug"] == slug);
        assert!(has("q-vault") && has("r-from-vault"));
        for privacy in [true, false] {
            let served = top("fn", privacy);
            assert!(!served.iter().any(|x| x == "q-vault" || x == "r-from-vault"));
            assert!(served.iter().any(|x| x == "a-exact"));
            assert!(served.iter().any(|x| x == "s-from-open"));
            assert!(top("closed", privacy).is_empty());
        }
    }

    /// `where` (`frontmatterWhereClauses`): every key holds, a key's values OR together, a list
    /// field holds a value it contains, and the filter applies before the limit.
    #[test]
    fn where_keeps_the_pages_whose_frontmatter_holds_every_key() {
        let s = corpus();
        let fm = |v: Value| json!({ "frontmatter": v });
        page(
            &s,
            "default",
            "m-draft",
            &[axis(0, 4)],
            fm(json!({"status": "draft"})),
        );
        page(
            &s,
            "default",
            "n-listed",
            &[axis(0, 4)],
            fm(json!({"status": ["active", "x"]})),
        );
        page(
            &s,
            "default",
            "o-ranked",
            &[axis(0, 4)],
            fm(json!({"status": "active", "rank": 3})),
        );
        page(
            &s,
            "default",
            "p-pinned",
            &[axis(0, 4)],
            fm(json!({"pinned": true})),
        );
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        let all = ["a-exact", "m-draft", "n-listed", "o-ranked", "p-pinned"];
        assert_eq!(top(json!({"limit": 5})), all);
        assert_eq!(top(json!({"limit": 5, "where": []})), all);
        assert_eq!(
            top(json!({"where": [["status", ["active"]]]})),
            ["n-listed", "o-ranked"]
        );
        // The limit counts kept pages only: the dropped pages tie at the top score and take no slot.
        assert_eq!(
            top(json!({"limit": 1, "where": [["status", ["active"]]]})),
            ["n-listed"]
        );
        assert_eq!(
            top(json!({"limit": 1, "offset": 1, "where": [["status", ["active"]]]})),
            ["o-ranked"]
        );
        assert_eq!(
            top(json!({"where": [["status", ["draft", "x"]]]})),
            ["m-draft", "n-listed"]
        );
        // The member sends a string's numeric and boolean readings beside it.
        assert_eq!(top(json!({"where": [["rank", ["3", 3]]]})), ["o-ranked"]);
        assert_eq!(
            top(json!({"where": [["rank", ["3"]]]})),
            Vec::<String>::new()
        );
        assert_eq!(
            top(json!({"where": [["pinned", ["true", true]]]})),
            ["p-pinned"]
        );
        assert_eq!(
            top(json!({"where": [["status", ["active"]], ["rank", [3]]]})),
            ["o-ranked"]
        );
        assert_eq!(
            top(json!({"where": [["missing", ["x"]]]})),
            Vec::<String>::new()
        );
    }

    /// `afterDate` / `beforeDate`: a page is dated by its effective date, else its `updated_at`;
    /// a bound is strict unless inclusive, and applies before the limit.
    #[test]
    fn date_bounds_keep_the_pages_dated_inside_them() {
        let s = corpus();
        let on = |iso: &str| json!({ "effective_date": iso });
        page(
            &s,
            "default",
            "m-edge",
            &[axis(0, 4)],
            on("2026-02-01T00:00:00Z"),
        );
        page(
            &s,
            "default",
            "n-late",
            &[axis(0, 4)],
            on("2026-05-10T00:00:00Z"),
        );
        page(
            &s,
            "default",
            "o-old",
            &[axis(0, 4)],
            on("2019-07-04T00:00:00Z"),
        );
        // 2026-02-01T00:00:00Z in microseconds.
        let edge = "1769904000000000";
        let bound = |inclusive: bool| json!({ "micros": edge, "inclusive": inclusive });
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        let exclude = json!(["a-exact", "b-tie1", "c-tie2", "d-multi", "e-opposite"]);
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "after_date": bound(false)})),
            ["n-late"]
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "after_date": bound(true)})),
            ["m-edge", "n-late"]
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "before_date": bound(false)})),
            ["o-old"]
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "before_date": bound(true)})),
            ["m-edge", "o-old"]
        );
        // The limit counts kept pages only.
        assert_eq!(
            top(json!({"limit": 1, "before_date": bound(false), "exclude_slugs": ["a-exact"]})),
            ["o-old"]
        );
        // The corpus pages have no effective date: their `updated_at` (now) dates them.
        assert_eq!(
            top(json!({"limit": 3, "after_date": bound(true)})),
            ["a-exact", "m-edge", "n-late"]
        );
        let err = s
            .search_vector(
                &q(&axis(0, 4)),
                &opts(json!({"after_date": {"micros": "soon", "inclusive": false}})),
            )
            .unwrap_err();
        assert!(err.to_string().contains("afterDate"), "{err}");
    }

    /// A page written in a transaction that declares `tier` as the writer's trust tier.
    fn page_at(s: &Store, tier: &str, slug: &str) {
        let tx = s.begin_transaction(false).unwrap();
        let names = ["gbrain.write_trust_tier", "gbrain.write_origin"].map(String::from);
        tx.apply_write_trust(
            &names,
            &[tier.to_string(), r#"{"channel":"test"}"#.to_string()],
        )
        .unwrap();
        page(&tx, "default", slug, &[axis(0, 4)], json!({}));
        tx.commit_transaction().unwrap();
    }

    /// `minTrust` (`trustFloorSql`): a page's stamped tier at or above the floor, applied before
    /// the limit; an empty floor keeps every tier and a name that is no tier refuses.
    #[test]
    fn min_trust_keeps_the_pages_at_or_above_the_floor() {
        let s = corpus();
        page_at(&s, "operator_curated", "m-curated");
        page_at(&s, "tool_observed", "n-observed");
        page_at(&s, "agent_written", "o-agent");
        page_at(&s, "external_untrusted", "p-outside");
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        let exclude = json!(["a-exact", "b-tie1", "c-tie2", "d-multi", "e-opposite"]);
        let tiered = ["m-curated", "n-observed", "o-agent", "p-outside"];
        assert_eq!(top(json!({"exclude_slugs": exclude})), tiered);
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "min_trust": ""})),
            tiered
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "min_trust": "external_untrusted"})),
            tiered
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "min_trust": "tool_observed"})),
            ["m-curated", "n-observed"]
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "min_trust": "agent_written"})),
            ["m-curated", "n-observed", "o-agent"]
        );
        // The limit counts kept pages only: the dropped page ties at the top score and takes no slot.
        assert_eq!(
            top(
                json!({"limit": 1, "offset": 1, "exclude_slugs": ["a-exact"], "min_trust": "operator_curated"})
            ),
            Vec::<String>::new()
        );
        assert_eq!(
            top(
                json!({"limit": 1, "exclude_slugs": ["a-exact", "m-curated"], "min_trust": "tool_observed"})
            ),
            ["n-observed"]
        );
        let err = s
            .search_vector(&q(&axis(0, 4)), &opts(json!({"min_trust": "trusted"})))
            .unwrap_err();
        assert!(err.to_string().contains("names no trust tier"), "{err}");
    }

    /// A `flag` receipt on a page, in the given reason families.
    fn flag(s: &Store, slug: &str, families: &[&str]) {
        let families: Vec<String> = families.iter().map(|f| f.to_string()).collect();
        let fields = crate::trust::write_gate::ReceiptFields {
            content_hash: "h1".into(),
            tier: "agent_written".into(),
            detector_version: 1,
            verdict: "flag".into(),
            reason_families: families.clone(),
            reasons: families,
            detector_error: false,
            request_id: None,
        };
        assert!(
            s.upsert_page_write_gate_receipt("default", slug, fields)
                .unwrap()
                .is_some()
        );
    }

    /// `suppressFlagged` (`activationSuppressedSql`): a page at or below `agent_written` with a flag
    /// receipt in an activation family drops before the limit; a flag in another family, or on a
    /// page above `agent_written`, suppresses nothing.
    #[test]
    fn suppress_flagged_drops_the_flagged_pages_at_or_below_agent_written() {
        let s = corpus();
        page_at(&s, "operator_curated", "m-curated-flagged");
        page_at(&s, "agent_written", "n-agent-flagged");
        page_at(&s, "agent_written", "o-agent-other");
        page_at(&s, "agent_written", "p-agent");
        flag(&s, "m-curated-flagged", &["override"]);
        flag(&s, "n-agent-flagged", &["exfiltration"]);
        flag(&s, "o-agent-other", &["other"]);
        let top = |o: Value| -> Vec<String> {
            let rows = s.search_vector(&q(&axis(0, 4)), &opts(o)).unwrap();
            rows.iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        let exclude = json!(["a-exact", "b-tie1", "c-tie2", "d-multi", "e-opposite"]);
        assert_eq!(
            top(json!({"exclude_slugs": exclude})),
            [
                "m-curated-flagged",
                "n-agent-flagged",
                "o-agent-other",
                "p-agent"
            ]
        );
        assert_eq!(
            top(json!({"exclude_slugs": exclude, "suppress_flagged": true})),
            ["m-curated-flagged", "o-agent-other", "p-agent"]
        );
        // The limit counts kept pages only: the suppressed page takes no slot.
        assert_eq!(
            top(
                json!({"limit": 1, "exclude_slugs": ["a-exact", "m-curated-flagged"], "suppress_flagged": true})
            ),
            ["o-agent-other"]
        );
    }

    /// The feeder's guard cases that edit `content_chunks` with SQL: a chunk's model label and its
    /// text hash, edited on the chunk record here.
    #[test]
    fn a_named_model_needs_the_chunk_label_and_a_current_text_hash() {
        let s = store();
        let a = page(&s, "default", "a-exact", &[axis(0, 4)], json!({}));
        page(&s, "default", "b-other", &[axis(1, 4)], json!({}));
        let edit = |f: &dyn Fn(&mut ChunkRecord)| {
            s.write(|tx| {
                let mut chunk = crate::chunks::read_chunks(&*tx, a)?.remove(0);
                f(&mut chunk);
                crate::put_json(tx, &crate::keys::chunk(a, 0), &chunk)
            })
            .unwrap();
        };
        let top = |model: Option<&str>| -> Vec<String> {
            let o = opts(json!({"model": model}));
            s.search_vector(&q(&axis(0, 4)), &o)
                .unwrap()
                .iter()
                .map(|r| r["slug"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(top(Some(MODEL)), ["a-exact", "b-other"]);
        edit(&|c| {
            c.meta.insert("model".into(), json!("other:model"));
        });
        assert_eq!(top(Some("other:model")), ["a-exact"]);
        assert_eq!(top(Some(MODEL)), ["b-other"]);
        // A hash of other text hides the vector from a named model only.
        edit(&|c| c.embed.text_hash = Some(text_hash("other text")));
        assert!(top(Some("other:model")).is_empty());
        assert_eq!(top(None), ["a-exact", "b-other"]);
        // No hash at all counts as current.
        edit(&|c| c.embed.text_hash = None);
        assert_eq!(top(Some("other:model")), ["a-exact"]);
    }

    #[test]
    fn source_factors_scale_scores_but_not_unverified_stubs() {
        let s = store();
        page(
            &s,
            "default",
            "people/alice-example",
            &[vec![1.0, 1.0]],
            json!({}),
        );
        page(
            &s,
            "default",
            "people/bob-example",
            &[vec![1.0, 1.0]],
            json!({"frontmatter": {"provenance": "auto-extracted", "status": "unverified"}}),
        );
        page(&s, "default", "notes/top", &[vec![1.0, 0.0]], json!({}));
        let factors = json!({"source_factors": [["people/alice", 3.0], ["people/", 2.0]]});
        let rows = s.search_vector(&[1.0, 0.0], &opts(factors)).unwrap();
        assert_eq!(
            names(&rows),
            [
                "people/alice-example#0 2.1213",
                "notes/top#0 1.0000",
                "people/bob-example#0 0.7071"
            ]
        );
    }

    #[test]
    fn cache_reuses_an_index_until_the_generation_moves() {
        let s = corpus();
        let cache = VectorCache::default();
        let first = cache.index(&*s.read().unwrap()).unwrap();
        let again = cache.index(&*s.read().unwrap()).unwrap();
        assert!(Arc::ptr_eq(&first, &again));
        assert_eq!(first.chunks.len(), 6);
        let old = s.read().unwrap();
        page(&s, "default", "z-new", &[axis(2, 4)], json!({}));
        let rebuilt = cache.index(&*s.read().unwrap()).unwrap();
        assert!(!Arc::ptr_eq(&first, &rebuilt));
        assert_eq!(rebuilt.chunks.len(), 7);
        // An older snapshot gets its own index and leaves the newer one cached.
        let stale = cache.index(&*old).unwrap();
        assert_eq!(stale.chunks.len(), 6);
        assert!(Arc::ptr_eq(
            &rebuilt,
            &cache.index(&*s.read().unwrap()).unwrap()
        ));
        // A search over the cached index answers as one over a fresh index.
        let read = s.read().unwrap();
        let via_cache = search_chunks(
            &*read,
            &cache.index(&*read).unwrap(),
            &q(&axis(2, 4)),
            &opts(json!({"limit": 1})),
        )
        .unwrap();
        assert_eq!(names(&via_cache), ["z-new#0 1.0000"]);
    }

    #[test]
    fn take_vectors_rank_nearest_first_with_filters() {
        let s = store();
        let src: SourceInput =
            serde_json::from_value(json!({"id": "side", "name": "side"})).unwrap();
        s.upsert_source(&src).unwrap();
        let main = page(&s, "default", "takes-main", &[], json!({}));
        let side = page(&s, "side", "takes-side", &[], json!({}));
        let add = |page_id: u64, row: i32, claim: &str, holder: &str| {
            let input: TakeInput = serde_json::from_value(json!({
                "page_id": page_id, "row_num": row, "claim": claim, "kind": "take",
                "holder": holder, "weight": 0.5, "active": true,
            }))
            .unwrap();
            s.add_takes_batch(&[input]).unwrap();
        };
        add(main, 1, "axis zero take", "garry");
        add(main, 2, "axis one take", "alice");
        add(side, 1, "side axis zero take", "garry");
        let takes = all_takes(&*s.read().unwrap()).unwrap();
        let id = |claim: &str| takes.iter().find(|t| t.claim == claim).unwrap().id;
        s.set_config("embedding_dimensions", "2").unwrap();
        for (claim, v) in [
            ("axis zero take", vec![1.0f32, 0.0]),
            ("axis one take", vec![0.0, 1.0]),
            ("side axis zero take", vec![0.9, 0.1]),
        ] {
            let row = TakeEmbeddingInput {
                take_id: id(claim),
                embedding: v.iter().map(|x| f64::from(*x)).collect(),
                claim: claim.to_string(),
                model: MODEL.to_string(),
            };
            assert_eq!(s.update_take_embeddings(&[row]).unwrap(), 1);
        }
        let claims = |o: Value| -> Vec<String> {
            let o: TakesVectorOptions = serde_json::from_value(o).unwrap();
            s.search_takes_vector(&[1.0, 0.0], &o)
                .unwrap()
                .iter()
                .map(|r| r["claim"].as_str().unwrap().to_string())
                .collect()
        };
        assert_eq!(
            claims(json!({})),
            ["axis zero take", "side axis zero take", "axis one take"]
        );
        assert_eq!(claims(json!({"limit": 1})), ["axis zero take"]);
        assert_eq!(claims(json!({"allow_list": ["alice"]})), ["axis one take"]);
        assert_eq!(
            claims(json!({"source_ids": ["side"]})),
            ["side axis zero take"]
        );
        assert!(claims(json!({"allow_list": []})).is_empty());
        let row = &s
            .search_takes_vector(&[1.0, 0.0], &TakesVectorOptions::default())
            .unwrap()[0];
        assert_eq!(row["score"], json!(1.0));
        assert_eq!(row["weight"], json!(0.5));
        let err = s
            .search_takes_vector(&[1.0, 0.0, 0.0], &TakesVectorOptions::default())
            .unwrap_err();
        assert_eq!(err.message, "different vector dimensions 3 and 2");
        s.soft_delete_page("takes-side", Some("side")).unwrap();
        assert_eq!(
            claims(json!({"eligible_only": true})),
            ["axis zero take", "axis one take"]
        );
        // Marking a take or its owning page in needs_rederive hides it when eligible_only is true.
        let mark_take: crate::generations::needs_rederive::MarkRederiveArgs =
            serde_json::from_value(json!({
                "table": "takes", "ids": [id("axis one take").to_string()], "sourceId": "default",
                "reason": "purged", "hiddenNow": [],
            }))
            .unwrap();
        s.mark_needs_rederive(&mark_take).unwrap();
        assert_eq!(claims(json!({"eligible_only": true})), ["axis zero take"]);
        let mark_page: crate::generations::needs_rederive::MarkRederiveArgs =
            serde_json::from_value(json!({
                "table": "pages", "ids": [main.to_string()], "sourceId": "default",
                "reason": "purged", "hiddenNow": [],
            }))
            .unwrap();
        s.mark_needs_rederive(&mark_page).unwrap();
        assert!(claims(json!({"eligible_only": true})).is_empty());
    }

    #[test]
    fn dot_and_number_text() {
        let a: Vec<f32> = (0..19).map(|i| i as f32 * 0.5).collect();
        let naive: f64 = a.iter().map(|x| f64::from(*x) * f64::from(*x)).sum();
        assert!((dot(&a, &a) - naive).abs() < 1e-9);
        assert_eq!(js_number(101.5), "101.5");
        assert_eq!(js_number(1e-7), "1e-7");
        assert_eq!(js_number(1.5e21), "1.5e+21");
        assert_eq!(js_number(f64::NEG_INFINITY), "-Infinity");
    }

    // ---------------------------------------------------------------------------------------
    // The bounded scan answers what the full scan answers.

    /// The default path, the window walk and the full scan over one snapshot, as the text a caller
    /// would see (rows or the refusal).
    fn all_paths(s: &Store, query: &[f64], options: &VectorSearchOptions) -> [String; 3] {
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        let text = |r: Result<Vec<Value>>| match r {
            Ok(rows) => serde_json::to_string(&rows).unwrap(),
            Err(e) => format!("error: {e}"),
        };
        [ScanPath::Default, ScanPath::Walk, ScanPath::Full]
            .map(|path| text(search_chunks_by(&*read, &index, query, options, path)))
    }

    #[test]
    fn bounded_scan_matches_full_scan_on_ties_nan_factors_and_offsets() {
        let s = corpus();
        page(&s, "default", "f-zero", &[vec![0.0; 4]], json!({}));
        page(
            &s,
            "default",
            "g-tie3",
            &[vec![0.0, 1.0, 1.0, 0.0], vec![0.0, 1.0, 1.0, 0.0]],
            json!({}),
        );
        let queries = [
            q(&[1.0, 0.0, 0.0, 0.0]),
            q(&[0.0, 1.0, 1.0, 0.0]),
            q(&[0.0; 4]),
            q(&[-1.0, 0.5, 0.0, 0.0]),
        ];
        let factor_sets = [
            json!([]),
            json!([["b-", 2.0], ["d-", 0.5]]),
            json!([["a-", -1.0], ["e-", 0.0]]),
            json!([["c-", 1.0], ["g-", 3.0]]),
        ];
        for query in &queries {
            for factors in &factor_sets {
                for (limit, offset) in [
                    (0, json!(0)),
                    (1, json!(0)),
                    (2, json!(1)),
                    (3, json!(5)),
                    (20, json!(0)),
                    (2, json!(1e18)),
                    (2, json!("Infinity")),
                ] {
                    let o =
                        opts(json!({"limit": limit, "offset": offset, "source_factors": factors}));
                    let [default, walk, full] = all_paths(&s, query, &o);
                    let at =
                        format!("query {query:?} factors {factors} limit {limit} offset {offset}");
                    assert_eq!(default, full, "{at}");
                    assert_eq!(walk, full, "{at}");
                }
            }
        }
    }

    #[test]
    fn the_bounded_scan_reads_only_the_pages_that_can_rank() {
        let s = store();
        page(&s, "default", "best", &[axis(0, 4)], json!({}));
        for i in 0..30 {
            page(
                &s,
                "default",
                &format!("far-{i:02}"),
                &[vec![0.1, 1.0, 0.0, 0.0]],
                json!({}),
            );
        }
        let query = q(&[1.0, 0.0, 0.0, 0.0]);
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        let o = opts(json!({"limit": 1}));
        let mut reads = [0usize; 2];
        let mut rows = Vec::new();
        for (slot, path) in [ScanPath::Default, ScanPath::Full].into_iter().enumerate() {
            PAGES_READ.with(|n| n.set(0));
            rows.push(search_chunks_by(&*read, &index, &query, &o, path).unwrap());
            reads[slot] = PAGES_READ.with(|n| n.get());
        }
        assert_eq!(names(&rows[0]), ["best#0 1.0000"]);
        assert_eq!(rows[0], rows[1]);
        assert_eq!(reads, [1, 31]);
    }

    #[test]
    fn the_window_walk_does_not_retain_pages_or_chunks_that_produced_no_candidate() {
        // A filter that admits nothing must not leave every page the walk read in memory, and a page
        // that has a candidate keeps only the chunks that can be one.
        let s = store();
        for i in 0..30 {
            page(
                &s,
                "default",
                &format!("p-{i:02}"),
                &[
                    vec![0.1 + i as f32, 1.0, 0.0, 0.0],
                    vec![1.0, 0.1, 0.0, 0.0],
                ],
                json!({}),
            );
        }
        let query = q(&[1.0, 0.0, 0.0, 0.0]);
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        let walk = |o: Value| {
            WALK_RETAINED.with(|n| n.set((0, 0)));
            let rows = search_chunks_by(&*read, &index, &query, &opts(o), ScanPath::Walk).unwrap();
            (rows, WALK_RETAINED.with(|n| n.get()))
        };
        let (rows, retained) = walk(json!({"limit": 1, "language": "rust"}));
        assert!(rows.is_empty());
        assert_eq!(
            retained,
            (0, 0),
            "pages and chunks retained after no candidate"
        );
        let (rows, retained) = walk(json!({"limit": 1, "detail": "low"}));
        assert_eq!(rows.len(), 1);
        assert_eq!(retained.1, retained.0, "one admitted chunk kept per page");
        // The answer is the full scan's.
        let o = opts(json!({"limit": 5, "detail": "low"}));
        let [default, walked, full] = all_paths(&s, &query, &o);
        assert_eq!(default, full);
        assert_eq!(walked, full);
    }

    #[test]
    fn a_page_that_only_ties_the_last_kept_hit_is_still_read() {
        // `y-low` scores 0.25 * 2 = 0.5 and `x-high` scores 0.5 * 1 = 0.5, a tie the lower page id
        // wins. `x-high` reaches the bound 0.5 * 2 = 1.0 first, so the scan meets `y-low` with a
        // full heap whose last hit ties `y-low`'s bound: stopping there would drop the winner.
        let s = store();
        let mut wide = vec![1.0f32; 16];
        page(&s, "default", "y-low", &[wide.clone()], json!({}));
        wide[4..].iter_mut().for_each(|v| *v = 0.0);
        page(&s, "default", "x-high", &[wide], json!({}));
        let mut query = vec![0.0; 16];
        query[0] = 1.0;
        let o = opts(json!({"limit": 1, "source_factors": [["y-", 2.0]]}));
        let [bounded, walk, full] = all_paths(&s, &query, &o);
        assert_eq!(bounded, full);
        assert_eq!(walk, full);
        assert_eq!(
            names(&s.search_vector(&query, &o).unwrap()),
            ["y-low#0 0.5000"]
        );
    }

    #[test]
    fn a_run_of_identical_vectors_loads_only_as_many_pages_as_the_window_takes() {
        // 300 pages hold the same vector, so all 300 chunks tie at one distance. The window of a
        // limit-1 search holds 100 chunks, taken by chunk id, so the walk reads 100 pages, not
        // the 300 of the run. The answer is the full scan's.
        let s = store();
        for i in 0..300 {
            page(
                &s,
                "default",
                &format!("same-{i:03}"),
                &[axis(0, 4)],
                json!({}),
            );
        }
        let query = q(&axis(0, 4));
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        let o = opts(json!({"limit": 1}));
        WALK_RETAINED.with(|n| n.set((0, 0)));
        let rows = search_chunks_by(&*read, &index, &query, &o, ScanPath::Walk).unwrap();
        let (pages, chunks) = WALK_RETAINED.with(|n| n.get());
        assert_eq!(names(&rows), ["same-000#0 1.0000"]);
        assert!(
            pages <= initial_window(0, 1) && chunks <= initial_window(0, 1),
            "the walk held {pages} pages and {chunks} chunks for a window of {}",
            initial_window(0, 1)
        );
        let [default, walked, full] = all_paths(&s, &query, &o);
        assert_eq!(walked, full);
        assert_eq!(default, full);
    }

    /// A read that counts what a search reads: every `get` and every entry a scan hands back, and
    /// the `get`s of chunk records (`K page_id index`) on their own.
    struct CountingRead<'a> {
        inner: &'a dyn KvRead,
        reads: std::cell::Cell<usize>,
        chunk_gets: std::cell::Cell<usize>,
    }

    impl KvRead for CountingRead<'_> {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            self.reads.set(self.reads.get() + 1);
            if key.first() == Some(&keys::CHUNK) && key.len() == keys::chunk(0, 0).len() {
                self.chunk_gets.set(self.chunk_gets.get() + 1);
            }
            self.inner.get(key)
        }

        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            self.inner.scan(start, end, reverse, &mut |k, v| {
                self.reads.set(self.reads.get() + 1);
                f(k, v)
            })
        }
    }

    /// `pages` pages of `per_page` chunks hold the same vector, so every chunk ties at one
    /// distance, and a limit-1 search walks a window of 100 of them. Returns the rows, the records
    /// read and the chunk records read by `get`, for one search over an index already built.
    fn tied_walk(pages: usize, per_page: usize) -> (Vec<String>, usize, usize) {
        tied_walk_from(pages, per_page, true)
    }

    /// `tied_walk`, from an index whose chunk ids a walk already read (`warm`) or not (the first
    /// walk after a rebuild, which reads each chunk vector's id).
    fn tied_walk_from(pages: usize, per_page: usize, warm: bool) -> (Vec<String>, usize, usize) {
        // A tie of `PARALLEL_MIN_VECTORS` chunks or more takes helpers, so no parallel test may
        // assert on the helper budget while this walk runs.
        let _helpers = lock_helper_takers();
        let s = store();
        for i in 0..pages {
            page(
                &s,
                "default",
                &format!("same-{i:04}"),
                &vec![axis(0, 4); per_page],
                json!({}),
            );
        }
        let query = q(&axis(0, 4));
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        if warm {
            index.chunk_ids(&*read).unwrap();
        }
        let counting = CountingRead {
            inner: &*read,
            reads: Default::default(),
            chunk_gets: Default::default(),
        };
        let o = opts(json!({"limit": 1}));
        let rows = search_chunks_by(&counting, &index, &query, &o, ScanPath::Walk).unwrap();
        let [default, walked, full] = all_paths(&s, &query, &o);
        assert_eq!(walked, full);
        assert_eq!(default, full);
        (
            names(&rows),
            counting.reads.get(),
            counting.chunk_gets.get(),
        )
    }

    /// MF-1, vector search memory on ties: a run of equal distances is cut to the window by
    /// (distance, chunk id) without reading or holding a chunk record for every vector of the run,
    /// so what a small-limit search reads does not grow with the size of the tie, whether the tie
    /// spans many pages or many chunks of one page. Postgres sorts with a limit
    /// (`ORDER BY dist, id LIMIT n`) and keeps only `n` rows.
    #[test]
    fn a_long_tie_reads_no_more_than_a_short_one() {
        let window = initial_window(0, 1);
        // The walk reads a chunk record for each vector its window takes, and each kept hit's
        // record once more for its row (at most one hit per page, at most the window).
        let bound = 2 * window;
        // One page: 10,000 tied chunks read exactly what 4 windows of tied chunks read.
        let (rows, long_reads, chunk_gets) = tied_walk(1, 10_000);
        let (short_rows, short_reads, short_chunk_gets) = tied_walk(1, 4 * window);
        assert_eq!(rows, ["same-0000#0 1.0000"]);
        assert_eq!(short_rows, rows);
        // The window's 100 chunk records, and the returned hit's once more to recheck it.
        assert_eq!(
            chunk_gets,
            window + 1,
            "chunk records read for the 10,000 tie"
        );
        assert!(
            chunk_gets <= bound && short_chunk_gets <= bound,
            "chunk records read: {chunk_gets} for a tie of 10000 chunks, {short_chunk_gets} for {}, window {window}",
            4 * window
        );
        assert_eq!(
            long_reads, short_reads,
            "a one-page tie of 10000 chunks read {long_reads} records against {short_reads}"
        );
        // The first walk after a rebuild also reads each chunk vector's id once. Master read
        // 20,007 records (10,000 chunk records by key) on every search of this tie, so even that
        // first walk reads no more than master did.
        let (cold_rows, cold_reads, cold_chunk_gets) = tied_walk_from(1, 10_000, false);
        assert_eq!(cold_rows, rows);
        assert!(
            cold_chunk_gets <= 10_000 + bound && cold_reads <= 20_007,
            "the first walk after a rebuild read {cold_reads} records, {cold_chunk_gets} chunk records"
        );
        // A tie over 4x more pages reads exactly what the shorter one reads.
        let (short_rows, short_reads, short_chunk_gets) = tied_walk(3 * window, 1);
        let (long_rows, long_reads, long_chunk_gets) = tied_walk(12 * window, 1);
        assert_eq!(short_rows, ["same-0000#0 1.0000"]);
        assert_eq!(long_rows, short_rows);
        assert!(
            short_chunk_gets <= bound && long_chunk_gets <= bound,
            "chunk records read one by one: {short_chunk_gets} for a tie of {}, {long_chunk_gets} for a tie of {}, window {window}",
            3 * window,
            12 * window
        );
        assert_eq!(
            long_reads, short_reads,
            "a tie 4x longer read {long_reads} records against {short_reads}"
        );
    }

    /// The walk's order is the full scan's: (distance, chunk id), then vector position, the full
    /// scan's stable sort. A seed can store one chunk id at two places; the tie between them goes
    /// to the earlier vector on every path.
    #[test]
    fn nearest_first_breaks_a_repeated_chunk_id_by_vector_position() {
        let n = 3000;
        // Every chunk id appears twice, at positions far apart, and the ids run backwards.
        let ids: Vec<Option<u64>> = (0..n).map(|i| Some(((n - i) % (n / 2)) as u64)).collect();
        let dists = vec![0.0; n];
        let mut want: Vec<usize> = (0..n).collect();
        want.sort_by(|a, b| ids[*a].cmp(&ids[*b]));
        for batch in [1, 7, 1024, n] {
            let mut nearest = NearestFirst::new(&dists, &ids);
            let got: Vec<usize> = std::iter::from_fn(|| nearest.next(batch)).collect();
            assert_eq!(got, want, "batch {batch}");
        }
    }

    /// A walk whose filters keep rejecting tied vectors sorts each batch at least as large as all
    /// it sorted before, so it partitions the run O(log n) times, not once per fixed-size batch.
    #[test]
    fn nearest_first_grows_its_batches_through_a_long_tie() {
        let n = 200_000;
        let ids: Vec<Option<u64>> = (0..n).map(|i| Some(i as u64)).collect();
        let dists = vec![0.0; n];
        let mut nearest = NearestFirst::new(&dists, &ids);
        NEAREST_SORTS.with(|c| c.set(0));
        let mut seen = 0;
        while let Some(vector) = nearest.next(1024) {
            assert_eq!(vector, seen);
            seen += 1;
        }
        assert_eq!(seen, n);
        let sorts = NEAREST_SORTS.with(|c| c.get());
        // 1024, 1024, 2048, ... doubles past 200,000 in 9 sorts.
        assert!(
            sorts <= 9,
            "{sorts} sorts for a tie of {n} in batches of 1024"
        );
    }

    /// The index's chunk ids are the chunk records' ids, read by key when a walk first needs them:
    /// one read per chunk vector and no scan of the chunk records or the chunk-id entries, however
    /// many chunks hold no vector (a scan inside a transaction copies its range's staged entries).
    #[test]
    fn the_index_holds_each_vectors_chunk_id() {
        let s = store();
        page(&s, "default", "two", &[axis(0, 4), axis(1, 4)], json!({}));
        page(&s, "default", "one", &[axis(0, 4)], json!({}));
        page(&s, "default", "bare", &vec![Vec::new(); 50], json!({}));
        let read = s.read().unwrap();
        let mut chunks = Vec::new();
        scan_chunk_vectors(&*read, &mut |v| {
            chunks.push(IndexedVector::new(v));
            true
        })
        .unwrap();
        let expected: Vec<Option<u64>> = chunks
            .iter()
            .map(|v| {
                crate::get_json::<ChunkRecord>(&*read, &keys::chunk(v.id, v.chunk_index))
                    .unwrap()
                    .map(|c| c.id)
            })
            .collect();
        assert_eq!(expected.len(), 3);
        assert!(expected.iter().all(Option::is_some));
        let counting = CountingRead {
            inner: &*read,
            reads: Default::default(),
            chunk_gets: Default::default(),
        };
        let ids = read_chunk_ids(&counting, &chunks).unwrap();
        assert_eq!(ids, expected);
        assert_eq!(
            (counting.reads.get(), counting.chunk_gets.get()),
            (3, 3),
            "one chunk record read per vector, nothing scanned"
        );
        let index = VectorIndex::build(&*read, 0).unwrap();
        assert_eq!(&*index.chunk_ids(&*read).unwrap(), expected.as_slice());
    }

    /// The window's hits are its first `offset + limit` in hit order (score, page id, chunk id),
    /// with the chunk record each page's best chunk was admitted with; only those pages' records
    /// are read.
    #[test]
    fn window_hits_read_only_the_pages_they_return() {
        let s = store();
        let ids: Vec<u64> = (0..101)
            .map(|i| {
                page(
                    &s,
                    "default",
                    &format!("w-{i:03}"),
                    &[axis(0, 4)],
                    json!({}),
                )
            })
            .collect();
        let read = s.read().unwrap();
        let chunk = |page_id: u64| {
            crate::get_json::<ChunkRecord>(&*read, &keys::chunk(page_id, 0))
                .unwrap()
                .unwrap()
        };
        let mut window = WindowPages::default();
        let options = opts(json!({}));
        let scan = ChunkScan {
            read: &*read,
            options: &options,
            bounds: ScanBounds::parse(&options).unwrap(),
            query_len: 4,
            migrating: None,
            archived: HashMap::new(),
            owner_only: OwnerOnlyCache::default(),
        };
        // Every page ties at score 1 but the last, which scores 2 (a source factor).
        for (n, &id) in ids.iter().enumerate() {
            let factor = if n == 100 { 2.0 } else { 1.0 };
            window.take(&scan, (id, factor), &chunk(id), 1.0);
        }
        let mut read_pages = Vec::new();
        let hits = window
            .hits(2, |page_id, _| {
                read_pages.push(page_id);
                read_page_by_id(&*read, page_id)
            })
            .unwrap();
        assert_eq!(read_pages, [ids[100], ids[0]]);
        let got: Vec<(u64, u64, f64)> = hits
            .iter()
            .map(|h| (h.page.id, h.chunk.id, h.score))
            .collect();
        assert_eq!(
            got,
            [
                (ids[100], chunk(ids[100]).id, 2.0),
                (ids[0], chunk(ids[0]).id, 1.0)
            ]
        );
    }

    /// A statement that puts another chunk id at a place holding a vector, and writes no vector,
    /// moves the vector generation, so the cached index (and its chunk ids) is rebuilt.
    #[test]
    fn a_new_chunk_id_under_a_kept_vector_moves_the_vector_generation() {
        let s = store();
        let page_id = page(&s, "default", "kept", &[axis(0, 4)], json!({}));
        let before = vector_generation(&*s.read().unwrap()).unwrap();
        let key = keys::chunk(page_id, 0);
        let mut chunk: ChunkRecord = crate::get_json(&*s.read().unwrap(), &key).unwrap().unwrap();
        chunk.id += 1000;
        s.write(|tx| crate::put_json(tx, &key, &chunk)).unwrap();
        let read = s.read().unwrap();
        assert_eq!(vector_generation(&*read).unwrap(), before + 1);
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        assert_eq!(&*index.chunk_ids(&*read).unwrap(), [Some(chunk.id)]);
        // A chunk write that leaves the id alone moves nothing.
        chunk.chunk_text.push_str(" more");
        s.write(|tx| crate::put_json(tx, &key, &chunk)).unwrap();
        assert_eq!(vector_generation(&*s.read().unwrap()).unwrap(), before + 1);
        // A statement that changes the id and writes the vector too moves it once, by its vector
        // write: the guard adds nothing then.
        chunk.id += 1000;
        s.write(|tx| {
            crate::put_json(tx, &key, &chunk)?;
            crate::embeddings::put_chunk_vector(tx, page_id, 0, "m", 0, &axis(1, 4))
        })
        .unwrap();
        let read = s.read().unwrap();
        assert_eq!(vector_generation(&*read).unwrap(), before + 2);
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        assert_eq!(&*index.chunk_ids(&*read).unwrap(), [Some(chunk.id)]);
    }

    /// Chunk writes with no vector involved leave the vector generation alone: new chunks with no
    /// embedding (new chunk ids at places that hold no vector), on a new page and on a page that
    /// already holds vectors, and a page write.
    #[test]
    fn a_chunk_write_without_a_vector_leaves_the_vector_generation_alone() {
        let s = store();
        page(&s, "default", "kept", &[axis(0, 4)], json!({}));
        let before = vector_generation(&*s.read().unwrap()).unwrap();
        page(&s, "default", "plain", &[vec![], vec![]], json!({}));
        assert_eq!(vector_generation(&*s.read().unwrap()).unwrap(), before);
        let read = s.read().unwrap();
        let kept = crate::pages::read_page(&*read, "default", "kept")
            .unwrap()
            .unwrap()
            .id;
        let mut extra: ChunkRecord = crate::get_json(&*read, &keys::chunk(kept, 0))
            .unwrap()
            .unwrap();
        drop(read);
        extra.chunk_index = 7;
        extra.id += 5000;
        s.write(|tx| crate::put_json(tx, &keys::chunk(kept, 7), &extra))
            .unwrap();
        assert_eq!(vector_generation(&*s.read().unwrap()).unwrap(), before);
        // A page write with the same body keeps its chunks and vectors: nothing moves. A body edit
        // drops the stale vector, which moves the generation once, as it did before the guard.
        let put = |body: &str| {
            let input: PageInput = serde_json::from_value(
                json!({"type": "note", "title": "kept", "compiled_truth": body}),
            )
            .unwrap();
            let opts: PutPageOptions =
                serde_json::from_value(json!({"sourceId": "default"})).unwrap();
            s.put_page("kept", &input, &opts).unwrap();
            vector_generation(&*s.read().unwrap()).unwrap()
        };
        assert_eq!(put("body kept"), before);
        assert_eq!(put("body kept, edited"), before + 1);
        assert_eq!(put("body kept, edited"), before + 1);
    }

    /// A unit vector at `angle` radians from axis 0 toward axis 1: a larger angle is farther from
    /// the axis-0 query.
    fn at(angle: f32) -> Vec<f32> {
        vec![angle.cos(), angle.sin(), 0.0, 0.0]
    }

    /// Every path's rows as names, after checking that the three paths agree. A crowd above
    /// `PARALLEL_MIN_VECTORS` takes helpers on every path, so this holds the helper lock: no
    /// parallel test may assert on the helper budget while these searches run.
    fn window_names(s: &Store, query: &[f64], o: Value) -> Vec<String> {
        let _helpers = lock_helper_takers();
        let o = opts(o);
        let [default, walk, full] = all_paths(s, query, &o);
        assert_eq!(default, full, "{o:?}");
        assert_eq!(walk, full, "{o:?}");
        names(&s.search_vector(query, &o).unwrap())
    }

    /// The window takes the nearest admitted chunks by distance, then chunk id: with more tied
    /// chunks than the window holds, the page whose tied chunk has the lower chunk id wins, not
    /// the page with the lower page id.
    #[test]
    fn the_window_takes_tied_chunks_by_chunk_id() {
        let s = store();
        page(&s, "default", "tie-a", &[], json!({}));
        page(&s, "default", "tie-b", &vec![axis(0, 4); 100], json!({}));
        page(&s, "default", "tie-a", &[axis(0, 4)], json!({}));
        let query = q(&axis(0, 4));
        assert_eq!(
            window_names(&s, &query, json!({"limit": 1})),
            ["tie-b#0 1.0000"]
        );
        // A limit-1 window of 100 holds only tie-b's chunks; at offset 1 the window is 101.
        assert_eq!(
            window_names(&s, &query, json!({"limit": 1, "offset": 1})),
            ["tie-b#0 1.0000"]
        );
        assert_eq!(
            window_names(&s, &query, json!({"limit": 2})),
            ["tie-a#0 1.0000", "tie-b#0 1.0000"]
        );
    }

    /// While the window is full and holds fewer pages than `offset + limit`, it widens x4, at
    /// most three times (100, 400, 1600, 6400 for a small limit).
    #[test]
    fn the_window_widens_three_times_for_a_page_that_fills_it() {
        let crowd =
            |n: usize| -> Vec<Vec<f32>> { (0..n).map(|i| at(0.01 + i as f32 * 0.0001)).collect() };
        let query = q(&axis(0, 4));
        let s = store();
        page(&s, "default", "crowd", &crowd(150), json!({}));
        page(&s, "default", "far", &[at(1.0)], json!({}));
        let rows = window_names(&s, &query, json!({"limit": 2}));
        assert_eq!(
            rows.iter()
                .map(|r| &r[..r.find('#').unwrap()])
                .collect::<Vec<_>>(),
            ["crowd", "far"]
        );
        // 6399 crowd chunks: the last window, 6400, holds the far page too.
        let s = store();
        page(&s, "default", "crowd", &crowd(6399), json!({}));
        page(&s, "default", "far", &[at(1.0)], json!({}));
        assert_eq!(window_names(&s, &query, json!({"limit": 2})).len(), 2);
        // 6400 crowd chunks fill the last window: the far page is not reached.
        let s = store();
        page(&s, "default", "crowd", &crowd(6400), json!({}));
        page(&s, "default", "far", &[at(1.0)], json!({}));
        let rows = window_names(&s, &query, json!({"limit": 2}));
        assert_eq!(rows.len(), 1);
        assert!(rows[0].starts_with("crowd#0 "), "{rows:?}");
        // A filtered-out page takes no window slot.
        assert_eq!(
            window_names(&s, &query, json!({"limit": 2, "exclude_slugs": ["crowd"]})).len(),
            1
        );
    }

    /// A zero vector's distance is NaN, which the window orders last; a NaN score still ranks
    /// first among the window's pages.
    #[test]
    fn a_nan_distance_enters_the_window_last() {
        let query = q(&axis(0, 4));
        let s = store();
        page(&s, "default", "near", &vec![axis(0, 4); 100], json!({}));
        page(&s, "default", "zero", &[vec![0.0; 4]], json!({}));
        assert_eq!(
            window_names(&s, &query, json!({"limit": 1})),
            ["near#0 1.0000"]
        );
        let s = store();
        page(&s, "default", "near", &vec![axis(0, 4); 99], json!({}));
        page(&s, "default", "zero", &[vec![0.0; 4]], json!({}));
        assert_eq!(
            window_names(&s, &query, json!({"limit": 1})),
            ["zero#0 NaN"]
        );
    }

    /// With a model named, a chunk whose text changed after embedding takes a window slot and is
    /// dropped after the window, as PGLite's freshness filter outside its window drops it.
    #[test]
    fn a_stale_chunk_takes_a_window_slot_and_does_not_rank() {
        let s = store();
        let crowd = page(&s, "default", "crowd", &vec![axis(0, 4); 100], json!({}));
        page(&s, "default", "far", &[at(1.0)], json!({}));
        s.write(|tx| {
            for mut chunk in crate::chunks::read_chunks(&*tx, crowd)? {
                chunk.embed.text_hash = Some(text_hash("other text"));
                crate::put_json(tx, &crate::keys::chunk(crowd, chunk.chunk_index), &chunk)?;
            }
            Ok(())
        })
        .unwrap();
        let query = q(&axis(0, 4));
        // The first window holds only stale chunks, so it is full with no page; the next holds far.
        let rows = window_names(&s, &query, json!({"limit": 1, "model": MODEL}));
        assert_eq!(rows.len(), 1);
        assert!(rows[0].starts_with("far#0 "), "{rows:?}");
        // With no model named the content hash is not checked.
        assert_eq!(
            window_names(&s, &query, json!({"limit": 1})),
            ["crowd#0 1.0000"]
        );
    }

    /// The three paths agree past the first window: crowded pages, tied and zero vectors, page
    /// filters and source factors over 300 chunks.
    #[test]
    fn the_paths_agree_on_windows_past_the_first() {
        let mut rng = 0x9e37_79b9_u64;
        let mut next = move |n: u64| {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            rng % n
        };
        let s = store();
        let mut total = 0;
        for p in 0..40 {
            let n = if p % 7 == 0 { 40 } else { 1 + next(6) as usize };
            total += n;
            let vectors: Vec<Vec<f32>> = (0..n)
                .map(|_| match next(10) {
                    0 => vec![0.0; 4],
                    1..=3 => axis(0, 4),
                    _ => (0..4).map(|_| next(5) as f32 - 1.0).collect(),
                })
                .collect();
            let kind = if p % 3 == 0 { "concept" } else { "note" };
            let slug = format!("{}-{p:02}", ["a", "b", "c"][p % 3]);
            page(&s, "default", &slug, &vectors, json!({"type": kind}));
        }
        assert!(total > 300, "{total}");
        let queries = [
            q(&axis(0, 4)),
            q(&[1.0, 1.0, 0.0, -1.0]),
            q(&[0.0, 0.0, 1.0, 0.0]),
        ];
        for query in &queries {
            for (limit, offset) in [(1, 0), (2, 0), (5, 3), (30, 0), (60, 50), (20, 140)] {
                for extra in [
                    json!({}),
                    json!({"type": "note"}),
                    json!({"exclude_slugs": ["a-00", "a-21", "a-35"]}),
                    json!({"source_factors": [["b-", 2.0], ["c-", -1.0]]}),
                    json!({"model": MODEL}),
                ] {
                    let mut o = json!({"limit": limit, "offset": offset});
                    o.as_object_mut()
                        .unwrap()
                        .extend(extra.as_object().unwrap().clone());
                    let o = opts(o);
                    let [default, walk, full] = all_paths(&s, query, &o);
                    assert_eq!(default, full, "{o:?}");
                    assert_eq!(walk, full, "{o:?}");
                }
            }
        }
    }

    #[test]
    fn mixed_widths_and_bad_factors_take_the_full_scan_and_refuse_alike() {
        let s = corpus();
        page(
            &s,
            "default",
            "z-wide",
            &[vec![1.0, 0.0, 0.0, 0.0, 0.0]],
            json!({}),
        );
        for limit in [0, 1, 5] {
            let o = opts(json!({"limit": limit}));
            let [bounded, walk, full] = all_paths(&s, &q(&[1.0, 0.0, 0.0, 0.0]), &o);
            assert!(full.starts_with("error: "), "{full}");
            assert_eq!(bounded, full);
            assert_eq!(walk, full);
        }
        let s = corpus();
        for factor in [f64::INFINITY, f64::NAN] {
            let o = VectorSearchOptions {
                limit: Some(3),
                source_factors: vec![("a-".to_string(), factor)],
                ..VectorSearchOptions::default()
            };
            let [bounded, walk, full] = all_paths(&s, &q(&[1.0, 0.0, 0.0, 0.0]), &o);
            assert_eq!(bounded, full);
            assert_eq!(walk, full);
        }
        // A query of another width than every stored vector refuses on both paths.
        let [bounded, walk, full] = all_paths(&s, &q(&[1.0, 0.0]), &opts(json!({})));
        assert!(full.starts_with("error: "), "{full}");
        assert_eq!(bounded, full);
        assert_eq!(walk, full);
    }

    #[test]
    fn distances_split_across_threads_equal_the_serial_distances() {
        // The final assert reads the helper budget, so no parallel test may hold helpers.
        let _helpers = lock_helper_takers();
        let mut rng = 0x1234_5678_u64;
        let mut next = || {
            rng ^= rng << 13;
            rng ^= rng >> 7;
            rng ^= rng << 17;
            ((rng >> 40) as f32 / (1u64 << 24) as f32) - 0.5
        };
        let vectors: Vec<IndexedVector> = (0..PARALLEL_MIN_VECTORS * 2 + 7)
            .map(|i| {
                let v: Vec<f32> = (0..9).map(|_| next()).collect();
                IndexedVector::new(&StoredVector {
                    id: i as u64,
                    chunk_index: 0,
                    model: String::new(),
                    embedded_at_us: 0,
                    vector: if i % 997 == 0 { vec![0.0; 9] } else { v },
                })
            })
            .collect();
        let query: Vec<f32> = (0..9).map(|_| next()).collect();
        let norm = dot(&query, &query);
        let parallel = distances(&query, norm, &vectors);
        let serial: Vec<f64> = vectors
            .iter()
            .map(|v| 1.0 - cosine(&query, norm, v))
            .collect();
        assert_eq!(parallel.len(), serial.len());
        for (a, b) in parallel.iter().zip(&serial) {
            assert_eq!(a.to_bits(), b.to_bits());
        }
        assert_eq!(HELPERS_IN_USE.load(AtomicOrdering::Relaxed), 0);
    }

    /// A read that answers one key with `then` once a switch is on, and turns the switch on at the
    /// first `get` of `trigger`: a record that another statement of a shared transaction changed
    /// between two reads of one search.
    struct ChangingRead<'a> {
        inner: &'a dyn KvRead,
        trigger: Vec<u8>,
        key: Vec<u8>,
        then: Option<Vec<u8>>,
        on: std::cell::Cell<bool>,
    }

    impl KvRead for ChangingRead<'_> {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            if key == self.trigger.as_slice() {
                self.on.set(true);
            }
            if self.on.get() && key == self.key.as_slice() {
                return Ok(self.then.clone());
            }
            self.inner.get(key)
        }

        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            self.inner.scan(start, end, reverse, f)
        }
    }

    /// `win` (score 1) and `run` (score 0.6) are each one page's only chunk vector. A limit-1 walk
    /// admits both; after it reads `run`'s page, `key` reads as `then`.
    fn walk_while_changing(
        key: impl Fn(u64) -> Vec<u8>,
        then: impl Fn(&dyn KvRead, u64) -> Option<Vec<u8>>,
    ) -> Vec<String> {
        let s = store();
        let win = page(&s, "default", "win", &[axis(0, 4)], json!({}));
        let run = page(&s, "default", "run", &[vec![0.6, 0.8, 0.0, 0.0]], json!({}));
        let read = s.read().unwrap();
        let index = load_index(&*read, Some(&s.vectors)).unwrap();
        let changing = ChangingRead {
            inner: &*read,
            trigger: keys::page_id(run),
            key: key(win),
            then: then(&*read, win),
            on: std::cell::Cell::new(false),
        };
        let o = opts(json!({"limit": 1}));
        let rows =
            search_chunks_by(&changing, &index, &q(&axis(0, 4)), &o, ScanPath::Walk).unwrap();
        names(&rows)
    }

    /// A chunk the walk admitted, then changed before the walk returns it, is read again at the
    /// end: the walk never pairs a page with a chunk record it no longer holds. The changed hit is
    /// dropped and the next candidate fills the row.
    #[test]
    fn an_admitted_chunk_that_changed_is_read_again_before_it_is_returned() {
        let rows = walk_while_changing(
            |win| keys::chunk(win, 0),
            |read, win| {
                let mut chunk: ChunkRecord = crate::get_json(read, &keys::chunk(win, 0))
                    .unwrap()
                    .unwrap();
                chunk.chunk_text = "rewritten by another statement".into();
                Some(serde_json::to_vec(&chunk).unwrap())
            },
        );
        assert_eq!(rows, ["run#0 0.6000"]);
    }

    /// A winner whose page is gone by the end of the walk is dropped before the window is cut to
    /// the limit, so the next candidate still fills the row.
    #[test]
    fn a_dropped_winner_still_leaves_a_full_result() {
        let rows = walk_while_changing(keys::page_id, |_, _| None);
        assert_eq!(rows, ["run#0 0.6000"]);
    }

    /// A read that answers one chunk record with bytes that do not decode.
    struct DamagedChunkRead<'a> {
        inner: &'a dyn KvRead,
        damaged: Vec<u8>,
    }

    impl KvRead for DamagedChunkRead<'_> {
        fn get(&self, key: &[u8]) -> Result<Option<Vec<u8>>> {
            if key == self.damaged.as_slice() {
                return Ok(Some(b"{".to_vec()));
            }
            self.inner.get(key)
        }

        fn scan(
            &self,
            start: &[u8],
            end: &[u8],
            reverse: bool,
            f: &mut dyn FnMut(&[u8], &[u8]) -> bool,
        ) -> Result<()> {
            self.inner.scan(start, end, reverse, &mut |k, v| {
                if k == self.damaged.as_slice() {
                    f(k, b"{")
                } else {
                    f(k, v)
                }
            })
        }
    }

    /// Building the index reads what it read before the chunk ids were kept: the vectors, and no
    /// chunk record. So a cold search costs no more than it did, and a chunk record that does not
    /// decode cannot fail a take search, which never reads chunks.
    #[test]
    fn building_the_index_reads_no_chunk_record() {
        let s = store();
        let main = page(&s, "default", "main", &[axis(0, 2), axis(1, 2)], json!({}));
        page(&s, "default", "other", &[axis(0, 2)], json!({}));
        let input: TakeInput = serde_json::from_value(json!({
            "page_id": main, "row_num": 1, "claim": "a take", "kind": "take",
            "holder": "garry", "weight": 0.5, "active": true,
        }))
        .unwrap();
        s.add_takes_batch(&[input]).unwrap();
        let take_id = all_takes(&*s.read().unwrap()).unwrap()[0].id;
        let row = TakeEmbeddingInput {
            take_id,
            embedding: vec![1.0, 0.0],
            claim: "a take".into(),
            model: MODEL.to_string(),
        };
        assert_eq!(s.update_take_embeddings(&[row]).unwrap(), 1);
        let read = s.read().unwrap();
        let counting = CountingRead {
            inner: &*read,
            reads: Default::default(),
            chunk_gets: Default::default(),
        };
        let index = VectorIndex::build(&counting, 0).unwrap();
        assert_eq!(index.chunks.len(), 3);
        assert_eq!(
            counting.chunk_gets.get(),
            0,
            "chunk records read to build the index"
        );
        let damaged = DamagedChunkRead {
            inner: &*read,
            damaged: keys::chunk(main, 0),
        };
        let index = load_index(&damaged, None).unwrap();
        let rows = search_takes(
            &damaged,
            &index,
            &[1.0, 0.0],
            &TakesVectorOptions::default(),
        )
        .unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0]["claim"], json!("a take"));
    }

    /// A search on a transaction's store that runs while a sibling statement has a chunk deleted,
    /// and that statement then fails, leaves no index behind built from the dropped writes: the
    /// next search sees the chunk again.
    #[test]
    fn a_failed_statement_leaves_no_index_built_from_its_writes() {
        let s = store();
        let near = page(&s, "default", "near", &[axis(0, 4)], json!({}));
        for i in 0..150 {
            page(
                &s,
                "default",
                &format!("far-{i:03}"),
                &[vec![0.5, 1.0, 0.0, 0.0]],
                json!({}),
            );
        }
        let query = q(&axis(0, 4));
        let o = opts(json!({"limit": 1}));
        let bound = s.begin_transaction(false).unwrap();
        assert_eq!(
            names(&bound.search_vector(&query, &o).unwrap()),
            ["near#0 1.0000"]
        );
        bound.vectors.clear();
        let failed = bound.write(|w| {
            w.delete(&keys::chunk(near, 0))?;
            let during = bound.search_vector(&query, &o)?;
            assert_ne!(names(&during), ["near#0 1.0000"]);
            Err::<(), _>(StoreError::new(
                crate::error::INVALID_STATE,
                "the statement fails",
            ))
        });
        assert!(failed.is_err());
        assert_eq!(
            names(&bound.search_vector(&query, &o).unwrap()),
            ["near#0 1.0000"]
        );
        bound.rollback_transaction().unwrap();
    }

    /// `near` (score 1) and 150 `far` pages (score 0.4472) on a transaction's store, which a
    /// limit-1 search answers with `near`.
    fn shared_transaction() -> (Store, Arc<Store>, u64) {
        let s = store();
        let near = page(&s, "default", "near", &[axis(0, 4)], json!({}));
        for i in 0..150 {
            page(
                &s,
                "default",
                &format!("far-{i:03}"),
                &[vec![0.5, 1.0, 0.0, 0.0]],
                json!({}),
            );
        }
        let bound = Arc::new(s.begin_transaction(false).unwrap());
        (s, bound, near)
    }

    fn near_first(bound: &Store) -> Vec<String> {
        names(
            &bound
                .search_vector(&q(&axis(0, 4)), &opts(json!({"limit": 1})))
                .unwrap(),
        )
    }

    /// Runs a vector search on `bound` from another thread while a statement on this thread has
    /// deleted `near`'s chunk, and ends the statement with `end` only once the search is waiting
    /// for it (the `WAITING_FOR_STATEMENT` seam: the search found the statement running).
    /// Returns the search's rows (or its error code) and the statement's result (`Err` when it
    /// panicked).
    fn search_during_statement(
        bound: &Arc<Store>,
        near: u64,
        end: fn() -> Result<()>,
    ) -> (
        std::result::Result<Vec<String>, String>,
        std::thread::Result<Result<()>>,
    ) {
        let (waiting_tx, waiting) = std::sync::mpsc::channel::<()>();
        let (started_tx, started) = std::sync::mpsc::channel::<()>();
        let reader = {
            let bound = Arc::clone(bound);
            std::thread::spawn(move || {
                started.recv().unwrap();
                crate::transactions::WAITING_FOR_STATEMENT.with(|seam| {
                    *seam.borrow_mut() = Some(Box::new(move || waiting_tx.send(()).unwrap()));
                });
                bound
                    .search_vector(&q(&axis(0, 4)), &opts(json!({"limit": 1})))
                    .map(|rows| names(&rows))
                    .map_err(|e| e.code.to_string())
            })
        };
        let statement = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            bound.write(|w| {
                w.delete(&keys::chunk(near, 0))?;
                started_tx.send(()).unwrap();
                // A bound, not a sleep: a search that never waits fails here rather than hangs.
                waiting
                    .recv_timeout(std::time::Duration::from_secs(60))
                    .expect("the search waits for the running statement");
                end()
            })
        }));
        // The reader holds the receiving end: with the sender gone, a statement that ended before
        // the handshake ends the reader's wait for it too, so the test fails rather than hangs.
        drop(started_tx);
        (reader.join().unwrap(), statement)
    }

    /// A vector search on a transaction's store that another thread shares never reads the state
    /// of a sibling statement still running: it waits for the statement to end, as statements on
    /// one Postgres connection run one at a time. So a search never pairs a page or chunk read
    /// before that statement with one read during it (a page made owner-only, a chunk replaced or
    /// removed under the window), and never sees writes the statement then takes back.
    #[test]
    fn a_search_on_a_shared_transaction_waits_for_a_running_statement() {
        let (_s, bound, near) = shared_transaction();
        assert_eq!(near_first(&bound), ["near#0 1.0000"]);
        let (during, statement) = search_during_statement(&bound, near, || {
            Err(StoreError::new(
                crate::error::INVALID_STATE,
                "the statement fails",
            ))
        });
        assert!(statement.unwrap().is_err());
        assert_eq!(during, Ok(vec!["near#0 1.0000".to_string()]));
        bound.rollback_transaction().unwrap();
    }

    /// A statement that panics on a shared transaction leaves the transaction rollback-only: a
    /// vector search that waited for it and a plain read after it are refused, never answered from
    /// the statement's half-made writes; only a rollback ends it, and that keeps nothing.
    #[test]
    fn a_statement_that_panics_leaves_no_writes_for_later_reads() {
        let (s, bound, near) = shared_transaction();
        assert_eq!(near_first(&bound), ["near#0 1.0000"]);
        let (during, statement) =
            search_during_statement(&bound, near, || panic!("a member panics mid-statement"));
        assert!(statement.is_err(), "the statement panicked");
        let read_after = bound
            .read()
            .and_then(|read| read.get(&keys::chunk(near, 0)))
            .map(|chunk| chunk.is_some())
            .map_err(|e| e.code.to_string());
        let invalid = crate::error::INVALID_STATE.to_string();
        assert_eq!(
            (during.err(), read_after.err()),
            (Some(invalid.clone()), Some(invalid)),
            "(the waiting search's error, a plain read's error after the panic)"
        );
        assert_eq!(
            bound.commit_transaction().map_err(|e| e.code.to_string()),
            Err(crate::error::INVALID_STATE.to_string())
        );
        bound.rollback_transaction().unwrap();
        assert_eq!(near_first(&s), ["near#0 1.0000"]);
        assert!(
            s.read()
                .unwrap()
                .get(&keys::chunk(near, 0))
                .unwrap()
                .is_some()
        );
    }

    mod differential {
        //! Random small brains: the bounded scan's bytes equal the full scan's for every filter,
        //! factor set, limit and offset drawn.
        use super::*;
        use proptest::prelude::*;

        const PREFIXES: &[&str] = &["a/", "b/", "c/", "test/"];

        #[derive(Debug, Clone)]
        struct PageSpec {
            prefix: usize,
            side: bool,
            concept: bool,
            stub: bool,
            hidden: bool,
            chunks: Vec<Vec<f32>>,
        }

        fn page_spec() -> impl Strategy<Value = PageSpec> {
            let component = prop::sample::select(vec![-1.0f32, 0.0, 0.5, 1.0]);
            (
                0..PREFIXES.len(),
                any::<bool>(),
                any::<bool>(),
                prop::bool::weighted(0.2),
                prop::bool::weighted(0.1),
                prop::collection::vec(prop::collection::vec(component, 3), 1..4),
            )
                .prop_map(|(prefix, side, concept, stub, hidden, chunks)| PageSpec {
                    prefix,
                    side,
                    concept,
                    stub,
                    hidden,
                    chunks,
                })
        }

        fn options() -> impl Strategy<Value = Value> {
            let factor = prop::sample::select(vec![-1.0f64, 0.0, 0.5, 1.0, 1.3, 2.0]);
            (
                0u64..8,
                0u64..4,
                prop::collection::vec(factor, PREFIXES.len()),
                prop::collection::vec(any::<bool>(), PREFIXES.len()),
                0..4usize,
                any::<bool>(),
                any::<bool>(),
            )
                .prop_map(|(limit, offset, factors, on, filter, low, model)| {
                    let source_factors: Vec<Value> = PREFIXES
                        .iter()
                        .zip(factors.iter().zip(&on))
                        .filter(|(_, (_, on))| **on)
                        .map(|(p, (f, _))| json!([p, f]))
                        .collect();
                    let mut o =
                        json!({"limit": limit, "offset": offset, "source_factors": source_factors});
                    match filter {
                        1 => o["source_ids"] = json!(["side"]),
                        2 => o["types"] = json!(["concept"]),
                        3 => o["hard_excludes"] = json!([]),
                        _ => {}
                    }
                    if low {
                        o["detail"] = json!("low");
                    }
                    if model {
                        o["model"] = json!(MODEL);
                    }
                    o
                })
        }

        proptest! {
            #![proptest_config(ProptestConfig {
                cases: 48,
                // No regression files in the source tree, as the crate's other property tests.
                failure_persistence: None,
                ..ProptestConfig::default()
            })]
            #[test]
            fn bounded_equals_full(
                pages in prop::collection::vec(page_spec(), 1..12),
                query in prop::collection::vec(prop::sample::select(vec![-1.0f64, 0.0, 0.5, 1.0]), 3),
                runs in prop::collection::vec(options(), 1..6),
            ) {
                let s = store();
                s.upsert_source(&SourceInput { id: "side".to_string(), ..SourceInput::default() }).unwrap();
                for (i, spec) in pages.iter().enumerate() {
                    let mut fm = json!({});
                    if spec.stub {
                        fm = json!({"provenance": "auto-extracted", "status": "unverified"});
                    }
                    if spec.hidden {
                        fm["quarantine"] = json!(true);
                    }
                    let extra = json!({
                        "type": if spec.concept { "concept" } else { "note" },
                        "frontmatter": fm,
                    });
                    let source = if spec.side { "side" } else { "default" };
                    page(&s, source, &format!("{}p{i}", PREFIXES[spec.prefix]), &spec.chunks, extra);
                }
                for run in runs {
                    let o = opts(run.clone());
                    let [bounded, walk, full] = all_paths(&s, &query, &o);
                    prop_assert_eq!(&walk, &full, "options {}", run);
                    prop_assert_eq!(bounded, full, "options {}", run);
                }
            }

            #[test]
            fn page_bound_is_at_least_every_score(
                raws in prop::collection::vec(-1.0f64..=1.0, 1..6),
                factors in prop::collection::vec(prop::sample::select(vec![-2.0f64, -0.5, 0.0, 0.3, 1.0, 1.5]), 0..4),
            ) {
                let set: Vec<f64> = std::iter::once(1.0).chain(factors.iter().copied()).collect();
                let bound = page_bound(&raws, &set);
                for raw in &raws {
                    for factor in &set {
                        prop_assert!((raw * factor).total_cmp(&bound).is_le());
                    }
                }
            }
        }
    }
}
