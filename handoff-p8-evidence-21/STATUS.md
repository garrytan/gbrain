# EMBER-p8-C1-1-ruling CHECKPOINT evidence

Branch `vorflux/part8-c1` is unchanged at **83a204e449** (tests 0faf9e948c, fix 83a204e449, on r2fix 8c889ddcd7). Nothing was pushed to it. Two test-only commits are held locally on `vorflux/part8-c1-pin` (not pushed):

| Held commit | What | Files |
|---|---|---|
| **8f2d241cf7** | Pin the 8 loud edge cases per engine | `test/engine-parity/part8-rawvalue-final-red-ext.test.ts` +69/-1 |
| **2fdc34b8ec** | Halfway-tie probe for `js_number_text` | `rust/crates/gbrain-store/src/js_number.rs` +22 |

Patch: `held-commits.patch`.

## 1. Reruns on 83a204e449 (`logs/rerun/`, script `c1-rerun.sh`)

| Check | Result | Log |
|---|---|---|
| Addon build from wt-c1 | rc=0, `Compiling gbrain-store v0.0.0 (/var/tmp/p8/wt-c1/...)` | `rerun/build.log` |
| Parity, 45 cases, 3 engines | **35 pass, 10 fail**. Non-Rust errors: 0. | `rerun/parity.log` |
| cargo test -p gbrain-store | **2703 passed, 1 failed, 8 ignored**. Fail: `the_scan_sees_the_kinds_it_exists_to_tell_apart` (key_registry, base red, fixed on batch3 by ed9c27411a) | `rerun/store-all.log` |
| cargo test -p gbrain-napi | 39 passed, 0 failed | `rerun/napi-all.log` |
| check-store-boundaries | ok: 558 files, 8924 imports | `rerun/store-boundaries.log` |
| store-boundary tests | 280 pass, 1 fail (review 14, see 2) | `rerun/store-boundary-tests.log` |
| module-size, function-size, regen-all, typecheck | all rc=0 | `rerun/*.log` |

No new red. Clippy `jobs.rs:1981` is the known base red (fixed on batch3 by 1d6f26df16).

## 2. review 14

`test/rust-engine-store-boundaries.test.ts:1024-1036` compares the totals in `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md:90` (680 pairs, 8,912 sites) with `check-store-boundaries.mjs --edges`.

| Commit | Pairs / sites | review 14 |
|---|---|---|
| 61c3dabfd3 | 680 / 8912 (matches doc) | GREEN 281/0 (`logs/c1-rerun-sb-61c3dabfd3.log`) |
| 8c889ddcd7 (r2fix) | 680 / 8923 | RED 280/1 (`logs/c1-rerun-sb-8c889ddcd7.log`) |
| 83a204e449 | 680 / 8924 | RED 280/1 (`logs/rerun/store-boundary-tests.log`) |

Same design-doc-total base red. C1 adds one site: `core jsonb -> pages pages` goes 6 -> 7, from the test-only `pages::PageInput` import in the new jsonb.rs test. Fix at the join: regenerate the doc totals.

## A. Edge inputs: loud or silent (`probes/zz-c1-edge-probe.test.ts`, `logs/c1-edge-probe.log`, 10 pass)

| Case (putPage/getPage and segmented shell) | Rust | PGLite / Postgres |
|---|---|---|
| NaN, Infinity, -Infinity | LOUD: `Error`, code `InvalidArg` (napi's code, not a gbrain code), "Failed to convert js number to serde_json::Number". No page, no slug, still none after reconnect. | store `{"v":null}` |
| undefined array item | LOUD: code `InvalidArg`, "undefined cannot be represented as a serde_json::Value". No page, no slug. | store `[1,null,2]` |
| lone surrogate | **SILENT**: stores `"\ufffd"`; the page persists after reconnect. | refuse, 22P02 |

Pin run on 8f2d241cf7 with the 83a204e449 addon (`logs/c1-pin.log`): **43 pass, 2 fail**. The 8 pinned tests pass. The 2 fails are the unpinned lone-surrogate cases. Coverage.tsv unchanged (1467/1673). Typecheck and regen-all rc=0 (`logs/c1-pin-tsc.log`, `logs/c1-pin-regen.log`).

## B. js_number_text halfway ties (`logs/c1-probe-jsnum.log`)

New test `a_halfway_tie_takes_the_even_digit_as_javascript_does`: 6 ties (+/-100000000000000.125, .375, .625, .875) plus the two subnormal boundary controls (a subnormal cannot sit on a shortest-digit tie). **GREEN**, 3 passed. `js_number_text` prints through `serde_json::to_string`, so serde_json 1.0.157's float writer (zmij) already takes the even digit. Served callers: `js_number_text -> js_number_len -> js_json_len`, used only at `page_body.rs:2387` for the manifest-row byte count (length only). No served difference.

## C. Where number_text output is stored (raw census: `numtext-census-raw.md`)

(i) = old ".13" can be on disk; (ii) = reopen / later write / rebuild behavior; (iii) = format or epoch change in C1.

| Site | (i) | (ii) | (iii) |
|---|---|---|---|
| keyed index kind 0x06 FRONTMATTER_ID, `keyed_index.rs:228-229` (`field_text("id")` -> `fm_text` -> `number_text` when no kept text) | Yes, a tie id written before 83a204e449 can hold `h(source,".13")` | KeyedWriter derives the "before" entries with current code (".12"), so the old key is never deleted. `findDuplicatePage` by frontmatter id (`page_ops.rs:796-816`, seek `keyed_index.rs:769-792`) misses. Rebuild only below format 12 (`REBUILT_AT_FORMAT`); stores are format 25. No doctor or verify path reads keyed entries (`expected_entries` is cfg(test)). | None |
| Exact kept text, `overlay` fallback `jsonb_exact.rs:89`, written by `ser_exact` `plain.rs:108-118` (records with Exact fields: page frontmatter, versions, source config, raw_files, trust proposals, loop evidence, access tokens, code edges, generation preimage) | Yes, where the old build re-printed a changed number into kept text | Reopen keeps ".13" (`may_lose_digits` sees ".13" != ".12"), and it reads ".13" from then on. It cannot be told from a real SQL ".13", so per ruling it is not rewritten. | None |
| Keep decision `with_text` / `may_lose_digits`, `jsonb_exact.rs:232-243, 331-352` | No (decision only) | A Postgres-seeded ".12" was kept as text before; now it is not kept, and serde writes ".12" anyway. Same read. | None |
| Plain record numbers (serde/zmij), `pages::content_hash` `pages.rs:610`, `arrow_text`, `js_number_text`, `dream_config.rs:156`, `secret_store.rs:452`, timeline `write_jsonb` | No | Not affected | None |
| Read-only `pg_text` callers (purge, export, generations render, `find_duplicate_in`) | No | Output moves .13 -> .12 on read (the fix) | None |

UNVERIFIED: whether an old-build putPage of a tie id wrote the 0x06 key from kept text (".12") or from `fm_text` (".13"). The E1 old-build-write / new-build-reopen test settles it.
