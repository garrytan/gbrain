# The brain store: Store formats

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

A brain's store format is the number in `FORMAT` and in the format record inside `records.redb`
(`format_version`). A build opens the formats in `FORMAT_VERSIONS` (`addon.formatVersions`): every format
from 1 to `FORMAT_VERSION` except the `allotted` ones in the registry below, with the one number
`SEEDED_FORMAT_VERSION` (26), which only a shadow store (a store that holds a seed manifest) carries, and the older
seeded number 19, which it opens only to upgrade it to 26 (formats 1 to 9, 12, 13, 14, 19, 20, 25 and 26 today;
`crates/gbrain-store/src/format.rs`). A brain at an older
native format is upgraded to `FORMAT_VERSION` when it opens, every step in one write transaction
(`upgrade_format` in `crates/gbrain-store/src/lib.rs`); a brain at a newer format, or at a format the build
does not list, is refused.

A store the seed writes is moved to 26 in the transaction that writes its seed manifest or its
owner-only hold (`seed::claim`, `seed_owner_only_held`, `import_rows`), so a reseed into a new store
writes 19 too. A store that holds a manifest and sits at a native format (an earlier build seeded it) is
upgraded to `FORMAT_VERSION` and moved to 26 in the upgrade's one write transaction, so a crash between the
two cannot leave it at the native number where a build of the native line would read it without its row marks
(`seed::format_tests::a_crash_after_the_native_upgrade_commits_never_leaves_a_seeded_store_at_the_native_number`).
One already at `FORMAT_VERSION` is moved by this build's next writable open (`seed::mark_seeded_at_open`), unless the caller opens with `OpenOptions::keep_seed_format` (the shadow seed
does, when it may resume a partial store): that open leaves the number alone and never upgrades a store (one this build
would upgrade is refused with `format_upgrade_refused` and no record is written; the format is read from the records, never
from `FORMAT` alone, a record file another handle holds is `store_locked`, and a seed record with no format record is
`store_corrupt`), and the seed's first write
(`seed::claim`, a follow writer, `replace_interval`) moves it to 26. A store at the older seeded number 19 is upgraded on its next writable open: the
native steps from 20 (the format its records are at) to `FORMAT_VERSION` run and the number moves to 26, all in one
exclusive write transaction, so a crash leaves it at 19 with no new entry, and a build that knows only 19 refuses
the upgraded store. A seeded store holds the records of
`FORMAT_VERSION`: a native format change that rewrites records must upgrade a seeded store too. A read-only
open writes nothing and reads the store as it is. A seed call inside a transaction publishes the number
(`FORMAT` and the open handle) when the transaction commits, and not before; publishing runs one call at a
time, and if `FORMAT` is missing from the directory of an open store the call fails with `store_io` and the
handle keeps its number until the next open rebuilds the file (a transaction's commit does not fail for it: the handle keeps the number `FORMAT` holds and the next writable open repairs `FORMAT`); a rollback leaves both at the native number.
A restore of a backup of such a store at a native number compares the archived number with the one it
verified before its own open, so the restored store ends at the seeded number and the restore still succeeds. A native brain
without a manifest never moves to a seeded number. A follow or digest pass leaves a store already at 26 there, and a snapshot copy (the drill's too) carries the number of the records it pinned ([`snapshot.md`](snapshot.md)).

## The registry

Every format number is claimed here before any branch writes it. A branch that needs a new native format
adds a `reserved` row with the next free number, then turns it into `shipped` in the commit that sets
`FORMAT_VERSION` to it. Two branches cannot both take a number: the second one's row collides with
the first one's in review, and `tests/format_registry.rs` fails CI when `FORMAT_VERSION` is not the
last shipped row, when a number repeats or skips, when a reserved row is not above it, when the
`seeded` row is not exactly `SEEDED_FORMAT_VERSION`, or when the native line reaches the seeded number. An
`allotted` row is a number the trunk holds for another branch, and this build neither ships nor opens
it. The `seeded` row is the one number this build writes that is not a step of the native line: native bumps
never take 26. A `seeded-older` row is an earlier seeded number this build opens only to upgrade it to the
`seeded` row's number.

| Format | Status | Change | Branch and commit | Upgrade from the previous format |
|---|---|---|---|---|
| 1 | shipped | The first store: the chunk statistics and the unfinished-request counters are one JSON record each. | rust-engine/main, 6e605ac901 ("Rust engine: a brain can be opened, closed and refused a second time") | None: a new brain starts here. |
| 2 | shipped | Each counter is its own record, so concurrent writers do not conflict on one shared record. | concurrency-proto-2, 9ebbbd5570 ("A brain upgrades its counter records to format 2 when it opens"), merged into rust-engine/main by 6ce6c835b7 | On open, in one write transaction: the `chunk_stats` and `journal_counters` records are added to the per-counter records and deleted. |
| 3 | shipped | Projection jobs are a 26-byte binary record instead of JSON, and the commit sequence moves from `\0seq` to `M\0seq`, beside the id counters. | rust-engine/projection-coalesce, f610e8a386 | On open, in one write transaction (`compact_format_2_jobs`): every queued projection job is rewritten in the compact form. The old sequence key is read until the first commit, which moves it in the same transaction. |
| 4 | shipped | The store keeps keyword postings (`R`, `keyword/index.rs`) and every write keeps them in step, so the keyword members read postings instead of scanning every page. A fresh brain starts with a complete, empty index. | rust-engine/keyword-index, the commit "Rust brains upgrade to store format 4 and build their keyword index in the background" (plan: rust-engine/keyword-index-plan, docs/plans/rust-keyword-index.md, D6a) | On open, in one write transaction (`keyword::reset_index` in `upgrade_format`): every `R` record is deleted and an incomplete index state with cursor 0 is written. A background build then fills the postings 256 pages per transaction (`keyword/index_build.rs`) and marks the index complete; until then the members scan. Closing the brain stops the build, and the next open resumes it from the cursor. |
| 5 | shipped | A take record carries its `trust_tier` and `write_origin` (`trust/row_trust.rs`), stamped by every takes writer (`takes::store_take`) as PGLite's `trust_tier_stamp` trigger stamps them, so the fence guard's held-row read (`listHeldRows`) serves takes. | rust-engine/take-tiers-format5, the commit "Rust brains move to store format 5, so an older build cannot rewrite a take without its trust tier"; the take stamp is rust-engine/row-trust-facts-takes (b87e43aeb2), served by rust-engine/take-tiers | On open: nothing is rewritten. A take stored before the tier has no trust field and reads `unknown`, the column default (as the Postgres `trust_tiers` migration's `DEFAULT 'unknown'`). The step only moves the format number, so a build without the field refuses the brain instead of rewriting a take without its tier. The keyword index of a format-4 brain stays as it is (`keyword::reset_index` runs only from format 3 or older). |
| 6 | shipped | The records are this build's shapes. The v0.60.766.0 Rust addon (the copy released on master, used by `gbrain engine shadow seed`) also stamped format 5 but kept page purge tombstones at `F 0x0C source \0 hash` (no trailing NUL), derived generations inline at `F 0x0E id`, and oauth clients without `created_at`; this build read those as missing tombstones, an empty `listUnwithdrawnFacts` and a `store_corrupt` error. Format 6 tells the two apart. | rust-engine/shadow-seed-compat, the commit "Shadow stores written by v0.60.766.0's seed are read correctly or refused with a re-seed message" | On open, in one write transaction (`seed/format_5.rs`, run for every brain below 6): an old tombstone key gets its trailing NUL; each `F 0x0E` generation is stored again in the `h` ledger through the seed's own writers and deleted; a client record without `created_at` is stored again as the seed stores a client (epoch `created_at`, column defaults). The result is the records this build's seed writes for the same rows (`seed/v0_60_766_tests.rs`, fixture `tests/fixtures/shadow_seed_v0_60_766`). A record that cannot be carried over (its source is gone, an item action Postgres would refuse, a key in both shapes) refuses the open with `shadow_reseed_required`, the record and the re-seed steps, and nothing changes. A disk or storage failure during the step (`store_io`, `store_corrupt`) is reported with its own code, not as `shadow_reseed_required`, and nothing changes. A brain this build wrote at format 5 has none of the old records, so for it only the number moves. The v0.60.766.0 addon refuses a format-6 brain as newer. |
| 7 | shipped | Take purges and loop mutes have their own key prefixes. Formats 6 and older kept both under `F 0x10` (`facts/take_purges.rs` and `facts/loops/mutes.rs`), so every take purge read scanned the mutes (a mute made the source report a take purge, and `listRecentPurgeRequests` failed with a corrupt-record error). Format 7 keeps take purges at `F 0x10` and puts loop mutes at `F 0x11`. | vorflux/store-key-0x10-split (from rust-engine/shadow-seed-compat, f08aa4ab40), the commit "Rust store: take purges and loop mutes no longer share a key prefix" | On open, in one write transaction (`facts/key_split.rs`, run for every brain below 7): every record under `F 0x10` is classified by its key and its value (a take purge has a trailing NUL and `purged_at_us`; a mute has `id`, `created_at_us` and a kind of `sender` or `thread`) and each mute is moved to `F 0x11`. A record that is neither, whose key and value disagree, or a mute whose new key is taken refuses the open with `shadow_reseed_required`, naming the record key and the re-seed steps, and nothing changes. A disk or storage failure during the step (`store_io`, `store_corrupt`) is reported with its own code, not as `shadow_reseed_required`, and nothing changes. A brain with no mute changes nothing but the number. A build that keeps both kinds at `F 0x10` refuses a format-7 brain as newer. |
| 8 | shipped | The shared-skill catalog's token secret and the access member links have their own key prefixes. Formats 7 and older kept both under `x 0x04` (`shared_skill_members.rs` and `access_member_links.rs`), so every link scan started on the secret's record and skipped it only because its key holds no NUL. No read returned the secret to a link caller, and no link write touched the secret; the two kinds shared a prefix by accident. Format 8 keeps the links at `x 0x04` and puts the token secret at `x 0x0d` (the secret is one record; a brain may hold thousands of links). | vorflux/store-key-x04-split (after vorflux/store-key-0x10-split, format 7), the commit "Rust store: the shared-skill token secret and the member links no longer share a key prefix" | On open, in one write transaction (`access_key_split.rs`, run for every brain below 8): every record under `x 0x04` is classified by its key and its value (the secret's key is exactly `x 0x04` and its value is `{ token_secret }`; a link has a valid system, a NUL and a valid external id, and its value is `{ member_id, created_at_us }`) and the secret is moved to `x 0x0d`. A record that is neither, whose key and value disagree, or a secret whose new key is taken refuses the open with `shadow_reseed_required`, naming the record key and the re-seed steps, and nothing changes. A brain with no secret yet (it mints one on its first read, now at `x 0x0d`) changes nothing but the number. A build that keeps both kinds at `x 0x04` refuses a format-8 brain as newer. |
| 9 | shipped | The store keeps keyed lookups (`keyed_index.rs`, two-byte tag `~k`, [keyed-index.md](keyed-index.md)): entries derived from page, chunk and link records that every write keeps in step, so `cosinesByChunkIds`, `getEmbeddingsByChunkIds`, `findPagesByTitles`, `listPagesTitledIn`, `readProjectionReadiness`, `hasSupersedeEdges`, `findDuplicatePage(s)`, `applyLinkTemporalRows` and `linkRelationshipKeysForOrigin` look rows up instead of reading every record. | rust-engine/keyed-lookups, the commit "Rust brains find chunks, titles, duplicates and supersede links by key instead of reading every page" | On open, in one write transaction (`keyed_index::rebuild` in `upgrade_format`, after every earlier step): every `~k` record is deleted and the entries the stored page, chunk, link and link transition records derive are written. Nothing else changes. A build without the lookups refuses a format-9 brain as newer. |
| 10 | allotted | Held by the trunk for another lane's store format (vector-rank-key); this build does not open it. Allotted, renumber at intake (EMBER-format:1505-PST): batch 17 does not ship this number. | rust-engine/vector-rank-key | Defined on that branch. |
| 11 | allotted | Held by the trunk for another lane's store format (refresh-evidence-reads); this build does not open it. Allotted, renumber at intake (EMBER-format:1505-PST): batch 17 does not ship this number. | rust-engine/refresh-evidence-reads (its second head, rust-engine/refresh-evidence-reads-h2, sets format 11) | Defined on that branch. |
| 12 | shipped | The keyed lookups gain the updated-order entry (`keyed_index::UPDATED`, [keyed-index.md](keyed-index.md)), so `listPages` sorted by `updated_at` reads only the pages it returns. Store format 12 is the trunk's allotment (formats 10 and 11 belong to other lanes, and this build does not open them). | rust-engine/keyed-lookups-2 | On open, in one write transaction (`keyed_index::rebuild` in `upgrade_format`, run for every brain below `keyed_index::REBUILT_AT_FORMAT`, which is 12, so a later format's upgrade does not rebuild the entries again): every `~k` record is deleted and the entries the stored records derive are written. A format-9 build refuses a format-12 brain as newer; going back means a re-seed. |
| 13 | shipped | A page write keeps one pending record per document it changed (`R 0x07 page_id chunk_index`, `R 0x08 page_id`, with a pending count at `R 0x09`) instead of rewriting a few hundred keyword postings spread over the record file; every 64th pending record makes the write that adds it fold all of them into the postings (`keyword/pending.rs`). A write that removes a term, or leaves a document with more than 512 postings, writes the postings at once instead. Every keyword read applies the pending records, so results are unchanged. Store format 13 is the trunk's allotment. | rust-engine/lean-keyword-writes | Nothing to convert: a brain at format 8, 9 or 12 has no pending record, so the step writes no record (a format-8 or 9 brain gets its keyed entries rebuilt first, in the same transaction, as row 12 says; a format-12 brain keeps its keyed entries as they are). A build that stops at format 12 refuses a format-13 brain as newer, because it would read the postings without the pending records; going back means a re-seed. |
| 14 | shipped | The legacy word postings under `T` are gone: chunk writes no longer keep one record per distinct word, and the addon's `searchKeyword` answers as `searchKeywordArm` over the live keyword index (`search.rs`, `legacy_postings.rs`). Store format 14 is the trunk's allotment; the trunk may renumber it at merge by landing order, by changing `FORMAT_VERSION` and `legacy_postings::DROPPED_AT_FORMAT` together. | rust-engine/drop-legacy-word-index | On open, in one write transaction (`legacy_postings::delete_all` in `upgrade_format`, after every earlier step, only for a brain older than format 14, `legacy_postings::DROPPED_AT_FORMAT`, so a later format's upgrade does not run it again): every `T` record is deleted. A format-13 brain keeps its pending keyword records (under `R`, not `T`) and every other record as it was. A build that stops at format 13 refuses a format-14 brain as newer; going back means a re-seed. |
| 15 | allotted | Held by the trunk for lane 13 (W6) core-edit notices; this build does not open it. Allotted, renumber at intake (EMBER-format:1505-PST): batch 17 does not ship this number. | rust-engine/core-edit-notices-rust (lane 13, W6) | Defined on that branch. |
| 16 | allotted | Held by the trunk for the multi-user commit log; this build does not open it. Allotted, renumber at intake (EMBER-format:1505-PST): batch 17 does not ship this number. | rust-engine/mu-commit-log-format16 | Defined on that branch. |
| 17 | allotted | Held by the trunk for the extract_atoms page and transcript ledgers; this build does not open it. | rust-engine/extract-atoms-state | Defined on that branch. |
| 18 | allotted | Claimed by two other lanes' branches: the multi-user commit log and the page generation index; this build does not open it. | rust-engine/multiuser (commit log, opt-in) and rust-engine/refresh-evidence-reads-h2 (page generation) | Defined on those branches. |
| 19 | seeded-older | Superseded as the seeded number by 26 (format 25): this build opens a store at 19 only to upgrade it, in one exclusive write transaction, to 26, after the native steps from 20 to 25 run on its records (`format::OLDER_SEEDED_FORMATS`). Before that: A store the seed wrote (it holds a seed manifest) is written at 19, apart from the native line (`FORMAT_VERSION`, 20 today). The records are those of the native format; the number is the change. Seeded shadow stores only; a native build never lists 19. A build without the seeded number reads a native-numbered shadow store without the row marks the seed writes with the owner-only mirror (`owner_only_mirror`), so it would show private rows as public; at 19 that build refuses the store (`format_unknown`) instead. | vorflux/privport-dec4-followup (the unpushed claim the trunk held 19 for), first as vorflux/privport-fu-format, the commit "An older gbrain build refuses a shadow store this build seeded, instead of reading it without its privacy marks" | On the next writable open: a store that holds a seed manifest and sits at an older native format is upgraded to `FORMAT_VERSION` and moved to 19 in the upgrade's one write transaction, so no commit leaves it at the native number; one already at `FORMAT_VERSION` moves in its own write transaction (`seed::mark_seeded_at_open`), except an open with `keep_seed_format`, which the seed uses to resume a partial store and which leaves that number until the seed's first write; the seed's own writes (`seed::claim`, `seed_owner_only_held`, `import_rows`) write 19 directly, and so do the follow writers (`replace_relation_rows`, `replace_interval`, and an apply of a follow batch). A native brain with no manifest stays on the native line. Only the number moves, so no record is rewritten. A build that knows `[1, …, 7]` refuses a 19 brain as newer and changes no byte, and so does a build of the native line at 20, which does not list 19; a reseed rebuilds the store. |
| 20 | shipped | On a store with one writer, each write that stages keyword postings moves a budgeted slice of the pending records into the postings (`keyword/prefold.rs`), so no save folds every pending record at once. A pending document's posting keys may then hold terms its forward record does not list; every keyword read still takes the pending record, so results are unchanged, and whatever replaces or drops a pending record first deletes those keys (`pending::clear_prefolded`). The walk's position is a record of its own (`R 0x0A`), written in the step's commit, so a process per save goes on where the last one stopped. A statement of an explicit transaction stages and steps the same way, and a rollback takes the step and its position back with it. Store format 20 is the next free number above the census maximum when this change was pushed (19 was held for stores that were not pushed yet and is now the `seeded` row above); the trunk may renumber it at merge by landing order, by changing `FORMAT_VERSION`. | vorflux/rust-fold-prefold, the commit "Saves no longer stall when keyword records fold" | Nothing to convert: a format-14 brain has no pre-folded key, so the step writes only the format record, and every other record stays byte for byte. A build that stops at format 14 refuses a format-20 brain as newer, because its next edit of a partly pre-folded document would leave a dropped term's key behind; going back means a re-seed. |
| 21 | allotted | Claimed by a held branch that is not on the trunk and not in parts 5 to 9; this build does not open it (EMBER-mf2-format-A1B1:2325-PST). | held branch (trunk allotment) | Defined on that branch. |
| 22 | allotted | Claimed by a held branch that is not on the trunk and not in parts 5 to 9; this build does not open it (EMBER-mf2-format-A1B1:2325-PST). | held branch (trunk allotment) | Defined on that branch. |
| 23 | allotted | Unclaimed, skipped by the trunk so that no claim can collide with it; this build does not open it (EMBER-mf2-format-A1B1:2325-PST). | none (skipped by the trunk) | None. |
| 24 | allotted | Claimed by a held branch that is not on the trunk and not in parts 5 to 9; this build does not open it (EMBER-mf2-format-A1B1:2325-PST). | held branch (trunk allotment) | Defined on that branch. |
| 25 | shipped | The keyed lookups gain the segment-text entries (`keyed_index::SEGMENT_NAMED` `0x0A`: source, NUL, text sha256, manifest key; `keyed_index::SEGMENT_RECORDED` `0x0B`: source, NUL, text sha256, staging id; [keyed-index.md](keyed-index.md)), derived from each segmented-body manifest row and each text a body staging recorded. A page purge's claim sweep, segment-text delete and receipt text probes, and the retention purge, look up the texts they test instead of reading every manifest row and staging of the store once per statement (MF-2, page-body purge memory). Store format 25 is the trunk's allotment (formats 21 to 24 are skipped). | vorflux/mf2-purge-memory | On open, in one write transaction (`keyed_index::build_segment_refs`): every manifest row and recorded text derives its entry; nothing else is rewritten. A build that stops at 20 refuses a 25 brain, because its writes would leave a manifest row without its entry and a purge of this build would then delete a text a page still names. A store at the older seeded number 19 takes the same step and moves to 26. |
| 26 | seeded | A store the seed wrote (it holds a seed manifest) is written at 26, apart from the native line (`FORMAT_VERSION`, 25 today). The records are those of the native format; the number is the change. Seeded shadow stores only; never add 26 to a native `FORMAT_VERSIONS` list. A build that knows only 19 (the format-20 line) refuses a 26 store, so it never writes a segmented-body record there without its segment-text entry. | vorflux/mf2-purge-memory | From 19, on the next writable open, in one exclusive write transaction: the native steps from 20 to 25 run on the store's records and the number moves to 26 (`upgrade_format_to` in `lib.rs`). From a native number, as 19 was reached: the native upgrade, then the move to 26 in the same transaction (`seed::set_seeded_format_if_seeded`). |

## Older builds

An older build never changes a brain at a number it does not list. `Store::open` refuses it before anything is
written, with `format_unknown` and this message:

```
this brain has store format {v}, newer than the formats this build opens ([…]); nothing was changed
```

`[…]` is the opening build's `FORMAT_VERSIONS`. Only a number below its oldest known one reads "older"; any other number it does not list reads "newer", including one inside the list's span (10, 11 and 15 to 18 for this build). The TypeScript engine maps the refusal to
`rust_store_unreadable` with `reason: format_unknown` (`src/core/rust-engine/store-errors.ts`), whose
hint is "For a newer format, upgrade gbrain". The brain stays as the newer build left it, so
upgrading gbrain again opens it with nothing lost.

`FORMAT` is read first, so the record file is not opened at all. When `FORMAT` is missing, the format
record decides: this build reads it through a read-only open of `records.redb` (`redb_kv::peek`),
which takes no write lock, runs no recovery and commits nothing. A build at format 2 or older opens
the file for writing instead. It still refuses before any record is written, but closing the file
commits redb's allocator state, so the header bytes of `records.redb` change while every record stays
the same. A record file that needs crash recovery cannot be read read-only; it is opened normally,
recovered and then refused.

To go back to an older build, import the original Markdown into a brain that build opens. `gbrain export --dir <dir>`
does not work on a Rust brain on this landing: the CLI export path runs inside `engine.transaction` and calls
`executeRaw` on the transaction (`src/commands/export.ts`), and the Rust BrainEngine serves neither
(`src/core/rust-engine/store-members/transactions.ts` exports no member), so both refuse with
`engine_capability_missing`. Data that exists only in the Rust brain is not recovered by importing the original
Markdown.

An older build at the same format can open a brain that holds keys it does not know, and ignores
them. Known case: the re-derive queue (`needs_rederive`, keys `h 0x0C`, `generations/needs_rederive.rs`)
came in without a format bump. An older build at the same format ignores its marks: it shows the rows a
purge marked, and it corrupts nothing. The next store-format bump must make an older build refuse a
store that holds `h 0x0C` marks. Owner: lane 4, until another lane takes the next format bump.

Second known case: the owner's allow rules (`trust_allow_rules`, keys `t 0x0f` and `t 0x10`, `trust/allow_rules.rs`)
came in at format 8 without a bump. A format-8 build without the family ignores those keys: it applies no allow rule,
so its write gate screens stricter, never looser, and `trust allow list` shows nothing. No scan in this build raises
`store_corrupt` on them (`tests/allow_rules_older_build.rs`: the copy check with and without its manifest, the keyword
index check, the snapshot copy, the read-only open, the keyspace catalog, the shadow follow's digest reads and the
neighbouring trust reads). The next store-format bump must make an older build refuse a store that holds `t 0x0f`
records. Owner: lane 4, until another lane takes the next format bump.

Pinned by `older_build_tests` in `crates/gbrain-store/src/lib.rs`: a format-3 brain opened by a build
that knows `[1, 2]`, and the next format against every build from format 1 on, with and without
`FORMAT`, compare every file byte for byte before and after the refused open.

A rollback to an older build therefore refuses only the shadow stores this build seeded (format 26), and a build of the format-20 line also refuses every
brain this build opened (format 25, seeded 26).
The older build's `gbrain engine shadow reseed` and `seed --reseed` cannot retire such a store: they open
it to hold its lock while they move it, and the open is refused (`store_unreadable`). Going back instead
takes these steps, in order: `gbrain engine shadow stop`; install the older build; move `store/` and
`seed.json` out of `~/.gbrain/shadow/<brain>/` (`$GBRAIN_HOME/.gbrain/shadow/<brain>/` when `GBRAIN_HOME` is set) by hand (keep them: this build opens them again);
then, on the older build, `gbrain engine shadow seed` and `gbrain engine shadow start`. The older
build seeds a new store at its own native format. This change leaves native brains on the native line
(`FORMAT_VERSION`). A build that opened a seeded store left at a native number would read it without its
row marks, which is what the seeded number prevents. Pinned by `seed::older_build_tests` (a build that knows `[1, …, 7]`,
and one that knows the native line `[1, …, 9, 12, 13, 14, 20]`, refuses a seeded store, with and without
`FORMAT`, every byte unchanged) and `seed::format_tests`. The shadow eval gates file records
`engine_format_version`, which `src/shadow/eval-gates.ts` compares with the store's `FORMAT`: a gates
file recorded at a native number for a seeded store fails closed with `eval_gates_format_mismatch` until it is
regenerated at the seeded number.

There is no downgrade: an older build cannot open a newer brain. `gbrain export` does not run on a
Rust brain yet (it needs `executeRaw`), so the only way back today is to import the original Markdown
into a brain the older build opens, which loses what exists only in the Rust brain. The design keeps
this open until `rust` can be selected (`docs/designs/RUST_ENGINE.md`, "Open before `rust` can be
selected").
