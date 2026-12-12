# The brain store: Vector search

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

`searchVector` and `searchTakesVector`, served by an exact flat scan over the stored vectors
(`rust/crates/gbrain-store/src/vectors.rs`). The TypeScript members
(`src/core/rust-engine/store-members/vectors.ts`) resolve what PGLite's shared statement
(`src/core/search/vector-statement.ts`, `engine-sql/takes.ts`) resolves in TypeScript before it runs: the
limit clamp and its warning, `resolveHardExcludes`, the source scope, the source-boost map (already sorted
longest prefix first, empty at `detail: 'high'`), `requiresSafeChunks` and the model the guard requires. The
store gets plain values and answers PGLite's row shapes.

Keys: none. This family writes nothing. It reads the embeddings family's records (`B 'c'` chunk vectors,
`B 't'` take vectors, `B 'g'` the vector generation; see `embeddings.rs`) through `scan_chunk_vectors`,
`scan_take_vectors` and `vector_generation`, and every read goes through `Store::read`, so a search sees
one committed snapshot.

## searchVector

- The candidate window, as PGLite's statement (`vector-statement.ts`) and pool (`vector-pool.ts`) take it:
  the nearest `offset + max(limit * 5, 100)` admitted chunks, by distance (`embedding <=> q`, NaN last, as
  Postgres orders it), then chunk id. Only the window's chunks can rank. While the window is full and holds
  fewer than `offset + limit` pages, it widens x4, to at most `max(initial, 20000)`, at most three times
  (100, 400, 1,600, 6,400 for a limit of 20 or less); then the pages it holds are the answer, even when they
  are fewer than the limit. A chunk is admitted by the page and chunk filters: soft delete, archived source,
  `quarantine` / `pinned_question` frontmatter, hard-exclude prefixes, `type` / `types`, `exclude_slugs`,
  the source scope, `detail: 'low'` (compiled-truth chunks only), `language`, `symbolKind`, the safe-chunk
  rule and the chunk's visibility (a chunk of a page whose chunks are not sealed to its current revision is
  not read), and by the model's generation filter below. A filtered-out chunk takes no window slot.
- The model guard, as PGLite's: with a model, a chunk is admitted only when its model label is that model,
  and it ranks only when its text hash is the hash of its current text, or absent (`chunks::EmbedState`; the
  store keeps sha256 where PGLite keeps md5, and only equality is compared). The hash is checked after the
  window, as PGLite's indexed statement checks it outside its window, so a stale chunk takes a window slot.
  With no model (PGLite's NULL), every vector counts unless the `embedding_migration.state` config row
  exists.
- Score: pgvector's cosine of the query and the stored float32 vector, summed in float64 and kept in
  [-1, 1], times the page's source factor (an unverified auto-extracted stub takes no factor). It matches
  PGLite within 1e-6. A zero vector on either side gives NaN; NaN ranks first, as Postgres orders it, and
  goes out as `null` (the member turns it back into `NaN`).
- One row per page, its best chunk in the window (ties: the lower chunk id). Rows sort by score, then page id, then chunk
  id; `offset` and `limit` apply after the sort.

## How searchVector reads

The answer is the full scan's, byte for byte; only the reading order changes. Reading a page and its
chunks costs far more than scoring a vector, so the store scores first and reads as few pages as it can:

1. Every chunk vector of the cached index is scored (`embedding <=> q`, the same arithmetic as above),
   split across the machine's cores when there are at least 4,096 vectors. Helper threads come from one
   process-wide budget (cores minus one), so concurrent searches share the cores.
2. The window walk (`window_walk`): the vectors are sorted in window order, distance, then chunk id, then
   vector position, a batch at a time (`select_nth_unstable`); each batch is at least as large as all sorted
   before it, so a walk whose filters keep rejecting a long tie sorts it O(log n) times. The chunk ids come
   from the cached index: building the index reads no chunk record; the first walk after a build reads each
   chunk vector's record once, by key, and keeps the ids with the index. So the order is total and a run of
   equal distances is cut at the batch like any other. Each page is read once, with every filter, the model
   guard and the source factor, when its first vector comes up, without its chunks; each chunk record is read
   when its own vector comes up. Admitted chunks fill the window; the window widens as above, continuing
   from where it stopped. Pages and chunks past the window are never read, inside a run of equal distances
   too: a run of 300 identical vectors under a window of 100 reads 100 pages, not 300 (unit test
   `a_run_of_identical_vectors_loads_only_as_many_pages_as_the_window_takes`), and a limit-1 tie of 10,000
   chunks on one page reads 101 chunk records (100 for the window, 1 to recheck the returned hit), what a tie of 400 reads (unit test
   `a_long_tie_reads_no_more_than_a_short_one`). The walk holds a fixed-size entry per page read and each
   kept page's best chunk record. At the end it takes the hits in rank order and reads each one's page
   again, until `offset + limit` stand: a hit whose page terms or chunk changed since the walk admitted it
   (another statement of a shared transaction) is dropped and the next takes its place.
3. The bounded scan, when every vector fits the first window (so the window holds every admitted chunk).
   Each page gets a bound: the largest of `raw * f` over its best and worst raw score and every factor `f`
   the call can apply (1 and each source factor). A product is monotone in the raw for a fixed factor, so
   no chunk of the page can score above it. A NaN raw gives a NaN bound, which ranks first. Pages are read
   in bound order; the best `offset + limit` hits are kept, and the scan stops when the next page's bound
   ranks strictly below the last kept hit (a tie is still read, since a lower page id wins it). A source
   factor that is not a finite number has no bound, so that call takes the walk.

The full scan reads every page, admits every chunk and sorts them all; it answers a call when the stored
vectors have more than one width (so the width refusal stays the one above) and when
`GBRAIN_RUST_VECTOR_SCAN=full` is set (the bench's reference; `=walk` forces the walk; read on every call).
With no model and an embedding
migration running, the store returns no rows at once, as the full scan would. The unit tests run every case
through all three paths and compare the bytes.

Measured with `rust/bench/vector-scan.sh` (an invented corpus, 1536 dims, 2 chunks per page on average,
limit 50, 8 vCPU Xeon 6975P-C): unfiltered p50 165 ms before and 8.6 ms after at 10,000 pages, 887 ms
before and 28.5 ms after at 50,000 pages. A filter that keeps few pages reads more of them before the top
settles (a 4% source at 50,000 pages: 239 ms before, 74 ms after). With the candidate window (same bench and machine, 40 queries,
limit 50, the main-branch binary and this one on the same store), p50/p99 in ms: unfiltered 8.7/14.1 before
and 9.1/10.4 after at 10,000 pages, 28.5/35.5 and 22.4/26.7 at 50,000; the 4% source 59.9/66.8 and
30.2/33.6 at 10,000, 104.4/122.6 and 57.1/68.1 at 50,000; the type filter 37.9/44.9 and 17.7/20.3 at
10,000, 89.9/109.4 and 38.9/44.3 at 50,000. Three more interleaved runs at 10,000 pages agree; the one loss
is about 0.3 ms at the unfiltered 10,000-page p50. An earlier run of the same binaries measured the
filtered "before" cases faster (34 ms and 70 ms for the 4% source), unexplained. `verify` compared 404
cases per size through the default path, the walk and the full scan with 0 mismatches. These benches ran before the keyed lookups, when
`cosinesByChunkIds` read every page (about 590 ms at 50,000 pages); it now reads only the pages that hold the asked
chunk ids ([keyed-index.md](keyed-index.md), `## cosinesByChunkIds` below).

## searchTakesVector

Active takes with a vector, nearest first (ties: the lower take id; PGLite leaves a tie to the database).
Filters: the holder allow list (`null` reads every holder, a `null` element matches nothing), the source
scope on the take's page, and with an eligibility policy the page's soft delete and quarantine. The store also
reads `exclude_private` (the caller's page policy), `min_trust` (the trust floor over the take's stored tier) and
`suppress_flagged`. Rows have
the shape `searchTakes` returns, with the cosine as `score`.

## Differences from PGLite

- **Refusal code.** A query PGLite cannot parse and an offset its `LIMIT`/`OFFSET` cannot take refuse
  with `invalid_argument` and PostgreSQL's message, in PGLite's order: an empty vector, a NaN, an infinite
  value, then the candidate limit (`offset + max(limit * 5, 100)`; the texts here are the index-walk statement's, which
  binds the window as int4, and the bigint statement says `bigint` where they say `integer` (next bullet): a fraction gives
  `invalid input syntax for type integer: "101.5"`, a negative one `LIMIT must not be negative`; a fraction whose
  whole part is past the type, such as `-2147484000.125`, gives `value "-2147484000.125" is out of range for type
  integer`, as Postgres refuses a digit that would overflow before it looks at what follows; a whole part of
  -2147483649 (one below the minimum) with a fraction, `-2147483649.5`, is still `invalid input syntax for type
  integer`, because Postgres 16 and later compare the value with the type's own bound only after the text that follows;
  `-2147483650.5` is out of range), then a negative offset. PGLite throws SQLSTATE `22000`, `22P02` and `2201X`; the store has no SQLSTATE codes.
- **Infinite and huge offsets.** JSON has no infinity, so the member sends a non-finite offset as text
  (`"Infinity"`). An offset the SQL statement cannot hold is refused, with the number JavaScript prints, never
  saturated into an empty page. Which refusal an offset gets depends on the statement the SQL builder takes, and the
  column, the filters and `vectorLegacyGuard` pick it, never the length of the query vector. A search on a column
  with an HNSW index (`hnswIndexExpected`) that sets no type or date filter, no `where` (an empty one counts) and no
  `vectorLegacyGuard` takes the index-walk statement, which sets `hnsw.max_scan_tuples` to `max(2000, 2 * window)` as
  an int4: past a window of 1073741823 (an offset past 1073741723 at a window of 100) it refuses with
  `invalid value for parameter "hnsw.max_scan_tuples": "<number>"`. A type or date filter, any `where` (an empty one
  too), `vectorLegacyGuard` or a column with no HNSW index (more than 2,000 dimensions for a `vector` column, 4,000
  for a `halfvec` one) takes the bigint statement: it refuses text such as `1e+21`, a fraction and a value past
  int8 (`invalid input syntax for type bigint`, `value "<number>" is out of range for type bigint`), and holds
  anything else.
- **Source-scoped offsets.** A scoped search walks the index too, or runs a plain pool statement, depending on the
  scope's share of the pages, which PGLite and Postgres read from planner statistics and an asynchronous count and
  this store does not weigh. Once the offset plus the candidate window `max(limit * 5, 100)` passes 42,949,672 (2^31 / 50,
  where the walk setting overflows an int4 for a small scope) they refuse in some states and return `[]` in others.
  A window below -42,949,672 gets a refusal text that depends on the same state: `LIMIT must not be negative`,
  `integer out of range`, or a bigint range or syntax text. The member refuses a scoped search whose window is past
  either bound with `engine_capability_missing` naming the limit (`above 42,949,672` or `below -42,949,672`), and a
  type filter or a `where` does not spare it: either one turns the index walk off, but the scope scan still sets
  `hnsw.max_scan_tuples`, so a scoped search with one is refused in some scope states too. Two
  cases are never refused for this: `vectorLegacyGuard`, and a column with no HNSW index. Their statements bind
  bigint parameters, so every engine holds the offset (up to int8, as above). From -42,949,672 to 42,949,672 the
  engines agree, and a negative window in that range gets `LIMIT must not be negative` from each.
  The one difference is the text of a fractional offset, described below. In rare states
  PGLite and Postgres return `[]` where this engine refuses. Matching the scope-share estimate is a design follow-up.
  A scoped search with a fractional offset inside those bounds keeps one difference: with no type filter, a mid or
  tiny scope runs the joined statement and says `invalid input syntax for type bigint`, where this engine says
  `integer`. Both refuse; the parity case pins both texts.
- **Dimensions.** A query whose length differs from a stored vector's refuses with
  `different vector dimensions <query> and <stored>`, as soon as the scan compares the first vector the
  filters admit. When the filters admit no vector, or the brain has none, nothing is compared and the
  answer is `[]` (PGLite fails the same way). The dimension check runs before the model guard.
- **Exact candidates.** The window is taken over the exact distance order, so it holds the same chunks as
  PGLite's exact plan; an HNSW plan's approximate window can hold others. With no index walk, scope scan or
  exact fallback, the HNSW knobs (`hnswIterativeScan`; `vectorLegacyGuard` only picks which refusals an offset gets) change nothing and
  `onVectorPoolMeta` is never called. Postgres's exact fallback after the last widening checks the content
  hash inside its window; the store checks it after the window, as PGLite does, so the two can differ only
  when stale chunks fill the last window (RUST_ENGINE.md row 59; pinned by the unit test
  `a_stale_chunk_takes_a_window_slot_and_does_not_rank`).
- **`excludePrivate`.** A truthy one hides the pages the page policy hides, as `facts/privacy.rs`
  `page_hidden` reads it (`privatePagesFilterForCaller('p')`: private visibility or access, derived pages
  whose origin is private, the member-access rules). The policy is checked per page before ranking, so a
  hidden page never takes a result slot and a limit counts only visible pages. The policy also carries the owner-only rule
  (`ownerOnly`, as `page_hidden` reads it): a page of an owner-only source never takes a slot, nor does a concept
  synthesized from one, and under the closed form no page is served while the brain holds an owner-only source. A page named in `owner_only_marks` (a hard delete of an owner-only input, `keyword.md`) stays hidden on every page-reading member, because the cache reads the sources and the marks together.
  The TypeScript member sends the policy (`honorAliases`, `entityPrivacy`, `ownerOnly`) as `exclude_private`; a caller whose policy is wider than the
  store's refuses (`private-provenance.ts`). `excludePrivate` also turns on the safe-chunk rule, as in
  PGLite (`requiresSafeChunks`). A safe reader sees a page only when its `chunker_version` is 4 or more,
  as in SQL (`chunker_version >= 4`) and the keyword gate: a page that records no version is not safe.
- **`where`.** Every key must hold; a key holds when the page's top-level frontmatter field equals one of its
  values or is a list holding one (`frontmatterWhereClauses`). The TypeScript member sends a string's numeric and
  boolean readings beside it (`search-filters.ts` `whereFields`), as the keyword members do. The filter applies per
  page before ranking, so a limit counts only kept pages. An absent or empty `where` keeps every page.
- **`afterDate` / `beforeDate`.** A page is dated by its `effective_date`, else its `updated_at` (a store page
  always has one, so the SQL's `created_at` arm never applies). A bound is strict unless its `*Inclusive` flag is
  set. The TypeScript member reads the bound as `$n::text::timestamptz` does under UTC (`search-filters.ts`
  `dateMicros`), for the ISO shapes; any other shape refuses with `engine_capability_missing`. The bounds apply per
  page before ranking, as the keyword members' do (`keyword::DateWindow`).
- **`minTrust`.** A page whose stamped trust tier ranks below the floor drops per page before ranking
  (`trustFloorSql`, the floor `buildVisibilityClause` adds), so a limit counts only kept pages. An unset or empty
  floor keeps every tier; a name that is no tier refuses with `invalid_argument` (`keyword::parse_trust_floor`).
- **`suppressFlagged`.** A page at or below `agent_written` with a `flag` receipt in an activation reason family
  drops per page before ranking (`activationSuppressedSql`, `trust::activation_suppressed`), so a limit counts only
  kept pages. A flag in another family, or on a page above `agent_written`, suppresses nothing.
- **Take options.** The store applies `exclude_private`, `min_trust` and `suppress_flagged` to
  `searchTakesVector`; the TypeScript member (`store-members/vectors.ts`) sends `excludePrivate`,
  `eligibility.floor` and `eligibility.suppressFlagged` as those three.
- **One vector column.** The store keeps only the text column `embedding`, as the embedding members do.
  An `embeddingColumn` that names another column (`embedding_image`, a registered column), and a brain
  whose config sets `search_embedding_column` or `embedding_columns`, refuse with
  `engine_capability_missing`. PGLite would read the other column.

## The index cache

`VectorIndex` holds one snapshot's decoded vectors and their squared norms. `VectorCache` keeps one index
per store, keyed by the vector generation (raised by every vector write), so a search after a write
rebuilds it, and an index built from an older snapshot never replaces a newer one. The `Store` holds
the cache (`Store::vectors`, made in `open_kv`), and both searches read it, so searches with no vector
write between them reuse one decoded index. The cache is fed only from committed snapshots, and on a
transaction's store only from the transaction's own state between statements. A transaction's store is one
handle that native callers can share across threads, and its reads see a running statement's writes, which a
failed statement takes back. So a vector search on it waits for a statement running on another thread to
end (`Store::statement_turn`, as statements on one Postgres connection run one at a time; test
`a_search_on_a_shared_transaction_waits_for_a_running_statement`). A search inside a statement, on that
statement's thread, builds an index for the call: the cache neither serves nor keeps one then, and an index
or chunk ids whose read overlapped a statement or a rollback are not kept (`CacheGuard`; test
`a_failed_statement_leaves_no_index_built_from_its_writes`).
The index also keeps each chunk vector's chunk id once a window walk read them (16 bytes per chunk vector);
a statement that changes the chunk id at a place that holds a vector raises the vector generation
([embeddings.md](embeddings.md)).

## Where the vectors come from

Chunk vectors are written by the chunk writes (`upsertChunks` / `sealChunks` with an `embedding`), take
vectors by `updateTakeEmbeddings`; both raise the vector generation. The parity test
(`test/vector-embedding-parity.test.ts`, Rust arm) seeds its fixture through those writes and runs every
`searchVector` case. Its `hybridSearch` cases rank the same on the Rust arm as on PGLite.

## `cosinesByChunkIds`

The hybrid pipeline rescores the vector arm's candidates with `cosinesByChunkIds(ids, column, query)`, which the
store serves as an exact cosine (`Store::cosines_by_chunk_ids`) over only the pages that hold those chunk ids, found by
key ([keyed-index.md](keyed-index.md)): one `{ id, cosine }` row per chunk that is
visible to `getEmbeddingsByChunkIds` and has a vector, and no row for an id that is missing, deleted or has no
vector. The score is the text-space cosine, and it is `0` when the stored vector has another dimension count
or either norm is zero. The TypeScript member returns a map of chunk id to cosine. A query pgvector cannot parse refuses `invalid_argument`. The TypeScript member refuses a
`column` other than `embedding` with `engine_capability_missing`, since the store keeps one vector column.
