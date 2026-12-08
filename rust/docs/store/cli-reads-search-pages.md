# The brain store: search-ranking page reads

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

These are three page reads that hybrid search runs in its ranking stage, and two twin reads that search collapse and an
unscoped `get_page` run on a slug held by more than one source. PGLite and Postgres run the SQL in
`src/core/engine-sql/search-reads.ts`. The store answers from its page records
(`crates/gbrain-store/src/cli_reads/search_reads_pages.rs`) and has no keys of its own.

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.slugsEndingIn(sourceId, word)` | up to two live slugs of `sourceId` that equal `word` or end in `/word`, oldest page first | `slugsEndingIn` |
| `brain.generatedPagesIn(ids)` | `{ id, frontmatter, compiled_truth }` for each page among `ids` whose frontmatter `dream_generated` is `true` or `"true"`, or whose type is `extract_receipt`; soft-deleted pages and pages of every source included; each page once, by id | `generatedPagesIn` |
| `brain.livePageIdsAt(refs)` | the id of each live page at a `{ slug, source_id }` ref, each page once however often its ref repeats, by id | `livePageIdsAt` |
| `brain.readPageTwinCandidates({ slug, source_ids, exclude_private })` | `{ id, source_id, updated_at, source_path, source_uri, local_path, last_sync_at, last_commit }` for the live page at `slug` in each live (existing, not archived) source, by source id; `source_ids` (null reads every source, an empty list none) narrows the sources and `exclude_private` the pages | `readPageTwinCandidates` |
| `brain.readPageTwinMeta(ids)` | the same row for each page among `ids`, soft-deleted pages and pages of every source included, each page once, by id | `readPageTwinMeta` |

## Rules the store keeps from the SQL

- **Privacy.** `slugsEndingIn`, `generatedPagesIn` and `livePageIdsAt` read no page visibility, so the store does not
  either. `readPageTwinCandidates` applies the page policy only when `exclude_private` is given: the pages
  `privatePagesFilterForCaller('p')` hides are left out, by the same owner-only rules every other private read of the
  store keeps (a caller whose policy is wider than the store's refuses before the call, in
  `store-members/private-provenance.ts`). `readPageTwinMeta` has no policy: it returns facts about page ids the caller
  already holds.
- **Soft delete.** `slugsEndingIn`, `livePageIdsAt` and `readPageTwinCandidates` read live pages only
  (`deleted_at IS NULL`). `generatedPagesIn` and `readPageTwinMeta` have no `deleted_at` condition, so they return a
  soft-deleted page too.
- **Source.** `slugsEndingIn` reads one source. `livePageIdsAt` matches the ref's source and slug together.
  `generatedPagesIn` has no source condition: page ids are unique across sources.
- **Sources of the twin reads.** `readPageTwinCandidates` joins `sources` and leaves out an archived source or a source
  with no record; `readPageTwinMeta` left-joins it, so a page whose source record is gone answers with `null` for
  `local_path`, `last_sync_at` and `last_commit`. A source counts as synced when `last_sync_at` or `last_commit` is set.
  `updated_at` and `last_sync_at` are ISO 8601 text (the SQL engines return `Date`); callers read both.
- **Suffix match.** The SQL escapes LIKE's `%`, `_` and `\` in `word`, so the match is a literal, case-sensitive
  suffix `/word` or the whole slug. The store compares the stored slug bytes the same way.
- **Generated flag.** Only the top-level `dream_generated` key counts, as `frontmatter->>'dream_generated' = 'true'`
  reads it: a JSON `true` or the text `"true"`. A nested key, `"TRUE"` or `1` does not.
- **Ids.** The SQL casts `ids` to `int[]`, so an id outside the int4 range is an error. The store refuses it with
  `invalid_argument`. A zero or negative id in range names no page. `readPageTwinMeta` casts its ids the same way, so
  the TypeScript member refuses (typed) an id that is not a 32-bit integer before the call.
- **Segmented pages.** `compiled_truth` is `null` for a segmented shell page, as the SQL column is.

## Order

`slugsEndingIn` has `LIMIT 2` and no `ORDER BY`, so PGLite returns the first two rows of its heap scan. The store
returns the two lowest page ids, which is the order the pages were created. When more than two slugs match, the
two slugs may differ from the two PGLite returns after updates move heap rows; the count is the same.
`generatedPagesIn` and `livePageIdsAt` also have no `ORDER BY`; the store returns them by id, and callers treat the
result as a set. The twin reads have none either: `readPageTwinCandidates` returns by source id and
`readPageTwinMeta` by page id, and both callers pick by timestamp, synced state and source id, never by row order.
