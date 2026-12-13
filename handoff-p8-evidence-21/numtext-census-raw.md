# number_text persistence census (83a204e449 vs 0faf9e948c)

Scope: rust/crates/gbrain-store/src and rust/crates/gbrain-napi/src. Read-only. Nothing was built or run (no cargo). Line numbers are for 83a204e449.

## TL;DR

- `number_text` only reaches disk through `Exact` serialization (`jsonb/plain.rs:108-118`, `ser_exact`), and only when `Exact::kept()` is `Some`. The text written is `overlay()`'s fallback `number_text(n)` (`jsonb_exact.rs:89`) for any number whose kept digits were dropped or changed.
- The one persisted derivation of `number_text` output is the frontmatter-id keyed entry `0x06` (`keyed_index.rs:228-229`). Its key bytes are `h(source, field_text("id"))`.
- `FORMAT_VERSION` (25), the keyed-index markers (`REBUILT_AT_FORMAT` 12, `SEGMENT_REFS_AT_FORMAT` 25) and the on-disk layout are unchanged (`format.rs:87`, `keyed_index.rs:509,515`). `git diff --name-only` has no format or keyed file.
- No store-open path, doctor/verify check or user command compares or rebuilds the 0x06 entries. A stale entry is never flagged and never removed (details in the notes).
- Practical effect: an old build's ".13" text for a tie number stays on disk. Reads of it keep ".13", so a `findDuplicatePage` by frontmatter id `100000000000000.12` (the JS/Postgres text) can miss it. Nothing in the store repairs this.
- The on-disk ".13" depends on which writer produced the text. Whether serde's own float writer (zmij) prints ".12" or ".13" for this double is UNVERIFIED (see note 1).

## Persisted sites

| # | Site (file:line) | What is written, and under which key/record | Derived from number_text? |
|---|---|---|---|
| P1 | `jsonb/plain.rs:108-118` `ser_exact` (the `Serialize` of `Exact`, `jsonb_exact.rs:418-425`) | The kept jsonb text (`kept.text()`) inside every record that has an `Exact` field. The record is then serialized with `serde_json::to_vec` by `put_json` (`lib.rs:625-626`) or a direct `tx.put(..., serde_json::to_vec(...))`. | Yes, when `kept()` is `Some`: its number text comes from `overlay` (P2). When `kept()` is `None`, the plain serde path runs and `number_text` is not used. |
| P2 | `jsonb_exact.rs:84-90` `overlay` (fallback at line 89 `Jsonb::Number(number_text(n))`) | The number text for each number in a record that carries kept text, when that number's kept text does not match the value (`same_number`, `jsonb_exact.rs:121`). This happens after a value change (`set`, `set_field`, `remove`) or when kept text is missing for that number. | Yes. This is the main path where `number_text` output is persisted. |
| P3 | `keyed_index.rs:228-229` `page_entries`: `hashed_entry(FRONTMATTER_ID, [source_id, fm_id], id)` where `fm_id = page.frontmatter.field_text("id")` | Key bytes `~k 0x06 h(source, fm_id) page_id` (value empty). Written by `KeyedWriter::flush` (`keyed_index.rs:361-390`, `inner.put(key, &[])` at line 387) after `KeyedWriter::put` tracks it (`keyed_index.rs:410-413`) and by `rebuild` (`keyed_index.rs:588-596`). | Yes. `field_text` (`jsonb_exact.rs:315-325`) uses kept text when present, else `fm_text` → `jsonb_text` → `number_text` (`cli_reads/pg_text.rs:81-82` → `jsonb.rs:153`). |
| P4 | `jsonb_exact.rs:232-243` `with_text`: decides whether raw text is kept (`may_lose_digits` at line 233, and `value.overlay(kept).text() != reread(value)` at line 238-240) | The kept raw text (Postgres/JS text, not `number_text` output) is stored in `Exact.text`, and then persisted through P1. | Indirectly. The keep decision uses `number_text` in `may_lose_digits` (`jsonb_exact.rs:350`) and `reread` → `render` (`jsonb_exact.rs:145-149`). |
| P5 | Record types with `Exact` fields, persisted with `put_json`/`tx.put`: `pages.rs:141` `PageRecord.frontmatter` (written by `write_page`, `pages.rs:675`, and `put_page_in`, `pages.rs:1292`); `pages.rs:473` `VersionRecord.frontmatter` (`put_json` at `pages.rs:2380, 2645, 3067`); `sources.rs:37` `SourceRecord.config` (`put_json`, `sources.rs:257, 398, 418, 443`); `raw_files.rs:107,133` `data`/`metadata` (`put_file`, `raw_files.rs:275`); `trust/proposals.rs:118-119` `before_state`/`after_state` (`put_record`, `trust/proposals.rs:311-312`); `facts/loops.rs:65` `evidence` (`put_json`, `facts/loops.rs:230, 406, 454, 604`); `jobs/access_tokens.rs:59` `permissions` (`put_json`, `jobs/access_tokens.rs:196`); `code_edges.rs:113` `edge_metadata` (`put_json`, `code_edges.rs:343, 677`); `generations.rs:192,1659` `preimage` (`ItemRecord`, written through `put_json`/`tx.put`); `eval_capture/calibration_profiles.rs:77` `domain_scorecards` (write call not located, UNVERIFIED). | Same as P1/P2 for any record that keeps text. |
| P6 | `page_ops.rs:800-820` `find_duplicate_in` re-check `p.frontmatter.field_text("id")` | Not persisted. It decides which page a write-time or read-time duplicate check returns, so it is listed for its effect (see note 3). | Yes (via `field_text`). |

Not persisted, read-only (listed as the brief asked):
- `jsonb::pg_jsonb_text`, `jsonb::jsonb_map_text`, `write_jsonb` (`jsonb.rs:106-148`) feed only `cli_reads::pg_text` callers. Persisted ones among them: none found (see below).
- `cli_reads/pg_text.rs:69-82` (`jsonb_text`, `jsonb_map_text`, `number_text`, `fm_text`): read callers.
- `Exact::pg_text` (`jsonb_exact.rs:251-253`) and `Exact::render` (`jsonb_exact.rs:45-64`): used for matching and sizes in `facts/purge_plan.rs:318,423`, `facts/purge_probe.rs:45`, `facts/purge_claim_probe.rs:73`, `purge_version_bodies.rs:110`, `cli_reads/export.rs:243`, `persistence/worktrees/release.rs:413`, `generations.rs:1330,1797`, `eval_harness_catalog.rs:540-551,644`. None of them write the text.
- `persistence.rs:494-497` `text_bytes` and `compacted_receipt_bytes` (`persistence.rs:504-512`): a byte count in a read-only admission report.
- `jobs/subagent.rs:678` byte count, read only.
- `persistence/op_checkpoint.rs:101`: returned to the caller.
- `dream_config.rs:156`: `tx.put(key, jsonb_text(window))`. This is a persisted write, but `window` holds only strings (`dream_config.rs:140-150`), so `number_text` is never reached. Not affected.
- `trust/stamp.rs:219-224` and `same_jsonb`/`PartialEq` on `Exact` (`jsonb_exact.rs:391,401`): comparisons. They decide whether a content change happens, which can then persist, but do not write the text.
- `pages::content_hash` (`pages.rs:610-642`): `serde_json::to_vec`, not affected (as the brief states).
- `secret_store.rs:452,1212`: `serde_json::to_string`, not affected.
- `timeline_queries.rs:347-366` `write_jsonb`: its own number arm is `other.to_string()` (serde), not `number_text`. Not affected.
- `js_number::js_number_text` (ryu/serde): not affected, as the brief states.

gbrain-napi: `rust/crates/gbrain-napi/src` has no `number_text`, `jsonb_text`, `Exact` or `jsonb_exact` reference. The napi diff in 83a204e449 only switches `required` to `required_object` (`store_binding.rs`, `families/sources.rs`, `boundary_props.rs`). Nothing persisted in napi.

## Answers per persisted site

(i) Does a store written before 83a204e449 keep ".13" on disk for a tie number?
- Yes, only where the old `number_text` output was written. That is the P2 fallback (kept text present, the tie number's kept digits dropped or changed, e.g. a `set`/`set_field`/`remove` on a record that keeps other digits), and the P3 key derived from `field_text` when no kept text exists (see note 2).
- A record serialized with no kept text (`kept()` is `None`) goes through plain serde (zmij). Whether that prints ".12" or ".13" is UNVERIFIED (note 1). If it prints ".12", the old build's plain writes already store ".12", and only P2 writes ".13".
- Nothing rewrites old records at open (format unchanged, `lib.rs:1499-1507` rebuilds only below format 12/25).

(ii) Reopen, later write, rebuild, stale entry, and user-visible effect:
- Reopen: a stored ".13" is re-read by `with_text` (`jsonb_exact.rs:232-243`). `may_lose_digits` is true under the new `number_text` (".12" ≠ ".13"), and the kept text ".13" is kept while `overlay(kept)` (".13") differs from `reread` (serde text, then `number_text`). So ".13" survives reopen as kept text (under the zmij ".12" reading; see note 1 for the other branch).
- Later write of the same record: `KeyedWriter::track` (`keyed_index.rs:339-353`, called from `put`/`delete` at 410 and 416) derives `before` from the stored record with the current code and `after` from the new value. An unchanged id gives `before == after`, so the stale `0x06` entry is not touched. A write that re-sets `id` changes the entry: `before` (current code) and `after` differ, so the old key is deleted and the new one put (`keyed_index.rs:361-390`).
- Rebuild: only the format upgrade calls `keyed_index::rebuild` (`lib.rs:1499-1500`), and only below format 12. A store at format 25 is never rebuilt (`REBUILT_AT_FORMAT` is 12, `keyed_index.rs:509`). The rebuild itself would re-derive with the new code, but nothing triggers it.
- Stale entry: a `0x06` entry keyed on ".13" stays. A lookup `findDuplicatePage(frontmatterId: "100000000000000.12")` (the JS/Postgres text) does not find the page: `duplicate_candidates` (`keyed_index.rs:769-792`) seeks only `h(source, ".12")`, so the candidate is never read. Conversely, a lookup by ".13" finds it as a candidate, but `find_duplicate_in` (`page_ops.rs:805-813`) compares `field_text("id")` which is ".13" and matches. The user-visible effect is a missed duplicate read, and a shadow/parity difference against Postgres/PGLite (which prints ".12"; the parity test `test/engine-parity/part8-rawvalue-final-red.test.ts:106-112` pins that for new writes).
- Records whose key is derived from zmij text only (no `number_text` involved, non-tie) are unaffected.

(iii) On-disk format or epoch marker change in 83a204e449?
- No. `git diff 0faf9e948c 83a204e449 --name-only` lists no `format.rs` or `keyed_index.rs`. `FORMAT_VERSION` is 25 at both commits (`format.rs:87`). `REBUILT_AT_FORMAT` (`keyed_index.rs:509`) and `SEGMENT_REFS_AT_FORMAT` (`keyed_index.rs:515`) are unchanged. The diff stat touches only `jsonb.rs`, `jsonb/plain.rs`, `jsonb_exact.rs`, `pages.rs`, `seed/decode.rs`, `write_trust.rs`, and napi files.

## Notes

1. zmij vs ".13" (UNVERIFIED). serde_json 1.0.157 formats f64 with `zmij` (`serde_json/src/ser.rs:1695,1720`; the registry copy is zmij-1.0.23). zmij's tie code has a special case, "Round 2.5 to 2" (`zmij/src/lib.rs:1449,1496`), which suggests it prints ".12" for this exact tie. I could not run it (no cargo), so this is not verified. The two branches:
   - If zmij prints ".12": plain serde writes ".12", old `number_text` writes ".13" only through P2/P3, and reopen keeps ".13" as kept text (note (ii)).
   - If zmij prints ".13": `serde_spelling` (`jsonb_exact.rs:184-188`, used by `without_serde_numbers` at line 195) treats the stored ".13" as serde's own spelling, so the kept text is dropped on read, and the next read prints the new `number_text` form (".12"). Then the old ".13" is rewritten on read-and-write paths, and the stale index entry (P3) is the only lasting difference.
   Either way the pinned tie test (`jsonb.rs:317-327`) covers `number_text` only, not serde's output.
2. Missing "old key on zmij text" case. A record written by old serde (zmij ".12", kept absent) has its `0x06` key derived by old `field_text` → `number_text` = ".13". The new build derives ".12" for the same record (kept absent, `may_lose_digits` false). Since `before` and `after` both use the new code, the ".13" entry is never removed and the ".12" entry is never added by a write that keeps the id (`keyed_index.rs:361-390`). Lookups by ".12" miss. This branch needs the old build to have keyed the record with ".13", i.e. kept absent in the old build. Its exact reachability is UNVERIFIED.
3. Duplicate read path. `findDuplicatePage(s)` (`page_ops.rs:1062-1094`) gets its candidates from `duplicate_candidates` (`keyed_index.rs:769-792`), then filters with `find_duplicate_in` (`page_ops.rs:800-820`). Both sides use `field_text`, and the query side is a caller string. So a mismatch between stored ".13" and query ".12" is a miss, not a wrong answer.
4. Store-open and doctor checks. `expected_entries` is `#[cfg(test)]` (`keyed_index.rs:450-451`). No runtime caller: `verify.rs`, `cli_reads/doctor*.rs` and napi have no reference to `stored_entries` or `expected_entries`. The tests that compare them are in `keyed_index/tests.rs` and `page_body/purge_sweep/tests/upgrade.rs`. So no open or doctor check flags a stale `0x06` entry (UNVERIFIED for the TS CLI, which I did not inspect).
5. Rebuild command. In gbrain-store, `keyword_index_rebuild` (`lib.rs:1086-1092`) resets only the keyword index. No user-facing command rebuilds the keyed index. The only rebuild is the format-upgrade path (`lib.rs:1499-1505`). The TS CLI was not inspected (UNVERIFIED).
6. The pre-change `number_text` (0faf9e948c `jsonb.rs:153-166`) was `format!("{f}")` with no tie rule. So the old form was Rust `Display` ".13" (per the new test comment, `jsonb.rs:313-315`).

## Open items (not verified)
- zmij's output for this exact double (note 1).
- Whether any real write path reaches P2/P3 with a kept-text record that has a tie id (reachability of note 2).
- TS CLI rebuild commands and doctor checks outside the Rust crates.
- `calibration_profiles.rs:77` `domain_scorecards` write call site.
