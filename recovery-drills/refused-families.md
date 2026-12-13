# Refused backup families at origin/master 5a8279cca5 (report only)

Nothing is built here. This lists, per record family that restore refuses, the test that names it.

Sources: `rust/crates/gbrain-store/src/keys.rs`, `rust/crates/gbrain-store/src/restore.rs`
(`KNOWN_TAGS`, `UNCLASSIFIED_TAGS = b"03~"`, `KNOWN_FAMILIES = [KEYED_INDEX]`), `restore/tests.rs`, and the drill
(`restore-drill.ts`, run at this commit: 151 checks, unexpected 0).

`cargo test -p gbrain-store --lib restore::` at this commit: 33 passed, 0 failed.

## Family coverage

| Family | Defined in keys.rs | Restore refusal text | Store test (restore/tests.rs) | Drill case (CLI backup + restore) |
|---|---|---|---|---|
| guest source, tag `0` | line 128 `GUEST_SOURCE` | `tag 0x30` | `a_brain_holding_a_guest_source_refuses_restore_by_name` | `refuse_guest_source_tag_0` |
| secret store, tag `3` | line 140 `SECRET_STORE` | `tag 0x33` | none | `refuse_secret_store_tag_3` |
| page extraction state, `~e` | line 177 `PAGE_EXTRACTION_STATE` | `tag 0x7e` | none (only synthetic `~` records) | `refuse_page_extraction_state_e` |
| guest mark, `~g` | line 181 `GUEST_MARK` | `tag 0x7e` | `a_keyed_brain_holding_a_guest_mark_still_refuses_restore_by_name` | `refuse_guest_mark_g` |
| guest promotion, `~p` | line 185 `GUEST_PROMOTION` | `tag 0x7e` | none | `refuse_guest_promotion_p` |
| keyed index, `~k` | line 152 `KEYED_INDEX` | accepted (in `KNOWN_FAMILIES`) | `keyed_lookup_entries_are_classified_and_another_family_still_refuses` | not seeded |
| `~a` | does not exist at this commit | - | - | - |

Synthetic cases that also fail closed: `a_record_of_a_kind_this_build_has_not_classified_fails_closed` (`[~, 1]`,
jobs `0x2F`, persistence `0x09`) and the `~z` record in the keyed test.

`~g` is defined at `keys.rs` line 181: family `guest_marks` (`guest_marks.rs`), one record per guest page,
`~g <page id>`.

## Families in keys.rs with no store-level test

1. Secret store, tag `3` (`SECRET_STORE`). Covered by the drill only.
2. Page extraction state, `~e` (`PAGE_EXTRACTION_STATE`). Covered by the drill only.
3. Guest promotion, `~p` (`GUEST_PROMOTION`). Covered by the drill only.

All three refuse today: tag `3` is in `UNCLASSIFIED_TAGS`, and every `~` family outside `KNOWN_FAMILIES` fails closed.
So the gap is a missing pin, not a missing refusal.

`the_known_lists_match_the_key_files` reads only the one-byte `: u8 = ` tags, not the `[u8; 2]` family tags. A new
family still fails closed (it is not in `KNOWN_FAMILIES`), but no test asks that each family is either classified or
pinned by name. No family is present in keys.rs that this table misses.

## Named engine fact (gap 4 of the drill, no fix)

- `BrainEngine.putPage` on the Rust engine writes no chunks. `upsertChunks` alone leaves the page's text projection
  unsealed, so `searchKeyword` and `getChunks` do not serve them (engine.ts doc on `sealChunks`).
- `sealChunks(slug, chunks, { sourceId })` replaces the chunks and seals the projection at the page's current revision.
  After that, `searchKeyword` returns the page.
- In the drill, `sealChunks` called right after `putPage` and before `addTag`, `addLink`, `addTimelineEntry`,
  `setConfig`, `putRawData`, `insertFact` and `createVersion` left search empty at backup time. Called after all of
  them, search returned the page. Which of those members makes the seal stale was not isolated.
- A page written with the raw store call `store.brain.putPage` (not the engine member) was found by `searchKeyword`
  with no `sealChunks` call. The two write paths differ here.

## Related named limits (not new)

- Access tokens (jobs `0x2b`) and OAuth clients refuse restore by design: restore keeps refusing a backup that holds
  live sign-in apps. Drill cases `refuse_access_token_jobs_2b` and `refuse_oauth_client_and_local_writer`.
- The `~` families are named only as `tag 0x7e`. A clearer message is a later change.
