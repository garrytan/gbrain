# The brain store: Shadow seed

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

The shadow seed copies a primary brain (PGLite or Postgres) into a fresh Rust store, so a shadow run starts from the
same data. `gbrain engine shadow seed` reads the primary in one read-only snapshot and sends each relation, in batches,
to `importRelation`. The method is a handle method (`RustStore.importRelation` in `src/core/rust-engine/store.ts`),
not a `BrainEngine` member, and no capability table lists it.

Rows keep what the primary gave them: ids, timestamps, revisions, incarnations, trust tiers and source ids. Each call
is one write transaction that goes through the family writers, so every index key a family keeps (slug index, link
index keys, timeline dedup key, take row key, chunk postings, vectors) is written the way that family's own writes
write it. Every id counter and sequence is raised past the highest id copied, so a later write never reuses a
copied id. A write stamps the seed trust: a backfill at `user_confirmed`.

Keys (tag `M`):

- `M shadow_seed` holds `{ seed_id, fingerprint_context, started_at_us, relations: { <relation>: { imported, skipped, dropped } } }`, the
  seed that owns the store and the running totals of each relation.

## Claiming the store

The configuration call of a seed writes the manifest. It is refused (`invalid_state`) unless the store is fresh: only the
records a new store holds (`Mformat`, `Cversion`, `Sdefault`). A later call is refused (`invalid_state`) unless it
carries the same seed id. So a second seed never lands on top of a first, and a retried batch of the same seed skips
the rows it already stored. A refused batch stores nothing, the manifest included. To seed again, the caller opens a
new store directory: `gbrain engine shadow reseed --plan`, then the `--yes --expect <plan_hash>` step it prints (the old store
moves aside under `retired/` and nothing is deleted), or `gbrain engine shadow stop --delete`, then `gbrain engine shadow seed`
(the command refuses `--reseed` and a second seed with that step). A seed that stopped before `seed.json` was written is cleared by
`gbrain engine shadow seed --restart`, which deletes the partial store and seeds again from the start.

### The store format a seed writes

A new seed uses store format 28 (`SEEDED_FORMAT_VERSION`), not native format 25 (`FORMAT_VERSION`).
Before importing rows or setting an owner-only hold, validate the primary's locale name, fingerprint probes and full
lowercase/whitespace table. Then call `configureSeedFingerprintContext(seedId, context)` with `native-v1` or
`en-us-v1`. Do not infer the context from the locale name alone. Configuration claims the fresh store and records
the context and seeded format in one transaction. Only then call `holdOwnerOnly(seedId)` when needed and
`importRelation` for each batch.

The write publishes and durably syncs the format-28 `FORMAT` barrier before committing seeded records. If publication
fails, the records do not commit. If the records commit fails after publication, the sidecar can remain conservatively
ahead; the next new writable open repairs it from committed state. An older build whose allowlist excludes 28 refuses
before writable record-file open. A reseed also writes 28.

A known-context store at an older seeded number moves to 28 on writable open. This does not re-derive old purge
hashes. Missing or unknown fingerprint context refuses every normal open with `shadow_reseed_required`, including
owner and read-only opens; no locale guess repairs it. A known-context read-only open keeps its format number.
Native stores without a seed manifest stay on the native line. The exception is the open the
seed makes to resume a partial store (`OpenOptions::keep_seed_format`, `keepSeedFormat` in the addon): that open
leaves the number, the seed checks that the build and schema match the ones that started it, and its first write
moves the store. A refused resume therefore leaves a partial store the original build still opens. That open never
upgrades a store: one this build would upgrade (an older build wrote it, with or without a seed record) is refused with
`format_upgrade_refused` and no record is written, and the seed reports it as `incompatible_build` with both format
numbers. That includes an empty store an older build created before it wrote any seed progress;
`gbrain engine shadow seed --restart` clears it. A store that holds a seed record but no format record is damaged and is
refused with `store_corrupt`, by the admission's seed check (`storedSeedIdAt`) and by the open that keeps the
format number, before it would be set up as a new brain. Before it creates or changes logical records, that open classes the
store from `FORMAT` and one read-only read of the record file (its presence, its tables, the commit sequence and every
record the open reads before it writes, `config` `version` included). It sets up only an empty store (no `FORMAT` file,
and a record file that is missing, has no byte or no table, or holds nothing but a commit sequence of 0) and opens only
a healthy store at this build's format (a commit, and records that read). Every other store is refused with
`store_corrupt`: one without a format record that holds a `FORMAT` file, any entry or a commit, a `FORMAT` that does not
parse or names another brain, a record file redb does not read or with other tables, a format record with no commit, or
a record the open-time steps cannot read. Each refusal comes before logical records change, and the write that sets
up a new brain reads the commit sequence again inside itself. The open judges the format the records are at, never `FORMAT` alone, which can lag them: a record file another
handle holds is `store_locked`, and one a crash left open gets redb's own recovery first (it rewrites pages, no record).
A number of another line is `format_unknown`. The shadow child's
admission asks which seed the store holds through a read-only open (`storedSeedIdAt` in the addon), and only a store of the
right seed is then opened writable and moved to the seeded number, so a misplaced store of another seed stays as it was. A record file a crash left
open is first repaired by redb's own recovery (no record and no format number changes) and then read. When the read-only
open still cannot run (another handle has the store), it asks through the open that keeps the number instead: that open is
then `store_locked` too, and the child asks again later. A `format_upgrade_refused` there refuses the store for the
child, which names no evidence epoch, as for a store of another seed; but when the read-only open found the store held,
that refusal stays `rust_store_locked` (the holder let go in between), and the next ask reads the seed read-only. A read-only open
leaves its number as it is. A native brain, with no manifest, stays on the native line (`FORMAT_VERSION`). A seed first probes the primary's actual fingerprint functions and records either `native-v1` or `en-us-v1` atomically with its ownership claim and seeded format transition. A conflicting context, another seed id, or an old missing/unknown context is refused without importing rows. See `docs/store/format.md`.

### The owner-only held flag and a store seeded by older code

SQL's held flag is a catalog comment on `owner_only_marks`, set by a trigger when a source gains an owner-only config or
a mark is written, and never cleared. A mark or owner-only source that set it can be gone with no row to show it, so
the store takes its held state from the comment alone. Before it copies any row, the seed reads the comment
(`OWNER_ONLY_HELD`) and, after configuring the validated fingerprint context, calls `holdOwnerOnly(seedId)` when it is set (napi `seedOwnerOnlyHeld`), which claims the
store like an import (another seed's store is refused `invalid_state`) and writes the held record. An addon without
`seedOwnerOnlyHeld` refuses here and on every `importRelation`, so it seeds no store, held or not. A login whose reads of
`owner_only_marks` row-level security limits (`gbrain_owner_only_marks_denied('r')`) refuses the seed with
`owner_only_marks_unreadable`, before the first row and again after the last. The seed, and every reconcile read, locks
`owner_only_marks` `ACCESS SHARE` before its snapshot (the lock takes none; the first query after it does), so a policy change
cannot commit between the check and the read of the marks: row-level security is planned from the current catalog,
while the check reads the policy in the snapshot. A reconcile pass that cannot read the marks also leaves the follow
coverage watermark invalid (`owner_only_marks_unreadable`) until a pass, or the resumed pass, reads them in full. A follow batch that
invalidates the whole marks table (a page, fact, take or timeline delete or a source update: the trigger marks rows the
arguments do not name), or, from a login whose reads of the marks are limited, names marks by a selector that is not a whole mark, closes the table while the primary's guard
is on (its held flag, or an owner-only source the follower login reads; the flag and the marks table are read from the
catalog first, and a login that cannot read the sources counts as guarded): the follower stores one closure mark, the global
mark `* shadow_closure` the primary never writes, carrying the primary's held flag. While it is stored the guard is on and a
non-owner read in the function form shows no page, fact, take or timeline entry, including one stored after the closure; a
delete writes no permanent mark for it. The closure adds no lag sample and is not counted as a repaired row. The table
stays closed until a walk of the marks that started after the closure was stored reads every interval: each interval
rewrites the closure with its rows, and only the end of that walk removes it, at the generation it was last kept at, so a
closure stored again during the walk (a newer whole-table batch) stays. A walk that stops part way, or resumes another walk,
leaves it closed; a pass whose login reads only some marks deletes nothing and leaves it closed. A primary whose guard is off, or that has no marks table, protects nothing by marks, so nothing is closed
for it and the marks are not read. The rows the seed imports do not hold the store: a batch
that finds the store not held removes the held record its rows wrote, so a restored owner-only source, or a mark, that
the primary never flagged does not hold the store. A source row holds nothing in the store, because the row does not say
whether the primary's sources trigger ran (a write that leaves `config` alone, such as a sync timestamp, does not run
it). So a follow batch of `sources` or `owner_only_marks` reads the primary's flag in the same snapshot as its rows and,
when it is set, holds the store first (`seedOwnerOnlyHeld`). A copied mark never holds the store, in a seed batch, a follow batch or a reconcile interval alike: the held record comes only from the primary's flag, so following a mark from a primary that did not hold leaves the store open, and the mark hides nothing until the flag is copied.
The store's own writers (`upsert_source` when it creates the source or sets a config, `update_source_config`, `replace_source_config`,
`archive_source`, `restore_archived_source`, `advance_sync_checkpoint` and `attach_source_path`, whose SQL names
`config` in its SET list) hold when they change a source row and its new config is owner-only, `insert_source` holds
when it inserts an owner-only source (the trigger also runs `BEFORE INSERT`), an attach that takes another source's name
refuses before it holds (the unique name index rolls the SQL UPDATE and its hold back), and deleting an owner-only source holds even when the source has no page, as
the source-delete trigger does. The released builds before these writers held stored owner-only sources without the
record, so a store counts as theirs when its native-store marker `M owner_only_native` is absent or `1`; this build writes
`2` when it makes a store and on the open that checks an older one (`owner_only_marks::mark_native_at_open`).
v0.60.789.0 wrote `1` on every store it opened, even one whose owner-only source was already open, so `1` is not trusted: it
runs the same check as no marker, once, and the open then rewrites it as `2`. Every native store that build opened and that
holds a page or a fact is therefore held after the upgrade (the accepted cost of not trusting a marker that proves nothing).
That open holds the store when any source is owner-only, or when no seed made it and it already holds a page or a fact (an
older build kept pages and facts with no record of whether an owner-only source once held them), in the transaction that
writes the marker, so a source an older build made owner-only keeps the brain held after this build turns it open. It fails
closed: a store an older build seeded from a primary that never held for its owner-only source, or an older native store
that never held owner-only data at all, is held too, which hides more and shows nothing. It cannot see an older
build's owner-only write to a store that already has marker `2`. A read-only open writes nothing, so it cannot record the
hold: that handle reads the store as held for as long as it is open (an in-memory assumption, like the member-access flag
a scan could not store), and the next writable open records it. A reconcile interval rewrite copies a snapshot, not a
primary write, so like a seed batch it removes a held record its own rows wrote when the store was not held. A relation
digest does not cover the comment, so every reconcile pass over `owner_only_marks` or `sources` reads it again and, when the primary holds and the store does not
(the follower missed a source that was owner-only for a moment), holds the store and counts one repaired row of
`owner_only_marks`. The replay copy runs `gbrain_owner_only_hold()` on each SQL copy. `seed.json` gains no field.

A new seed writes the record `M owner_only_mirror` = `2`, which says the store keeps global marks, the held record and the marks of
facts, takes and timeline entries. A seeded store without it, or with the first version of it (`1`: global marks and the held
record, but not the row marks), was seeded by code that dropped them, so `owner_only_mark_state` reports `closed` and `held` as true for
it, and the read guard treats it as held and closed (every concept and question counts as owner-only lineage, as
under a global mark): reseed it. A function-form read of it (a non-owner read that judges a page, fact, take or timeline entry) is refused, see
[Refusals](#shadow_reseed_required). With verified fingerprint context, the owner's reads and the closed form are not refused by this row-mark guard. Missing or unknown fingerprint context refuses the open first. A store that no seed made has
no manifest and no record rule.

A rollback to v0.60.789.0 or older keeps the `2`: those builds trust any marker and never rewrite it, but their follow drops
each new mark of a fact, take or timeline entry (it stores the row's digest entry, not the mark, so no later pass repairs it).
Every open of this build checks a seeded store whose marker reads `2` for that trace, a digest entry of such a mark of a page,
fact, take or timeline entry with no mark (`owner_only_marks::check_mirror_at_open`, one scan of the marks' entries per
open), and writes the marker
`2-dropped-by-older-build` when it finds one, so the store refuses as an older seed's does until a reseed. A read-only open
writes nothing and reads the marker as that value for as long as the handle is open. It cannot see an older follow that
only failed to remove a mark: the store then hides a row the primary shows, never the reverse. The page scan covers one more loss: a follower older than this build read a page mark's id as a number, so
removing the mark spelled `'007'` cleared the mark of page 7 while the entry of `'7'` stayed, and a digest pass saw nothing to
repair. While the older build runs, its own
reads of the store ignore the marks of facts, takes and timeline entries, since it checks only that the marker exists; a
shadow store serves no user reads, and that build counts its comparisons under its own adapter version, so they are never
mixed with this build's.

## The command and `seed.json`

`gbrain engine shadow seed [--json] [--budget-minutes <n|none>] [--batch-rows <n>] [--restart]`
(`src/commands/engine-shadow.ts`, reads in `src/shadow/seed.ts`) refuses while
shadow mode is on or the store is locked (the shadow child holds it): stop shadow mode first. It opens the primary
without the shadow wrapper and reads every relation of `seedPlan()` in key order, in batches of 500 rows (`--batch-rows`), inside one
read-only transaction (`REPEATABLE READ` on Postgres), so a write during the seed is neither copied nor counted. The
`pages` read joins each page's `page_projection_jobs` row (on the source incarnation and slug) as the
`projection_job_*` columns; generated and `tsvector` columns are not read (the store derives its own). The seed stops
with a refusal after 30 minutes by default (`SeedBudgetError`; `--budget-minutes` or
`GBRAIN_SHADOW_SEED_BUDGET_MINUTES` sets the limit, `0` or `none` removes it); the store it began is then cleared by
`seed --restart`, never resumed, because every row must come from one snapshot.

After the copy, in the same snapshot, it counts the unseeded gap rows (`countSeedGaps`, below), the rows of each
`not_copied` table, the unfinished `minion_jobs` (status other than `completed`, `failed`, `dead`, `cancelled`) and
the segmented pages, and writes `<shadow dir>/seed.json` (0600): `seed_id`, `started_at`, `finished_at`,
`primary_engine`, per relation `{ rows_read, imported, skipped, dropped, unmapped_columns }`, `losses { values,
not_copied, gaps }`, `unseeded_gap_rows` and its total, `non_terminal_jobs`, `segmented_pages`, `storage { managed, checked_at, reason? }` (whether the brain used managed storage
when the seed read it, right before the snapshot; a seed written before the field existed has none) and `digests: true` (the store holds a digest entry for every row it copied; a
`seed.json` without it was written before follow existed, is not followed and makes `reconcile` refuse it). `status --json`
shows `seed { seed_id, finished_at, unseeded_gap_rows_total, storage }` (nulls before a seed, and a null `storage` for a seed
written before the field; otherwise `storage` is `{ managed, checked_at, note, reason? }`), and the provisional report names
the seed, its age, the segmented pages and each gap that holds rows. `seedSwapCheck` refuses a swap with no seed
(`not_seeded`) or while any gap holds a row (`unseeded_gaps`).

### What the seed writes

The seed reads the primary in one read-only snapshot and writes nothing to it: no table row, source file, managed-root
ownership marker or registry entry. A PGLite open takes the datastore lock, and PGLite rewrites its own control and WAL files
until the seed closes the brain; that is the one change to the primary's files, and it is PGLite's own. A brain with an
open repair episode is not opened (`repair_episode_open`), because a healthy open would close the episode and prune its
backups, and a PGLite brain another process holds is not opened either (`pglite_busy`): the seed exits 1 with
`could not open the brain (<code>)` before it creates anything. What the seed does write is under the shadow directory:
the Rust store and `seed.json`.

## Refusals

The seed refuses, and says why, before it can leave a seed that shows less than the primary holds.

### `seed_reads_limited`

The seed copies and counts what its login can read. A table whose reads row-level security limits, or that the login cannot
`SELECT`, shows the seed fewer rows than the primary holds: a hidden `derivation_inputs` row counts as a gap of zero, and
the store then serves pages derived from rows the primary hides. So the seed asks the migration v328 reads-complete test of
every base table of the current schema, and refuses with `seed_reads_limited` when any answers no. `owner_only_marks` keeps
its own refusal, `owner_only_marks_unreadable`. That refusal never depends on the primary's `gbrain_owner_only_marks_denied`
function: when the marks table exists, the check is that function (if installed) or the v328 test, so a primary without the
function still refuses a login that reads only some of the marks. Only a primary with no marks table passes it.

The check runs before the first row and again after the last. Every table the login can select is locked `ACCESS SHARE` (in
sorted order, with a bounded `lock_timeout`) before the snapshot, so a policy change on it waits for the seed instead of landing
between the check and the reads; a table without `SELECT` is refused without a lock attempt. The seed copies in short pieces, each its own read-only
transaction, and every piece does the same: it finds the tables outside the transaction, locks them first, finds them again in
its snapshot, and refuses before it reads. Each read and each count of a piece also carries the reads-complete test in its own
statement (role membership is checked against the live catalog, so a membership revoked after a check in a statement of its own
would hide rows from the read beside it). A refusal after earlier pieces copied rows has `outcome` `partial`; the progress file
is kept, and once the login reads every row the same command resumes. The refusal carries:

| Field | Value |
| --- | --- |
| `code` | `seed_reads_limited` |
| `tables` | the schema-qualified names, sorted |
| `role`, `schema` | the login's current role and schema (no credentials, no URL) |
| `requirement` | the seed login must `SELECT` every row of each listed table |
| `outcome` | `none`: refused before any row reached the Rust store. `partial`: rows had reached it, so `gbrain engine shadow seed --restart` replaces it |
| `doc` | this section |

`gbrain engine shadow seed --json` prints these fields to stdout and the message to stderr; the last line of the message is the
way out: ask the primary database operator for an authorized complete-read login for the listed tables, then retry once. The
refusal never suggests a role attribute, a grant or a weaker policy, and the seed never modifies the primary.

A reconcile pass gives every relation it repairs the same protection (`reads_limited` for a relation other than the marks,
`owner_only_marks_unreadable` for the marks). Before a relation's intervals the pass asks the same reads-complete test of the
tables the relation's read touches; when the login's reads are not complete the relation is not replaced, the pass is not
verified, and the follow child is told the relation is dirty, so the coverage watermark stays invalid until a pass reads it in
full. Each interval then reads its rows in the same statement as that test, so a role membership revoked between the check
and the read leaves the relation unreadable instead of reading the rows it hides as deleted. Every table an interval reads
(for `pages`, also `page_projection_jobs` and `sources`) is locked ACCESS SHARE before the interval's snapshot, so a policy
change on it waits for the read instead of landing after the snapshot. A login whose SELECT on the table was withdrawn after
the check is refused by Postgres (`42501`); the pass handles that refusal as the same limited read. A row the login cannot see
is never removed from the store.

A positive owner-only hold is copied on every pass over the marks or the sources, whether or not the login reads their rows (the
hold is a catalog comment, and it only makes the copy stricter); only clearing a hold needs a complete read. A full pass that
skipped a relation that keeps an id counter sends no `allocatorCheck`: the store reads a missing maximum as an empty table, so
the result an earlier pass left (a failure, or none) stands until a pass reads every maximum.

## Rows

A row is `{ <column>: <text> | null }`: each column is the Postgres text of its value (`::text`, with the session
time zone at UTC). The decoders read `t`/`f` booleans, `YYYY-MM-DD HH:MM:SS[.f]+HH[:MM]` and ISO timestamps,
`YYYY-MM-DD` dates, JSON, `[a,b]` vectors and `{a,"b c"}` text arrays. A missing column reads as null. A value that
does not decode is `invalid_argument` with `seed <relation>.<column>`; every row error names the row
(`<relation> row <n>: ...`) and fails the whole batch.

A JSON column keeps the number text Postgres stored, not the nearest double: `1.50` stays `1.50`, a 20-digit integer
keeps every digit, and `1e2` reads `100`, as `column::text` prints them. This holds for `sources.config`, the
`frontmatter` of pages and page versions, `files.metadata`, `raw_data.data`, `edge_metadata`, `evidence`,
`before_state`, `after_state`, the generation item `preimage`, token `permissions` and `domain_scorecards`
(`jsonb_exact.rs`, `Exact<T>`). The store keeps the text beside the value only when the value would print other digits,
so a column without such a number is stored as before. Reads that print the column's text (purge needle scans, generation
scrubs, export byte counts, rename identity reads, the reconcile audit size, trust stamps and the private-origin checks)
see Postgres's digits. Two such values are equal as jsonb `=` has it: scale does not count (`1.00` and `1`), every kept
digit does. A number that passes through JavaScript (the addon boundary, TypeScript callers) still rounds to a double.
A new page version holds the page's frontmatter as the plain value, as TypeScript's `createPageVersion` sends it
(`JSON.stringify`): `1.50` reads `1.5`, and a fraction or an integer past 64 bits is a double. An integer that fits 64
bits keeps all its digits in the Rust snapshot, where TypeScript rounds it past 2^53.

The caller imports the relations in the order `seedPlan()` gives (`seed::plan`), because a row names rows of
earlier relations. `seedPlan()` also gives each relation's primary key columns, so the caller reads each table in
keyset batches in key order. The relations come in groups, each in its own file under `seed/`:

| Relation | Kept | Notes |
| --- | --- | --- |
| `sources` | the source record, including `last_commit` (the commit the source's last git sync reached; null stays null) | a row equal to the stored record is skipped; a different one replaces it (the fresh store holds `default`) |
| `config` | the key and value | a row equal to the stored value is skipped. `version` is never copied: a different value is dropped (`config_version_differs`), so the store keeps its own schema version |
| `pages` | the page record, its body state, salience, contextual-retrieval state, page signature, extraction record and projection job | an id already held is skipped; a slug held by another id is `constraint_violation`. The row also carries the page's `page_projection_jobs` row as `projection_job_revision`, `projection_job_reason` and `projection_job_updated_at` (a left join on the page's source incarnation and slug, null when the primary queued no job). A job row is stored with the primary's revision, reason and time |
| `tags` | the tag and its `tag_source` | the page's `updated_at` and revisions do not move |
| `content_chunks` | the chunk, its search meta, its vector and embedding state | a retired chunk (`retired_chunk`) and a body-segment chunk (`segment_chunk`) are dropped. An `embedding_text_hash` equal to the md5 of the chunk text becomes the store's own hash, so the chunk does not read as drifted; another hash is kept as it is |
| `links` | the link and its three index keys | both pages, and the origin page when set, must exist |
| `timeline_entries` | the entry, its dedup key, its tier and origin and its write receipt | the page and the event page must exist |
| `slug_aliases`, `page_aliases` | the alias; a derived page alias (`declared`, `subject`) keeps `case_sensitive` and `alias_text` | a held alias is skipped |
| `facts` | the fact, its tier, its write receipt and its embedding | an id already held is skipped |
| `takes` | the take, its tier and origin, its write receipt and its row key | `claim_rev` starts at 0. The vector is kept only when it is current (hash equals the md5 of the claim, model and `embedded_at` set) |
| `owner_only_marks` | the mark of a page, the mark of a fact, a take or a timeline entry (`M owner_only_mark/<table>/<id>`, table `facts`, `takes` or `timeline_entries`), and every `('*', name)` mark as a global mark (`M owner_only_mark/global/<name>`) | a mark on any other table is dropped (`owner_only_mark_not_a_page`). A page or row mark whose `row_id` is no database id (text that is not a number, `0`, a negative number, or a number above 9223372036854775807, the largest bigint) is dropped (`owner_only_mark_not_a_row_id`): the primary keeps `row_id` as text and matches it against `id::text`, so such a mark protects no row there, and the import goes on without moving any counter. The follow drops a new mark of that kind the same way, and its removal changes nothing. A copied mark never holds the brain: the primary's flag decides. A row mark hides its row from a non-owner read in the function form (`fn`, the form of `gbrain_owner_only_lineage`) while the guard is on: `listFactsByEntity` and the other fact reads, `listTakes`, `searchTakes`, the take vector search, the resolved-take count, the take stats and calibration reads, `getTimeline`, the dated timeline reads (`getTimelineForDate`, `getSince`, `getOnThisDay`, `getLastSeen`), and the take and timeline row attribution. A row mark alone never turns the guard on (SQL's guard reads an owner-only source and the held flag, and the seed copies the primary's flag), and neither does a global mark: only the held record, an owner-only source or a page mark does. The follow removes a row mark when the primary drops it. A mark whose `row_id` is a number spelled other than its plain decimal (`'007'`, `'+7'`) names no row on the primary, which matches a mark against `id::text`, but the store keeps it as the mark of the row it spells: a lone such mark hides that row from a non-owner read in the function form where the primary shows it. This is a known over-hide, never a leak, and a reseed keeps it; the shadow comparison counts a read it changes as an unexplained `diff`. The follow dropping such a mark removes nothing, so the mark the plain spelling (`'7'`) left stays. The row need not exist, and its id counter is raised past the marked id. `owner_only_mark_state` reads `rowSecurity` from the `row_security` global mark and `closed` from any other global mark (`unguarded`, or a name this build does not know, as SQL's read mode closes lineage reads on any `'*'` mark). A sticky `M owner_only_mark/held` record (nothing removes it) keeps `held` true as SQL's flag does: the seed and the follow write it from the primary's catalog flag only (see "The owner-only held flag" above); the follow removes a global mark when the primary drops it. A source the follow turns open keeps the brain held. A reconcile whose login cannot read every mark (`gbrain_owner_only_marks_denied('r')` is true on the primary) leaves `owner_only_marks` unrepaired and the pass unverified (`owner_only_marks_unreadable`): a mark row-level security hides from it is not a delete. The marks are not counted done, so a resumed pass reads them again. Each interval of the marks checks again in its own read, before its rows, so a policy that takes effect after the pass began replaces nothing, and a login whose `SELECT` was revoked mid-pass leaves the marks unrepaired and the watermark invalid (`owner_only_marks_unreadable`) instead of failing the read with a bare 42501. The page need not exist (a hard delete leaves the mark), and the page id counter is raised past the marked id so no new page takes it |
| `slug_rename_history` | the old-to-new pair | alias rows are not touched |
| `fact_withdrawals` | the withdrawal, with the primary's `fact_hash` and `withdrawn_at` | the hash is not computed again |
| `page_purges` | the purge tombstone (slug, request id, time) | |
| `oauth_clients` | the spend columns: client id, name, scope, bound tools, daily budget, `deleted_at`; and the member binding `member_id`, which `whoami`'s `shared` and `listUnboundClientIds` read | every other column is reported as unmapped (the store keeps no credentials yet). A store seeded before the binding was kept holds its clients unbound; seed it again to carry the bindings. A seeded store that finds no other holder answers `hasNonOwnerAccessHolder` with `invalid_state` (whoami's `shared` reads null); a holder it finds answers true: the seed copies no `access_members`, so it cannot tell |
| `guest_sources` | source id, writers (in the primary's order) and trust ceiling; imported after the pages, so the trust stamp's guest-source rules never refuse the seed's own page rows | `created_at` is reported as unmapped |
| `page_versions` | the snapshot, its tier and origin, change reason and body reference | the version id and `snapshot_at` are kept |
| `files` | the file, its page index entry | a path held by another id is `constraint_violation` |
| `raw_data` | the raw data of a page and source | the serial `id` is not kept; `fetched_at` is kept |
| `code_edges_chunk`, `code_edges_symbol` | the edge, its unique key and every index key | both chunks must exist (checked against the chunk id counter) |
| `open_loops` | the loop with its status, times and dedup key | a dedup key held by another id is `constraint_violation` |
| `synthesis_evidence` | the citation and its reverse index | the take must be stored |
| `trust_proposals` | the proposal with its status and decision, the pending unique key (pending rows) and the row index | the proposer's principal and `write_request_id` are not kept |
| `trust_allow_rules` | the owner's allow rule with its id, times and removed-rule receipt (`removed_at`, `removed_by`), and the active unique key (rules not removed) | nothing |
| `wanted_links` | the row with `checked_at` (`-infinity` is no time) and `first_seen_at` | |
| `page_facts_reconcile` | the watermark | |
| `fact_relink_attempts` | the attempt and its memo index | no foreign key: the fact need not exist |
| `derived_generations`, `derived_generation_items` | the generation, with its items inline | the ledger columns `listUnwithdrawnFacts` does not read are reported as unmapped; an item needs its generation |
| `mcp_spend_log` | the ledger row with its id and time, and its owner index entries | |
| `mcp_spend_reservations` | the hold with its status, times, actual and every index its status has | `job_id` is stored as null (`spend_hold_job_dropped`): jobs are not copied |
| `decide_state`, `decide_spend`, `decide_calibrations`, `decision_receipts` | the row with its id and time, and its time index | |
| `decide_proposals`, `decide_sweep_deferred`, `decide_review_proposals`, `decide_review_queue` | the row with its id, state and times, and its unique keys (sweep slot, claim pair, review key) | a unique key held by another row is `constraint_violation` |
| `calibration_profiles` | the profile with its id and time | the source must exist; `cost_usd` and `judge_model_agreement` are reported as unmapped when set |
| `dream_synthesis_completions` | the completion and its time | |
| `wake_crons`, `wake_cron_runs`, `wake_forgets`, `wake_terms_acceptances` | the row with its id and time, and the pending forget index | a second pending forget of one user is `constraint_violation` |
| `mcp_request_log_rollup` | the lifetime tally per token | a null token name is the key `''`, as the family keys it |
| `chronicle_page_state` | the ledger row with every column and its original `decided_at` and `updated_at` (`chronicle_ledger/seeded.rs`), not run through `upsertChronicleRow`'s decision rewrite | the source, then the page, must be seeded, as `upsertChronicleRow` checks them: else `source_not_found` or `page_not_found`, and nothing is written. An array column with a NULL element (`cost_attempts` `{1,NULL}`, `event_slugs`, `event_hashes`) is refused (`invalid_argument`, `seed refused: NULL element in array column: chronicle_page_state.<column> of source_id "<id>", page_id <n>, content_hash "<hash>", extractor_version <v>`, the row's whole primary key) and nothing is written: no gbrain writer puts one there, and dropping the element would let a spend update pass where Postgres's NULL comparison blocks it. The seed stops with `seed_import_failed` reason `null_array_element`; fix that one revision on the brain database with `UPDATE chronicle_page_state SET <column> = array_remove(<column>, NULL) WHERE source_id = '<id>' AND page_id = <n> AND content_hash = '<hash>' AND extractor_version = <v>`, then run `gbrain engine shadow seed` again (it resumes). A multidimensional (`{{1,NULL},{2,3}}`) or explicitly bounded (`[0:1]={1,NULL}`) array is refused the same way, with ` (a multidimensional or explicitly bounded array: edit the row by hand)` appended: `array_remove` cannot fix it, so the seed's fix asks for a hand edit of that row (the column must become a flat array, one dimension with no `[lo:hi]=` bounds, with no NULL element) and gives no SQL. A row whose `content_hash` the seed does not quote (a quote, backslash or apostrophe, or over 256 characters) keeps the same stop and reason, names source_id, page_id and extractor_version, and also gets the hand edit with no SQL. A text element is a NULL element only when Postgres prints it as the exact unquoted word `NULL`; deleting a page removes its rows and their digest entries |
| `entity_identities` | the membership of a page in an entity group: group, source, confidence, author, time and the canonical flag | the store keys a membership by its page, so the serial `id` is not kept (named unmapped). The page must exist. A page that already holds the same source's membership is skipped (a retried batch); one that holds a membership of another source stops the import (`invalid_argument`): the store keeps one membership per page, and a loss would not stop a swap |
| `link_relationships` | the derived state of a relationship (`from`, `to`, `link_type`, `scope`): ranges, status, dates, counts, evidence hash, `recorded_at`, `retired_at` and `refreshed_at` | both pages must exist. The row is stored under the source of its from page, as the family keys it. `refreshed_at` is the primary's, not the seed's clock. A range bound may be the explicit `-infinity` (lower) or `infinity` (upper), kept apart from an omitted bound as Postgres prints it; an exclusive `(-infinity` or inclusive `infinity]` bound is refused |
| `link_transitions` | the dated start or end of a relationship, with its id, producer, origin page, `line_hash`, `link_source` and `created_at` | both pages, and the origin page when set, must exist. The row is stored under the source of its from page, where the evidence reads look, and keeps its own source id in the record. Another id with the identity of a held row (`origin, from, to, link_type, link_source, kind, occurred_on, producer`) is skipped. The transition id counter is raised past the highest id copied |
| `fact_purges` | the purge tombstone (source, visibility, subject, claim hash) with its request id, actor, reason and time | the source must exist; a held key is skipped. The guard reads it for every claim saved or updated, so a purged claim stays refused. The relation is listed before `facts`, so a reconcile removes a tombstone the primary cleared before it imports the claim it guarded. The tombstone keeps only the primary's claim hash. The probe compares the primary with the validated seed fold, not always PGLite. A tombstone blocks readiness (`fact_purges_unverifiable`) only when code points differ from that fold; a validated en-US seed with matching SQL/store hashes does not fail merely because a tombstone exists |
| `access_tokens` | the bearer token with every column the credential family keeps: hash, name, scopes, grants, grant revision, floor, member binding, attest columns and times | the table's `CHECK` lists and the unique `token_hash` apply (`constraint_violation`, never naming a value). A token with no `created_at` is stored at time 0 (`token_without_created_at`). A `text[]` column with a NULL element (`{read,NULL}`) is refused (`invalid_argument`): the primary reads some grant arrays as a whole, so dropping the element could widen a grant. A NULL column stays NULL and an empty array stays empty. The follow removes a stale token that holds the hash of a row it imports under another id, with its digest entry, unless the store holds a newer generation of it. The hash is stored once, in the token record: the digest entry of a token holds its id only, and no loss, error or `seed.json` field carries a hash |

Every id counter and sequence of these families is raised past the highest id copied. A row whose source or page is
missing is `source_not_found` or `page_not_found`.

## Every other primary table

`seedPlan()` names every primary table the seed leaves behind on purpose (`seed::NOT_COPIED`, pinned by a test).
Any primary table that is neither copied, carried (`page_projection_jobs` rides in `pages`) nor on that list is a
gap: `gbrain engine shadow seed` counts its rows into `unseeded_gap_rows` in `seed.json`, and a swap to the seeded
store is refused while any gap count is above zero. A table a migration adds is a gap until the seed copies it or the
list names it. A listed table can still hold rows that are brain state (`gap_rows`): those rows are a gap of their
own. `op_checkpoints` rows of op `sync-identity-downgrade` are pending rename repairs (the purge of deleted pages holds
the old page of such a record, and the rename repair reads it), so they count as the gap `sync_identity_downgrades`; checkpoints of
every other op are machine-local.

### Left behind on purpose (`seed::NOT_COPIED`)

| Tables | What reads differently on the seeded store |
| --- | --- |
| `minion_jobs` | `gbrain jobs list` is empty. The seed counts the jobs that are not finished, so swap on a drained queue. A Postgres brain of an older release can hold budget-owner rows here; none carry |
| `minion_inbox`, `minion_attachments`, `minion_budget_log`, `minion_lease_pressure_log`, `minion_self_fix_log`, `subagent_messages`, `subagent_tool_executions`, `subagent_rate_leases` | job runtime goes with the jobs: `gbrain agent logs`, `gbrain jobs stats` and `gbrain jobs watch` show no earlier runs |
| `wake_subscriptions` | open watches are not carried and never wake. A watch copied without its job or write request would wake on the first tick, so none is copied. (`wake_crons` is copied: a lost cron would make every `watch_cron` read `not_found`) |
| `search_telemetry`, `mcp_request_log`, `chat_usage_log`, `access_read_log`, `ingest_log`, `page_retrievals`, `retrieval_events`, `retrieval_event_pages`, `retrieval_event_links`, `eval_*`, `migration_impact_log`, `think_ab_results`, `take_nudge_log` | logs and counters start at zero: `gbrain search stats`, per-client usage in `gbrain auth`, `get_usage`. Lifetime request totals carry in `mcp_request_log_rollup` |
| `query_cache`, `code_traversal_cache`, `conversation_parser_llm_cache`, `dream_verdicts`, `take_grade_cache`, `extract_rollup_7d`, `page_view_digests`, `mention_gazetteer_entries`, `page_generation_clock` | caches the next read or run rebuilds; `dream_verdicts` means each transcript is triaged again (a paid call); cached query results recompute (`page_generation_clock` is the query cache's clock, and no store read uses it) |
| `page_segment_texts`, `page_body_manifest`, `page_segment_derivations`, `page_segment_derivation_purges`, `page_segment_derivation_purge_pages`, `page_body_staging*` | a segmented page reads as its shell, without its text or its sealed keyword vector (`segmented_body`) |
| `page_write_guards` | a lock anchor, with no read that differs. A page write inserts the row (`INSERT ... ON CONFLICT DO NOTHING`) and then selects it `FOR UPDATE` (`src/core/page-state/guards.ts`); the row holds nothing a read returns. The store holds the same lock on the page key inside the transaction (`transactions.rs`, `lockPageKeys` and `hold_page_keys`). Its kind in `seed.json` is `lock_anchor` |
| `persistence_*`, `write_gate_holds`, `write_gate_receipts`, `op_checkpoints` (except the rows below), `op_checkpoint_paths`, `gbrain_cycle_locks`, `sync_notifier_*`, `sync_wanted_markers`, `session_context_state`, `extract_atoms_*_state`, `page_mention_state`, `mention_index_status`, `reason_purge_tombstones`, `planner_stats_*`, `trust_policy_state`, `file_migration_ledger`, `engine_writer_observations`, `engine_writer_sessions`, `engine_writer_coverage_gaps` | the write path, locks, checkpoints and run state of the primary machine; an interrupted bulk operation starts again; the swap's writer evidence starts empty |
| `git_canonical_brain` | nothing: a counter of the sources whose config says `canonical: git`, kept by triggers on `sources`. Only the Postgres writer-guard trigger reads it (`src/core/persistence/writer-guard-schema.ts`); the store reads strictness from each copied source's config (`getSourceStrictness`) and has no reader of the table |
| `shared_skill_state` | catalog view tokens and cursors issued before the swap stop working once; the store makes its own secret and derives its serving epoch from the brain id, as after a restore. The other `shared_skill_*` tables stay gaps, so a brain that uses shared skills still blocks a swap |

### Gaps: not served by the Rust store on master

Each of these blocks a swap while it holds rows. The branch named is where the Rust family is today; the seed adds the
relation when that family reaches master, in the same PR as the store bridge that serves it or before it.

| Tables | Rust family | What reads differently without it |
| --- | --- | --- |
| `access_members`, `access_groups`, `access_group_members` | `rust-engine/access-member-writes`, `rust-engine/access-rule-writes-3`, `rust-engine/access-reads-rust` | `readable_by member:` and `group:` grants resolve to no one |
| `access_rules`, `access_policy_state`, `access_policy_revisions`, `access_policy_migrations`, `access_pending_coverage` | `rust-engine/access-rule-writes-3`, `rust-engine/access-reads-rust`, `rust-engine/chronicle-decision-rust` | folder-restricted pages read as unrestricted |
| `access_member_links` | `rust-engine/admin-unowned-rust` | attested outside identities are unlinked from members |
| `access_member_sources`, `access_handovers` | none found | personal sources are unbound; handover undo is lost |
| `oauth_tokens` | `rust-engine/access-rule-writes-3`, `rust-engine/access-reads-rust` | issued OAuth tokens do not authorize |
| `oauth_codes` | `rust-engine/oauth-http-rust` | an OAuth handshake in flight restarts |
| `oauth_grant_audit`, `guest_marks`, `guest_promotions` | none found | grant audit and guest promotion history are not listed |
| `context_volunteer_events`, `retrieval_feedback` | `rust-engine/collate-equal` | doctor volunteer counts and feedback history start empty |
| `chronicle_judge_reservations` | `rust-engine/main` (`chronicle_ledger.rs`; not seeded) | the 24-hour judge cap restarts at zero |
| `page_embedding_budget` | `rust-engine/main` | held large pages could embed without consent |
| `derivation_inputs`, `needs_rederive` | `rust-engine/derivation-trust`; `derivation_inputs` also on `rust-engine/sweep-facts-rust` | rows derived from owner-only inputs, and rows the primary hides for re-derivation, show; `get_page` with `include_deleted` returns a purged page's retained body (`pageAwaitsRederive` finds no mark) |
| `take_purges` | `rust-engine/page-purge-rust` (with the `putPage` purged-content guard) | a purged take or page can be written again |
| `sync_identity_downgrades` (`op_checkpoints` rows of op `sync-identity-downgrade`) | `rust-engine/main`, `rust-engine/identity-downgrade-rust` | pending rename repairs are lost: the purge of deleted pages no longer holds the old page, so the repair can find nothing to restore |
| `budget_ledger`, `budget_reservations` | key tag only on `rust-engine/main` | the resolver's daily budget restarts at zero |
| `retrieval_weights` | key tag only on `rust-engine/main` | ranking: every page weight reads 0.5, so the feedback boost is off |
| `belief_*`, `core_edit_notices`, `derived_generation_activations`, `derived_generation_attempts`, `derived_generation_valve`, `drift_decisions`, `entity_identity_reviews`, `git_canonical_brain`, `ingest_applied_captures`, `link_edge_proposals`, `loop_suppressions`, `memory_proposals`, `page_derivation_spend`, `page_extraction_state`, `page_label_guards`, `pinned_questions`, `question_evidence`, `secret_store`, `secret_store_occurrence`, `shared_skill_*`, `source_ingestion_receipts`, `take_domain_assignments`, `take_horizons`, `take_proposals` | none on master or `rust-engine/main` | each is user data, security or spend state the primary reads |

`git_canonical_brain` and `shared_skill_state` in the row above have since moved to the not-copied list ("Left behind on
purpose"): every fresh brain holds one row of each, so a fresh brain now has no gap. `shared_skill_*` above means the
other shared-skill tables.

### Gap columns (`seed::GAP_COLUMNS`)

A column of a copied relation that the store cannot keep yet is a gap too: a row that holds a value there blocks a
swap, counted under the gap name. `seedPlan().gap_columns` lists `{ table, column, gap }`; a column the primary lacks
(an older schema) counts nothing.

| Column | Gap | What reads differently without it |
| --- | --- | --- |
| `pages.frontmatter_raw` | `pages.frontmatter_raw` | the page's stored raw frontmatter text is missing (the column arrives with the frontmatter change; the store keeps it once its Rust field lands) |
| `page_versions.frontmatter_raw` | `page_versions.frontmatter_raw` | the same, for a page version |

### Swap readiness: the gaps a real-shaped brain fills (measured 2026-11-20)

The gap count (`src/shadow/seed-gaps.ts`) ran on three PGLite brains built at commit `fb2c18687f`:

- A: a fresh `gbrain init --pglite --no-embedding`.
- B: A, then the real CLI. The commands imported and synced a 12-page corpus with facts and takes fences, ran
  `extract`, `sync` with a git rename, `auth` tokens and OAuth clients with `POST /token`, `access` members, groups,
  rules, sources and links, `loops mute`, `questions pin`, `guests init`, `watch`, `takes horizon set`,
  `beliefs enable` and `forget --purge`.
- C: the graduation legacy fixture (`test/fixtures/graduation/legacy-brain.ts`).

Every gap below held rows on at least one of them, so each blocks a swap of such a brain until the seed copies it.
Its Rust family must reach master first. "Branch" is the newest branch with a real family on 2026-11-20 (UTC).

| Gap | Rows A / B / C | Rust family | Branch, head | On `rust-engine/main` |
| --- | --- | --- | --- | --- |
| `git_canonical_brain` | 1 / 1 / 1 | none | none | no |
| `shared_skill_state` | 1 / 1 / 1 | `shared_skill_members.rs` | `rust-engine/cli-members-next` f2283364a4 | no |
| `shared_skill_heads`, `shared_skill_revisions`, `shared_skill_policies`, `shared_skill_policy_audit` | 3, 3, 1, 1 / same / 0 | `shared_skill_catalog.rs` | `rust-engine/cli-members-next` f2283364a4 | no |
| `shared_skill_packs` | 1 / 1 / 0 | `shared_skill_publication.rs` | `rust-engine/cli-members-next` f2283364a4 | no |
| `chronicle_page_state` | 0 / 4 / 0 | `chronicle_ledger.rs`, `chronicle_state.rs` | `rust-engine/main` (now seeded: `seed/chronicle.rs`) | yes |
| `sync_identity_downgrades` | 0 / 1 / 0 | `persistence/identity_downgrade.rs` (reader); `persistence/op_checkpoint.rs` (writer, on main) | `rust-engine/identity-downgrade-rust` 73096ca1f8 | writer only |
| `oauth_tokens` | 0 / 3 / 1 | `jobs/oauth_tokens.rs` | `rust-engine/write-path-stops-rust` d1ec6f64c1 | no |
| `oauth_grant_audit` | 0 / 3 / 0 | `jobs/client_grants.rs` | `rust-engine/admin-followups-rust` 8e72de1bb6 | no |
| `access_members`, `access_groups`, `access_group_members` | 0 / 2, 1, 2 / 0 | `access_members.rs` | `rust-engine/coll-pa3` 9e0c35e58c | no |
| `access_rules`, `access_policy_state`, `access_policy_revisions` | 0 / 2, 1, 2 / 0 | `access_rules.rs` | `rust-engine/page-mutation-reads` cb983366e3 | no |
| `access_member_links` | 0 / 1 / 0 | `access_member_links.rs` | `rust-engine/admin-followups-rust` 8e72de1bb6 | no |
| `access_member_sources` | 0 / 1 / 0 | none | none | no |
| `loop_suppressions` | 0 / 2 / 2 | `facts/loops/mutes.rs` | `rust-engine/repair-rust` 90a7284da0 | no |
| `belief_events`, `belief_commit_marks`, `belief_page_lifetimes` | 0 / 24, 22, 18 / 0 | `trust/belief_events.rs`, `trust/belief_lifetimes.rs` | `rust-engine/page-purge-rust` 4bcab3a4f1 | no |
| `take_purges` | 0 / 1 / 0 | `facts/take_purges.rs` | `rust-engine/page-purge-rust` 4bcab3a4f1 | no |
| `take_horizons` | 0 / 1 / 0 | `takes/horizons.rs` | `rust-engine/page-purge-rust` 4bcab3a4f1 | no |
| `guest_sources` | 0 / 1 / 0 | `guest_sources.rs` | `rust-engine/guest-sources-rust` (copied by the seed since then) | no |
| `pinned_questions` | 0 / 1 / 0 | `jobs/pinned_questions.rs` | `rust-engine/collate-equal` 3a2532707c | no |
| `context_volunteer_events` | 0 / 1 / 0 | `volunteer_events.rs` | `rust-engine/collate-equal` 3a2532707c | no |

The `git_canonical_brain` and `shared_skill_state` rows above are now on the not-copied list, so they no longer block a
swap: A shows no gap. The other shared-skill rows still do.

`page_generation_clock` (1 row on every brain) was a gap in this measurement and is now left behind on purpose (a
cache). Since the measurement, `link_relationships` (0 / 68 / 0 rows), `link_transitions` (0 / 7 / 0), `access_tokens`
(0 / 3 / 2) and `fact_purges` (0 / 1 / 0) are copied, `entity_identities` (empty on all three brains) is copied too,
and `page_write_guards` (0 / 32 / 7) is left behind on purpose as a lock anchor (see above), so none of them counts as a gap. No measured brain wrote rows to the other 38 gap tables. Those tables need a paid model key, a browser or tty step,
or an event the run did not make, so this measurement does not clear them.

## What the seed does not keep

Nothing is dropped silently. `unmapped_columns` names each column that held a value other than its default in some
row and that the store does not keep (for example `pages.last_retrieved_at`, the `write_*` columns, tag and alias
ids, chunk `created_at`). `losses` counts, by reason, the rows dropped and the values the store could not carry:

| Reason | What was lost |
| --- | --- |
| `config_version_differs` | the primary's schema `version` |
| `segmented_body` | the segments of a segmented body (the page and its body columns are kept). The page's sealed keyword vector is not copied either, so its title search reads the title only until the page is written again |
| `emotional_weight_without_touch` | a non-zero weight on a page with no `salience_touched_at` |
| `corpus_generation_without_mode` | a corpus generation with no contextual-retrieval mode |
| `retired_chunk`, `segment_chunk` | the dropped chunk rows |
| `embedding_image`, `embedding_multimodal` | the chunk's image or multimodal vector |
| `projection_job_seed_time` | the time of a projection job the page write queued when the primary row gave no job time (no job row, or one with no `updated_at`): the job keeps the seed transaction's time |
| `vector_without_embedded_at` | the embed time of a vector with none (stored as time 0) |
| `take_vector_not_current` | a take vector that is not current |
| `frontmatter_alias_columns` | `case_sensitive` or `alias_text` on a `frontmatter` page alias (the store keeps both columns for the derived origins only) |
| `owner_only_mark_not_a_page` | an owner-only mark on a table other than `pages`, `facts`, `takes`, `timeline_entries` and `*` (a table the store has no mark for; the row is dropped, and the follow holds the brain for it, see `owner_only_marks` above). Marks on facts, takes and timeline entries used to be dropped here too: a copy seeded before this build holds none of them, and a non-owner read of it refuses, see [Refusals](#shadow_reseed_required) |
| `spend_hold_job_dropped` | the job of a spend hold (stored as null: jobs are not copied) |
| `segmented_version_body` | the segments a segmented page version references (its generation and size are kept) |
| `legacy_version_columns` | a page version with NULL `title`, `type`, `tags`, `knowledge_revision` or `is_deleted`: the store holds an empty value |
| `token_without_created_at` | the creation time of an access token whose `created_at` is NULL (the column is nullable): stored at time 0 |

Some unmapped columns are expected, not losses:

| Column | Why it shows in `unmapped_columns` | Readers |
| --- | --- | --- |
| `pages.generation` | unmapped, known value: the primary's cache clock; the Rust store keeps 1 | the `query_cache` freshness check (`query_cache` is not copied) and the dedupe plan fence (`identity-decisions.ts`, applied only when `p.generation = pl.generation`), which a Rust identity-decisions family must replace. The store refuses `applyIdentityDecisions` today, so no read differs yet |
| `pages.content_author`, `pages.content_author_hash` | unmapped, any value: who wrote the page's live text and the hash they wrote (migration v342, GST-4056); the Rust store keeps neither | the importer-trust reads (`identity/speaker-owner.ts`, `transcripts/importer-provenance.ts`) run SQL on the primary only, so no store read differs yet; a Rust family serving them must keep both columns first |
| `pages.body_change_epoch` | unmapped, any value: per-note body revision counter maintained by `gnosis_track_origin` (migration v352, GST-5810); the Rust store does not keep it | Gnosis is unsupported on the Rust engine (`isSupportedGnosisEngine('rust') === false`) and reads `body_change_epoch` only on primary SQL engines, so no store read differs; a Rust Gnosis family must keep the column first |

## Known differences

- An owner-only mark whose `row_id` is not written the way the row's id prints (`'007'`, `'+7'`) protects no row on the
  primary, which compares `row_id` with `id::text`. The store reads it as row 7 and hides that row from non-owner
  function-form reads, and the follow ignores the removal of such a mark (`owner_only_marks::mark_row_id`), so the store
  hides more than the primary, never less. Only a manual insert on the primary makes such a mark. The shadow comparator
  has no explained category for it: a read it changes counts as a `diff`, which blocks the swap.

## Read refusals

A read of a shadow copy can refuse instead of answering. Each refusal names the code, what the copy lacks and the next step.
A refused call returns no protected data and makes no logical record change. A writable open after an unclean close
can run redb recovery before refusal. Recovery can rewrite housekeeping pages, so byte preservation is not guaranteed.

### shadow_reseed_required

A seeded store with missing or unknown fingerprint context refuses every normal open before protected data is returned or logical records change, including owner and read-only opens. The error says `Nothing was read or changed`, names this section, and gives `gbrain engine shadow reseed --plan` plus the printed `--yes --expect <plan_hash>` step. Confirm that the primary is authoritative first. This non-destructive reseed keeps the old copy under `retired/`. Keep an affected backup archive unchanged and make a new backup after a verified reseed. Never delete an authoritative Rust brain. A format-26 store with independently verified context still opens read-only at 26 without changing bytes; a writable open promotes it to 28. Builds whose allowlist excludes 28 refuse before writable record-file open. The error wording does not promise unchanged housekeeping bytes after an unclean close.

The copy was seeded by code that did not copy the owner-only marks of facts, takes and timeline entries (its
`M owner_only_mirror` record is absent or `1`; this build writes `2`), or this build seeded it and a follow of
v0.60.789.0 or older then dropped marks (the record is `2-dropped-by-older-build`), so it cannot tell which rows the primary hides from a
non-owner. A read that judges those rows in the function form (a page, fact, take or timeline entry read for a caller who is
not the owner, with the `fn` or `lineage` owner-only form) refuses with the code `shadow_reseed_required`. The message
names the kind of row read, the marker the copy holds (`absent` or its value) and the one this build needs (`2`), and says
nothing was read or changed. The refusal comes from one place (`owner_only::reseed_required`), so every read says it the
same way. For verified fingerprint context, the owner's reads and the closed form (which already hides every row while the copy is held and closed) are not refused by this row-mark guard. Missing or unknown context refuses every open first. A store no seed made is not refused by either seed guard.

The next step is not an automatic one: ask the brain owner to confirm that the primary is authoritative and to approve
replacing the shadow copy, then run `gbrain engine shadow reseed --plan` and the `--yes --expect <plan_hash>` step it
prints (see "Claiming the store" above). Do not delete a
Rust brain that is the authoritative one; a shadow copy is only a copy.

Limit: the message labels the read by the kind of row (page, fact, take, timeline entry), not by the name of the engine
member that made the call, because the store does not know the member's name at this depth.

## The seed calls

The JS methods of the seed on `RustStore` (`src/core/rust-engine/store.ts`):

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.seedPlan()` | `{ relations: [{ relation, key, removable }], carried: [[table, relation]], not_copied: [{ table, kind, read, gap_rows }], gap_columns: [{ table, column, gap }] }`: the relations in import order with their key columns and whether the store can remove their rows (`removable`, see "Follow and reconcile"), the tables carried in them, the tables left behind on purpose, and the gap columns | none |
| `brain.configureSeedFingerprintContext(seedId, context)` | `undefined`. Required before import or an owner-only hold. Accepts `native-v1` or `en-us-v1` after primary validation. Claims a fresh store with the context and format 28 atomically; retrying the same value is safe. A conflicting context or another seed id refuses; a historical manifest without context requires reseeding | none |
| `brain.importRelation(seedId, relation, rows, digests?)` | `{ imported, skipped, dropped, unmapped_columns, losses }` for the batch. `imported` counts rows stored (for `sources` and `config`, also rows that replaced a different value), `skipped` rows already held, `dropped` rows the store cannot hold. `invalid_argument` for an unknown relation, an empty seed id or a NUL byte, or `digests` that do not align with `rows` (see "Follow and reconcile"); `invalid_state` for a store another seed owns or a store that is not fresh | none (the seed reads the primary's tables) |

## Follow and reconcile

After the seed, the store is kept level with the primary by comparing and replacing rows, not by replaying the
primary's writes. The caller (`src/shadow/`) hashes each primary row, sends the changed rows, and compares a digest of
a sort interval on each side. The store keeps the hashes and the sort keys as opaque bytes; it never computes them.

### The digest index

A row sent with a digest gets a digest entry, written in the same write transaction as the row:

- Key: `M shadow_digest/<relation>/<sort bytes>`. The entries of a relation are therefore in sort-key order.
- Value: the 32-byte row digest, the generation (u64, big-endian), and the row's identity as JSON `{ column: text }`.
  The identity is the primary key columns plus the natural-key and parent columns the relation's family needs to find
  the row again (for example a link's `from_page_id` and `to_page_id`). It is how a row is removed later, by sort key
  alone. A `guest_promotions` entry carries the link tuple (`guest_page_id`, `target_source_id`, `target_slug`) besides
  the `id`, because the store keeps one promotion per tuple: the remover keeps it while another entry holds the same
  tuple. An entry written without the tuple finds the tuple from the record that names its row, treats another entry
  without a tuple as a holder when that row owns no record, and gets the tuple when a reconcile pass rewrites it. The identity is not part of any digest.

`importRelation` with digests stores an entry at generation 0 for every row it was given: stored, skipped and dropped.
The entry records the primary row the caller read, whether or not the store could hold it, so a dropped row still counts
in the interval digest. A retried batch rewrites its generation 0 entries and never lowers a later generation. A row
imported without digests has no entry: it is neither counted in `relationDigest` nor found by a delete that names only
a sort key, and a remover that lacks the columns it finds the row by removes nothing.

### The byte contract

The sort key and the row digest are defined by `src/shadow/follow-digest.ts` (the vectors in its tests pin them). The
store takes both as lowercase hex of whole bytes and a digest is exactly 32 bytes; anything else is
`invalid_argument`. The interval digest, which the store computes, is the sha256 over each entry in sort order of
`u32be(length of sort) || sort || row digest`. An empty interval is the sha256 of nothing,
`e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855`.

### The calls

| JS | Resolves | Mirrors |
| --- | --- | --- |
| `brain.importRelation(seedId, relation, rows, digests)` | as above, with `digests: [{ sort, digest }]` aligned with `rows`: one entry per row at generation 0. `invalid_argument` when the lengths differ, a value is not hex, a digest is not 32 bytes or two rows share a sort key | none |
| `brain.replaceRelationRows(seedId, relation, generation, keys, rows, digests)` | `{ upserted, deleted, skipped_older, displaced, dropped, unmapped_columns, losses }`. `keys: [{ sort, key: { column: text } }]` are the rows the primary changed. A key with a row in `rows` (its digest has the key's sort) is stored over its old version, or inserted: `upserted`. A key with no row is deleted: `deleted`. Deletes run before stores, so a natural key a deleted row held is free for a new row, and every row's old version is removed before any new version is stored, so rows can swap a unique natural key (see "Natural keys that move"). One write transaction; an error stores nothing. `invalid_argument` for an unknown relation, a generation that is not a whole number from 0 to 2^53-1, lengths that differ, a row whose sort is not among the keys or two keys or rows with one sort; `invalid_state` when no seed owns the store or another seed does; `unsupported` for a relation that is not `removable` | none |
| `brain.replaceInterval(seedId, relation, generation, lo, hi, rows, digests)` | the same result. `lo` is inclusive and `hi` exclusive, as hex sort keys; `null` is unbounded. The primary holds exactly `rows` in `[lo, hi)`: every entry in the interval that is not among them is deleted, the rows are stored or inserted. One write transaction. A row whose sort is outside `[lo, hi)` is `invalid_argument` and stores nothing. The call also records a fence over `[lo, hi)` (see "The generation rule"). Other errors as above | none |
| `brain.storedSeedId()` | The id of the seed that owns the store (the seed record every call above checks), or `null` for a store no seed has written to. Read only; takes no seed id, so it never refuses a seed. The shadow child asks it of every store it opens and admits the store only when the answer is the seed id in `seed.json` (docs/ENGINES.md, "The store path is closed between the renames"). It is an additive binding: `engineAbi` stays as it is, and an addon built before it lacks the method, which the TypeScript side reads as a failed open | none |
| `brain.relationDigest(seedId, relation, lo, hi)` | `{ rows, digest }`: the entry count and the hex digest of the entries in `[lo, hi)`. Read only. `invalid_argument` for an unknown relation or a bad bound; `invalid_state` as above | none |
| `brain.relationEntries(seedId, relation, lo, hi, limit)` | `[{ sort, digest, generation }]`: the digest entries with a sort key in `[lo, hi)` (hex; `null` is unbounded), in sort order, at most `limit`, as hex sort key, hex row digest and the generation of the call that last wrote the entry. The caller counts exactly which rows differ inside an interval whose `relationDigest` differs. Read only. `invalid_argument` for a `limit` that is not a whole number from 1 to 5000, an unknown relation or a bad bound; `invalid_state` as above | none |
| `brain.allocatorCheck(seedId, primaryMax)` | `[{ relation, counter, primary_max, ok }]` for every relation whose import raises an id counter, in import order. `primaryMax` is `{ [relation]: text }`, the primary's highest integer id per relation; a relation that is absent or `null` has an empty table. `counter` is the id the store hands out next, as text (1 when nothing raised it). `primary_max` echoes the input (`null` when empty). `ok` is `counter > primary_max`, and true for an empty table. A relation that keeps no counter is not reported. `invalid_argument` for an unknown relation in `primaryMax` or a value that is not a non-negative whole number up to 2^64-1; `invalid_state` as above. Read only | none |
| `brain.allocatorAdvance(seedId, primaryFloor)` | the `allocatorCheck` report, taken after the write. `primaryFloor` is `{ [relation]: text }`, the primary's highest integer id per relation. In one write, every counter whose next id is not above its floor is raised so the next id is `floor + 1` (a jobs sequence is set to `floor`); a counter already above its floor stays, a counter never goes down, and a relation that is absent or `null` is left alone. Every entry of the result is therefore `ok`. Calling it again changes nothing. `invalid_argument` for an unknown relation, a value that is not a non-negative whole number, or a floor a counter cannot hold (2^64-1 for an id counter, above 2^63-1 for a jobs sequence); nothing is written then. `invalid_state` as above | none |
| `brain.factFingerprints(texts)` | `[{ fingerprint, fingerprint_v1 }]`, one per text, in order. The values are the current and v1 sha256 hashes under the store's validated fingerprint context. On a native store, `fingerprint` is `gbrain_fact_fingerprint(claim)`, the sha256 hex of the normalized claim, and `fingerprint_v1` is the sha256 hex of `regexp_replace(lower(btrim(claim)), '[[:space:]]+', ' ', 'g')`, which keeps punctuation (`"Hello,  World."` and `"hello, world."` share it; the normalized one drops it). Needs no seed | none |

The relations `allocatorCheck` reports are those whose import raises an id counter: `pages`, `content_chunks`,
`links`, `timeline_entries`, `facts`, `takes`, `page_versions`, `files`, `code_edges_chunk`, `code_edges_symbol`,
`open_loops`, `trust_proposals`, `trust_allow_rules`, `wanted_links`, `mcp_spend_log`, `decide_calibrations`, `decision_receipts`,
`decide_proposals`, `decide_review_proposals`, `calibration_profiles`, `wake_cron_runs`, `wake_forgets` and
`link_transitions`. Every
write that stores a row with an id (`importRelation`, `replaceRelationRows` and `replaceInterval` alike) raises its
counter past that id, also for a row the store drops (a retired or segment chunk), so the store never hands out an id
the primary used. A delete does not lower a counter.

`seedId` is claimed the way `importRelation` claims it: a store no seed owns, or one another seed owns, is
`invalid_state` and nothing is written.

### The generation rule

Each call carries a generation, a counter the caller raises with each read of the primary. A call at generation `g`
leaves a key alone, and counts it in `skipped_older`, when the store holds a newer record of it, which is the highest of:

- the generation of the key's live digest entry;
- the generation of a tombstone of the key;
- the generation of the interval fence that covers the key.

So a read taken before another cannot undo it, whatever order the calls land in, also where the newer call removed the
row and its entry. A record at the same or a lower generation does not stop the call. Entries imported without a
generation are generation 0.

A delete removes a row's digest entry, which would take its generation along, so two small records keep it:

- A tombstone, `M shadow_tomb/<relation>/<sort>`, is written by a `replaceRelationRows` delete at the call's generation,
  also for a key the store never held. It holds the generation and nothing else: no digest, so it is not an entry and
  `relationDigest` and `relationEntries` never count it. A delete never lowers a tombstone. A stored row at a generation
  at or above it removes it.
- An interval fence, `M shadow_fence/<relation>/<lo>`, is written by `replaceInterval` over `[lo, hi)` at the call's
  generation. Entries it removed need no tombstone, and a key it found absent is covered by the fence. The fences of a
  relation are disjoint pieces of one function from sort key to the highest generation that read the key: a new fence
  raises the pieces it overlaps and merges neighbours of equal generation, so repeating a pass over the same intervals
  leaves one fence per interval and passes over adjacent intervals at one generation leave one fence in all. Only the
  pieces the new fence overlaps or touches are looked at, found by position, and only the pieces that changed are
  written. A piece left as it was is not written again and one that merged away is deleted. One more fence therefore
  costs the pieces it reaches, not the pieces the relation holds.

A `replaceInterval` at `g` also removes the tombstones inside `[lo, hi)` with a generation up to `g`, which its own
fence supersedes. What stays is bounded by the keys followers deleted since the last pass over their sort range, plus
one fence per interval. `importRelation` writes neither record and does not check them.

A row the store cannot hold (`dropped`, with its reason in `losses`) still gets its entry at the call's generation.

### Natural keys that move

A primary update can move a unique natural key from one row to another: two chunks trade their `chunk_index`, two pages
their slug, two aliases their name. The store handles it in two steps.

1. In one call, the old version of every row to store is removed first (`Mode::Replace`, so dependents stay). Rows that
   trade a key within the call then store without meeting each other's old version.
2. A new version that still collides with a stored row the call does not name, because the primary's change to that
   row has not arrived yet, displaces it: the stale row is removed and so is its digest entry, with no tombstone, and
   the call retries the row once. The importers refuse such a row (`constraint_violation`), or skip it silently for the
   aliases. `displaced` counts the rows removed. The relation is then behind the primary until the row's own change
   arrives or a reconcile restores it from the primary, so the caller marks the relation dirty when `displaced` is above
   zero.

The generation rule applies to both steps. Before anything is removed, a row that moves a unique key (its old version
held another value) is checked against the stored rows that hold the key it takes, with the same guard as for any write:
the holder's entry generation, tombstone and covering fence. When one of them is newer than the call, the row is
`skipped_older`: it is not released, so its old version stays, it is not stored and no entry is written for it, and
nothing is displaced. A new row (no old version) that meets a newer holder when it is stored is skipped the same way,
before the holder is removed. An older holder is displaced as before, so a newer call still wins either order.

That check is one scan for the whole batch, however many rows take a key. The keys the rows take are indexed first and
each distinct key gets one id, however many rows ask for it. The scan then reads the relation's digest entries one at a
time and keeps only the entries that hold a key, each once, with the ids of the keys it holds, so what is kept grows
with the holders, the rows and the distinct keys, not with the relation and not with each pair of row and holder. A
holder's generation is read once; a row is skipped when a newer holder holds any key it takes. A batch with no row that
moves a key (and none that takes a stored token's hash) does not scan.

A page is the one row whose record holds rows of other relations: its tags and their sources. Displacing a page removes
the record, so the tags go with it, and when the page is stored again nothing carries them back (a replace carries them
across; a displacement has no row to carry them from). So displacing a page also deletes the digest entries of its
`tags` rows (the `tags` entries whose `page_id` is the page's id): the next reconcile of `tags` finds them missing and
restores them. The other dependents of a page (chunks, links, timeline entries, versions, raw data, takes, wanted links)
are rows under keys of their own, which `Mode::Replace` leaves alone, and so are the code edges of a chunk, the evidence
of a take and the referrers of a fact; they keep their entries.

The relations whose rows are looked up this way, with the column sets that are unique, are the `unique` lists of each
relation's follow spec: `pages` (source, slug), `tags` (page, tag), `content_chunks` (page, index), `links` (from, to,
type, source, origin), `slug_aliases`, `page_aliases`, `facts` (the markdown row fence and the stint index), `timeline_entries` (page, date, summary, source), `takes`
(page, row), `raw_data`, `files` (storage path), `open_loops`, `wanted_links`, `trust_proposals` (the pending key),
`trust_allow_rules` (source, prefix, family and `removed_at`: the active key),
`code_edges_chunk`, `code_edges_symbol`, `decide_proposals`, `decide_review_proposals`, `wake_forgets`, `entity_identities` (source, page) and
`link_transitions` (origin, from, to, type, link source, kind, day, producer). The holder is
found through the digest entries' identity columns (an `access_tokens` row that takes the hash of a stored token finds that
token by the hash itself, which no digest entry holds). The batch check above is one scan of the relation's entries, so a
swap costs one pass however many rows trade keys. A row that then collides with a stored row the call does not name
displaces it, and finding that holder is one more scan, made for that row alone so that it sees what the call has
stored and displaced since, so a displacing clash costs one more pass. Every scan decodes one entry at a time. A stored row that has no digest entry (imported without digests) cannot be found:
the collision stays an error, except for a row with no entry of its own, which replaces the stored row it names by its
primary key as before.

### Delete and replace

- Delete (the primary row is gone, or a key has no row): the row, every index key its family keeps, and its digest
  entry go. Rows that depend on it go or change the way the primary's foreign keys say: `ON DELETE CASCADE` removes them
  and their digest entries, `SET NULL` clears the column. Deleting a page removes its tags, chunks (and their
  code edges), links from and to it, timeline entries, versions, raw data, takes (and the citations of those takes),
  wanted links, facts reconcile mark, entity identity memberships, link relationship state and link transitions, and the
  digest entries of those rows go with them. The dependents' entries are found by one scan of each dependent relation
  per delete batch, however many rows the batch deletes. The scan decodes one entry at a time and keeps only the sort
  keys of the entries that name a deleted row, which are deleted once the scan is over. Deleting one page therefore
  holds the matching entries, not the dependent tables, and the memory it needs stops at what the database's read
  cache holds instead of growing with the table.
- Replace (the row changed): the old row is removed or overwritten in place and the new one stored, and its dependents
  stay. Replacing a page keeps its chunks, links and tags readable. Where a relation's importer
  overwrites a different stored value itself (`sources`, `config`), the row is stored over the old one.

A delete that finds no stored row still removes its digest entry, and counts as `deleted` only when it removed a row
or an entry.

### Relations the store cannot remove

`seedPlan()` marks each relation `removable`. Every relation is removable except:

| Relation | Why |
| --- | --- |
| `sources` | the store has no source delete: a source is only added or updated, and the rows of other relations name it. A changed source row is replaced in place; a delete is `unsupported` and writes nothing |

`config` rows are removable, except the key `version`, which is never copied or removed: the store keeps its own
schema version, and the importer drops a different primary value (`config_version_differs`).
