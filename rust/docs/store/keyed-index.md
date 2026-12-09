# The brain store: Keyed lookups

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

Store format 9 (12 for the `0x09` entry, 25 for `0x0A` and `0x0B`) keeps a few small indexes beside the records, so these members look their rows up by key instead of
reading every page, chunk, link, link transition, manifest row or recorded-text record (`crates/gbrain-store/src/keyed_index.rs`, two-byte tag `~k`). The answers do not
change: each member reads the records an index names and applies its own test to them, then sorts as before.

| Kind | Entry | Derived from | Read by |
|---|---|---|---|
| `0x01` | chunk id, page id, chunk index | each chunk record (`K page_id index`), by its `id` | `cosinesByChunkIds`, `getEmbeddingsByChunkIds` |
| `0x02` | lower-cased title, NUL, page id | each page record: `title.to_lowercase()` and `pg_lower(title)`, each when at most 512 bytes | `findPagesByTitles`, `listPagesTitledIn` |
| `0x03` | page id | each page record whose text projection is not served (`served` in `link_queries/retrieval_coverage.rs`) | `readProjectionReadiness` |
| `0x04` | from page id, link id | each link record (`L from link`) with `link_type = 'supersedes'` | `hasSupersedeEdges` |
| `0x05` | h(source, content hash), page id | each page record with a content hash | `findDuplicatePage`, `findDuplicatePages` |
| `0x06` | h(source, frontmatter `id`), page id | each page record whose frontmatter `id` is not null | `findDuplicatePage`, `findDuplicatePages` |
| `0x07` | h(lower-cased title), page id | the `0x02` titles longer than 512 bytes | `findPagesByTitles`, `listPagesTitledIn` |
| `0x09` | updated_at (sign bit flipped, big-endian), slug, NUL, source, NUL, page id | each page record (store format 12) | `listPages` sorted by `updated_at` (the default and `updated_asc`) with no type, tag or slug filter |
| `0x0A` | source, NUL, text sha256 (32 bytes), the manifest row's key after its two-byte tag | each segmented-body manifest row (`b 0x02 page occurrence gen_from staging`, store format 25) | the page purge's named-text check (`page_body/purge_sweep.rs` `TextRefs::named`): `sweepPageTextsForClaims`, `deletePageSegmentTexts`, the receipt's `page_segment_texts` and `segment_texts` probes, and the retention purge's text delete |
| `0x0B` | source, NUL, text sha256 (32 bytes), staging id | each text a body staging recorded (`b 0x07 staging sha`, its value the text's source; store format 25) | the same members' live-staging check (`TextRefs::recorded_by_live`) |
| `0x08` | origin page id, the transition's record key | each link transition record (`q source NUL T ...`, as `link_temporal.rs` `scan_tag` picks them) with an origin page | `applyLinkTemporalRows` (the page's own transitions it replaces), `linkRelationshipKeysForOrigin` |

`h` is the first 16 bytes of the SHA-256 of the parts joined by NUL. Every value is empty. Soft-deleted pages keep
their entries; the members filter them as before.

## How the entries stay right

- Every entry is a pure function of one record, and its key holds that record's identity (page id, chunk key, link
  key or transition key), so no two records derive the same entry.
- `KeyedWriter` wraps every `Store::write` handle (the write chain in `lib.rs`, inside the keyword and flagging
  writers). For each page, chunk, link, transition, manifest-row or recorded-text key a statement puts or deletes, it remembers the entries the record derived
  before the statement's first write of that key and the entries its last value derives. At the end of the statement
  it deletes and puts only the difference, in the same statement, so the entries commit or roll back with the records.
  A savepoint rollback drops both; an OCC rerun starts a fresh writer.
- The upgrade from format 8 or 9 (`upgrade_format`) drops every keyed entry and builds each one from the records in
  the upgrade's one write transaction, for a brain older than `keyed_index::REBUILT_AT_FORMAT` (12), so a later format's
  upgrade does not rebuild them again; a failed upgrade leaves the brain at its old format with no new entry. A build
  without the lookups refuses a format-9 brain, and a format-9 build refuses a format-12 brain, as their writes would
  leave the entries stale.
- An entry is only a candidate: `hasSupersedeEdges` reads the link record back, the page reads read the page record
  through its id, and each member applies its full test. A stale entry could add no row; a missing one would drop a
  row, which `keyed_index/tests.rs` guards against by checking the entries against what the records derive after every
  write of a random workload (and under concurrent writers and rollbacks).

## The segment-text lookups

A page purge tests segment texts one at a time: is the text named by a manifest row of any page, and did a live
staging record it (`stagingNeedsTextSql`). Before store format 25 each claim-sweep statement, each segment-text
delete, each receipt probe and the retention purge built a set of every manifest row and every live staging's
recorded texts of the store, so a purge over a large segmented source read and held all of them once per 4096-row
chunk. `TextRefs` (`page_body/purge_sweep.rs`) looks up only the `0x0A` and `0x0B` entries of the text it tests and
reads back each record they name: a manifest row deleted earlier in the same statement (its entry is still stored
until the statement ends) is read as gone. A staging that recorded the text is live when its state is `open`,
`sealed` or `prepared`; otherwise the request journal is read, once per statement and only then, for the stagings an
unfinished request holds. The retention purge uses the same check, so it keeps a text that a closed staging recorded
while an unfinished request names that staging (it used to count the staging's state alone and could delete it). Both
lookups walk their entries a page at a time and stop at the first row or live staging that answers, so a text many rows
or stagings name costs one page. The walks over a source's texts list keys a page at a time (`for_each_key_paged`),
so the lookups run between scans of the write transaction. A scan inside a transaction copies its entries in batches
of at most 256 entries or 4 MiB, so a walk over large texts holds a few MiB, not 256 texts.

The upgrade to format 25 builds only these two kinds (`keyed_index::build_segment_refs`) for a brain at 12 or later; an
older brain gets them from the full rebuild, which writes them the same way after the other entries. The upgrade reads
the manifest rows and recorded texts a page at a time (4,096 records or 8 MiB, whichever comes first) and writes that
page's entries before it reads the next.

Known whole-family scans that stay (not part of MF-2): the fact purge's segment-text scan
(`deleteUnreferencedPurgedTexts`), the segment sweep's `sweep_texts`, and `stagings_holding_claim` (the fact purge
plan) still read every manifest row or staging of the store.

## The updated-order walk

`listPages` sorted by `updated_at` orders by updated_at, slug, source, id (`cmp_updated` in `pages.rs`). The `0x09`
entry's bytes sort the same way. The time is a sign-flipped big-endian integer, and a slug or source never holds NUL,
so the NUL after each one sorts below any byte it could hold. The member walks the entries newest first (or oldest
first, starting at `updated_after` when one is set), reads each page by id in batches, applies the same filters and
privacy test as before, and stops once it holds offset + limit rows. With a type, tag or slug filter, or another
sort, it reads every page as before.

## The substring read

`listPagesTitledIn` keeps pages whose `pg_lower(title)` (three characters or more) is a substring of the query. For
each character position of the query, the titles that are prefixes of the rest of the query sort between the raw
entry of its first three characters and the end of the entries that start with the whole rest. Ranges that overlap,
as they do when the query repeats one character, are merged, so the read walks each key once. Each merged range keeps
its character positions sorted by the rest of the query; an entry matches when one binary search finds a rest that
starts with its title bytes, and the read then reads that page. A query that holds a NUL or is longer than 512 bytes
reads every page, as before.

## Tests

`keyed_index/tests.rs` runs a seeded workload of page puts, chunk writes, links, soft and hard deletes, restores and
renames. After every write the stored entries equal the entries the records derive, and every 25 writes each member
above answers exactly as the whole-store scan it replaced (a test switch, `FULL_SCAN`, turns the lookups off for the
comparison). It also covers savepoint and transaction rollback, four concurrent writers, the rebuild, and a format-8
brain that opens and gets its entries.
