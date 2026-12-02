# The brain store: Store formats

Part of the store contract in [rust/README.md](../../README.md) ("The brain store"): the rules there apply to every method here.

A brain's store format is the number in `FORMAT` and in the format record inside `records.redb`
(`format_version`). A build opens the formats in `FORMAT_VERSIONS` (`addon.formatVersions`): the native
line `1..=FORMAT_VERSION`, then the one number `SEEDED_FORMAT_VERSION` (19), which only a shadow store
(a store that holds a seed manifest) carries (`crates/gbrain-store/src/format.rs`). A brain at an older
native format is upgraded to `FORMAT_VERSION` when it opens, every step in one write transaction
(`upgrade_format` in `crates/gbrain-store/src/lib.rs`); a brain at a number this build does not list is
refused.

A store the seed writes is moved to 19 in the transaction that writes its seed manifest or its
owner-only hold (`seed::claim`, `seed_owner_only_held`, `import_rows`), so a reseed into a new store
writes 19 too. A store that holds a manifest and sits at 7 (the previous build seeded it) is moved to 19
by this build's next writable open (`seed::mark_seeded_at_open`), unless the caller opens with
`OpenOptions::keep_seed_format` (the shadow seed does, when it may resume a partial store): that open
leaves the number alone, and the seed's first write (`seed::claim`, a follow writer, `replace_interval`)
moves it to 19. A read-only open writes nothing and reads the store as it is. A store at a native format below 7 that holds a manifest (the v0.60.766.0
addon's shape) is upgraded to 7 first, then moved to 19. A seed call inside a transaction publishes the number (`FORMAT` and the open handle) when the transaction commits, and not
before; publishing runs one call at a time, and if `FORMAT` is missing from the directory of an open store the call fails
with `store_io` and the handle stays at 7 until the next open rebuilds the file; a rollback leaves both at the native number. A restore of a backup of such a store at 7 compares the archived number with the one it verified before its own open, so the
restored store ends at 19 and the restore still succeeds. A native brain without a manifest never moves to
19. Follow, digest and drill copies keep the number the store has.

## The registry

Every format number is claimed here before any branch writes it. A branch that needs a new native format
adds a `reserved` row with the next free number, then turns it into `shipped` in the commit that sets
`FORMAT_VERSION` to it. Two branches cannot both take a number: the second one's row collides with
the first one's in review, and `tests/format_registry.rs` fails CI when `FORMAT_VERSION` is not the
last shipped row, when a native number repeats or skips, when a reserved row is not above it, when the
`seeded` row is not exactly `SEEDED_FORMAT_VERSION`, or when the native line reaches the seeded number.
The `seeded` row is the one number that sits apart from the native line: native bumps go 8, 9, … and
never take 19.

| Format | Status | Change | Branch and commit | Upgrade from the previous format |
|---|---|---|---|---|
| 1 | shipped | The first store: the chunk statistics and the unfinished-request counters are one JSON record each. | rust-engine/main, 6e605ac901 ("Rust engine: a brain can be opened, closed and refused a second time") | None: a new brain starts here. |
| 2 | shipped | Each counter is its own record, so concurrent writers do not conflict on one shared record. | concurrency-proto-2, 9ebbbd5570 ("A brain upgrades its counter records to format 2 when it opens"), merged into rust-engine/main by 6ce6c835b7 | On open, in one write transaction: the `chunk_stats` and `journal_counters` records are added to the per-counter records and deleted. |
| 3 | shipped | Projection jobs are a 26-byte binary record instead of JSON, and the commit sequence moves from `\0seq` to `M\0seq`, beside the id counters. | rust-engine/projection-coalesce, f610e8a386 | On open, in one write transaction (`compact_format_2_jobs`): every queued projection job is rewritten in the compact form. The old sequence key is read until the first commit, which moves it in the same transaction. |
| 4 | shipped | The store keeps keyword postings (`R`, `keyword/index.rs`) and every write keeps them in step, so the keyword members read postings instead of scanning every page. A fresh brain starts with a complete, empty index. | rust-engine/keyword-index, the commit "Rust brains upgrade to store format 4 and build their keyword index in the background" (plan: rust-engine/keyword-index-plan, docs/plans/rust-keyword-index.md, D6a) | On open, in one write transaction (`keyword::reset_index` in `upgrade_format`): every `R` record is deleted and an incomplete index state with cursor 0 is written. A background build then fills the postings 256 pages per transaction (`keyword/index_build.rs`) and marks the index complete; until then the members scan. Closing the brain stops the build, and the next open resumes it from the cursor. |
| 5 | shipped | A take record carries its `trust_tier` and `write_origin` (`trust/row_trust.rs`), stamped by every takes writer (`takes::store_take`) as PGLite's `trust_tier_stamp` trigger stamps them, so the fence guard's held-row read (`listHeldRows`) serves takes. | rust-engine/take-tiers-format5, the commit "Rust brains move to store format 5, so an older build cannot rewrite a take without its trust tier"; the take stamp is rust-engine/row-trust-facts-takes (b87e43aeb2), served by rust-engine/take-tiers | On open: nothing is rewritten. A take stored before the tier has no trust field and reads `unknown`, the column default (as the Postgres `trust_tiers` migration's `DEFAULT 'unknown'`). The step only moves the format number, so a build without the field refuses the brain instead of rewriting a take without its tier. The keyword index of a format-4 brain stays as it is (`keyword::reset_index` runs only from format 3 or older). |
| 6 | shipped | The records are this build's shapes. The v0.60.766.0 Rust addon (the copy released on master, used by `gbrain engine shadow seed`) also stamped format 5 but kept page purge tombstones at `F 0x0C source \0 hash` (no trailing NUL), derived generations inline at `F 0x0E id`, and oauth clients without `created_at`; this build read those as missing tombstones, an empty `listUnwithdrawnFacts` and a `store_corrupt` error. Format 6 tells the two apart. | rust-engine/shadow-seed-compat, the commit "Shadow stores written by v0.60.766.0's seed are read correctly or refused with a re-seed message" | On open, in one write transaction (`seed/format_5.rs`, run for every brain below 6): an old tombstone key gets its trailing NUL; each `F 0x0E` generation is stored again in the `h` ledger through the seed's own writers and deleted; a client record without `created_at` is stored again as the seed stores a client (epoch `created_at`, column defaults). The result is the records this build's seed writes for the same rows (`seed/v0_60_766_tests.rs`, fixture `tests/fixtures/shadow_seed_v0_60_766`). A record that cannot be carried over (its source is gone, an item action Postgres would refuse, a key in both shapes) refuses the open with `shadow_reseed_required`, the record and the re-seed steps, and nothing changes. A disk or storage failure during the step (`store_io`, `store_corrupt`) is reported with its own code, not as `shadow_reseed_required`, and nothing changes. A brain this build wrote at format 5 has none of the old records, so for it only the number moves. The v0.60.766.0 addon refuses a format-6 brain as newer. |
| 7 | shipped | Take purges and loop mutes have their own key prefixes. Formats 6 and older kept both under `F 0x10` (`facts/take_purges.rs` and `facts/loops/mutes.rs`), so every take purge read scanned the mutes (a mute made the source report a take purge, and `listRecentPurgeRequests` failed with a corrupt-record error). Format 7 keeps take purges at `F 0x10` and puts loop mutes at `F 0x11`. | vorflux/store-key-0x10-split (from rust-engine/shadow-seed-compat, f08aa4ab40), the commit "Rust store: take purges and loop mutes no longer share a key prefix" | On open, in one write transaction (`facts/key_split.rs`, run for every brain below 7): every record under `F 0x10` is classified by its key and its value (a take purge has a trailing NUL and `purged_at_us`; a mute has `id`, `created_at_us` and a kind of `sender` or `thread`) and each mute is moved to `F 0x11`. A record that is neither, whose key and value disagree, or a mute whose new key is taken refuses the open with `shadow_reseed_required`, naming the record key and the re-seed steps, and nothing changes. A disk or storage failure during the step (`store_io`, `store_corrupt`) is reported with its own code, not as `shadow_reseed_required`, and nothing changes. A brain with no mute changes nothing but the number. A build that keeps both kinds at `F 0x10` refuses a format-7 brain as newer. |
| 19 | seeded | A store the seed wrote (it holds a seed manifest) is written at 19, apart from the native line, which stays at 7. The records are the same as format 7; the number is the change. An older build reads a format-7 shadow store without the row marks the seed writes with the owner-only mirror (`owner_only_mirror`), so it would show private rows as public; at 19 that build refuses the store (`format_unknown`) instead. | vorflux/privport-fu-format, the commit "An older gbrain build refuses a shadow store this build seeded, instead of reading it without its privacy marks" | On the next writable open, in one write transaction (`seed::mark_seeded_at_open`): a store that holds a seed manifest and sits at 7 moves to 19 (below 7, it upgrades to 7 first), except an open with `keep_seed_format`, which the seed uses to resume a partial store and which leaves the number until the seed's first write; the seed's own writes (`seed::claim`, `seed_owner_only_held`, `import_rows`) write 19 directly, and so do the follow writers (`replace_relation_rows`, `replace_interval`, and an apply of a follow batch). A native brain with no manifest stays at 7. Only the number moves, so no record is rewritten. A build that knows `[1, …, 7]` refuses a 19 brain as newer and changes no byte; a reseed rebuilds the store. A build at `FORMAT_VERSION` 14 (rust-engine/main) refuses it too until it lists 19. |

## Older builds

An older build never changes a brain at a number it does not list. `Store::open` refuses it before anything is
written, with `format_unknown` and this message:

```
this brain has store format {v}, newer than the formats this build opens ([…]); nothing was changed
```

`[…]` is the opening build's `FORMAT_VERSIONS`. A number below its oldest known one reads "older" instead of "newer"; 8 to 18 read "newer" because the list has a gap there. The TypeScript engine maps the refusal to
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

Pinned by `older_build_tests` in `crates/gbrain-store/src/lib.rs`: a format-3 brain opened by a build
that knows `[1, 2]`, and the next format against every build from format 1 on, with and without
`FORMAT`, compare every file byte for byte before and after the refused open.

A rollback to an older build therefore refuses only the shadow stores this build seeded (format 19).
The older build's `gbrain engine shadow reseed` and `seed --reseed` cannot retire such a store: they open
it to hold its lock while they move it, and the open is refused (`store_unreadable`). Going back instead
takes these steps, in order: `gbrain engine shadow stop`; install the older build; move `store/` and
`seed.json` out of `<gbrain home>/shadow/<brain>/` by hand (keep them: this build opens them again);
then, on the older build, `gbrain engine shadow seed` and `gbrain engine shadow start`. The older
build seeds a new store at format 7. Native brains stay at 7 and keep their rollback path. A build at format 7 or
older that opened a store this build left at 7 would read it without its row marks, which is what 19
prevents. Pinned by `seed::older_build_tests` (a build that knows `[1, …, 7]` refuses a seeded store, with
and without `FORMAT`, every byte unchanged) and `seed::format_tests`. The shadow eval gates file records
`engine_format_version`, which `src/shadow/eval-gates.ts` compares with the store's `FORMAT`: a gates
file recorded at 7 for a seeded store fails closed with `eval_gates_format_mismatch` until it is
regenerated at 19.

There is no downgrade: an older build cannot open a newer brain. `gbrain export` does not run on a
Rust brain yet (it needs `executeRaw`), so the only way back today is to import the original Markdown
into a brain the older build opens, which loses what exists only in the Rust brain. The design keeps
this open until `rust` can be selected (`docs/designs/RUST_ENGINE.md`, "Open before `rust` can be
selected").
