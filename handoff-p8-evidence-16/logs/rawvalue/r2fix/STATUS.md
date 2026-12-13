# r2fix status (EMBER-p8-rawvalue-r2fix-1)

Branch `vorflux/part8-rawvalue-r2fix` at `8c889ddcd7`, on `e98a8ba990` (parent `633e8c4f0e`). No merges.

| Commit | Kind | What |
|---|---|---|
| `26563e050b` | test | Native and parity variant: nested reserved key beside a serde-spelled float (`1e21`). |
| `4374b539d6` | test | `cherry-pick -x 97fde6364c` (float red tests). `coverage.tsv` conflict: took theirs, then `bun test/engine-parity/coverage.ts --write` (covered 1465/1673). The regenerated counts include the e98 and variant cases. |
| `baca2c625e` | Cargo | `cherry-pick -x fd1b9af1c8`: serde_json features add `float_roundtrip`. Only `Cargo.toml`. |
| `c21919d7b1` | product | `JsonbColumn::from_plain_text`; `reread()` decodes the kept text with `plain::from_slice`. Adds `plain::from_slice` (identical to the paths helper). 2 files, +23/-1. |
| `8c889ddcd7` | test | Correction: the tag-change variant declared `sealSegmentedPage` but did not call it, so the harness failed it on every arm. It now seals, then tags. Name: "...after sealing and a tag change". coverage.tsv unchanged (regen check). |

## Red / green
- Native `part8_r2_` (3 tests): 26563e 0/3 (`native-variant-red-e98.log`); baca (feature, no fix) 2/1, only the variant fails (`native-prefix-floatrt.log`); c219 3/0 (`native-fix-part8.log`); fix reverted at head 2/1, variant fails, restored clean (`native-revert-red.log`).
- Probe at baca (`probe-floatrt-variant.log`): `1e21` reaches `reread()` on the float_roundtrip build and the reread value changes.
- Parity segmented-body at 26563e + corrected test, `p8-routing.node` (`parity2-red-26563e.log`): 75 pass / 5 fail: string-fractions shell and flip, largest-float seal, largest-float flip+tag, wide-float seal.
- Parity segmented-body + edge-inputs, final tests, `p8-floatrt.node` (pre-fix Rust) (`parity2-prefix-floatrt.log`): 125/0.
- Parity green, `p8-r2fix.node` (`parity2-green.log`): 125/0 (segmented-body 81 equal + 1 typed refusal; edge-inputs 43 equal).
- Disclosure: the two serde-spelled parity variants pass at red and pre-fix too. They do not discriminate the c219 fix. Only the native variant does. The first run (`parity-*.log`, before 8c889) failed the tag-change variant on every arm for the declared-but-not-called reason.

## Proofs
- (a) Exact digits after reopen: `ordinary float survives a store reopen: 123456789.12345679` and `: 29149138723805094000` pass on three arms; native `ordinary_wide_float_keeps_its_bits_after_page_record_reopen` and the `number_text_tests` pass.
- (b) Expanded maximum: native `postgres_maximum_float_text_imports_and_reads_after_reopen` (309-digit text on seed import, read after reopen) and r2 case 3 (`part8_r2_seeded_reserved_key_keeps_digits_after_a_max_float_stamp_and_reopen`) pass.
- (c) Reserved name as key and value: string-max, key-max, string-fractions (shell, flip, inline), largest-float seal and flip+tag, wide-float seal, both serde variants: all pass. string-fractions now passes; it is not pinned.
- (d) Feature tree (`cargo-tree-features.log`, `cargo-tree-bench.log`): gbrain-store and gbrain-napi get float_roundtrip (napi shares the unified serde_json). gbrain-sim has no serde_json. The separate `rust/bench` workspace keeps default+std only.
- (e) `rust/Cargo.lock` and `rust/bench/Cargo.lock` unchanged from e98 to head.
- (f) Full workspace `--no-fail-fast` (`workspace-final-nff.log`, `workspace-base-26563e-nff.log`, per-test diff `workspace-changed.tsv`): final 3693 tests, 1 failed; base 3691, 4 failed. Changed: the 3 `part8_r2_` tests FAILED->ok; 2 tests new in final (from 97fde) ok. No other result changes.
  - The 1 failure in both: `key_registry::the_scan_sees_the_kinds_it_exists_to_tell_apart` ("no declaration of keys::FACT 0x12"). Pre-existing: `facts.rs:115` `#[cfg(test)] mod single_snapshot_tests;` (from cb7f780e47, in the part8 base) cuts the test's source scan before `WRITE_TOKEN`. It also fails on batch3 74dff7ed4c+clippy fix (`../../b3clippy/key-registry.log`).
  - PCE `test/persistence-contextual-embedding.test.ts` 20/0 (`pce.log`). (`pce-alone.log` used a wrong path and ran nothing.)
  - tsc 0 (`tsc2.log`), check:regen-all 0 (`regen2.log`), fmt 0, ci-rust-coverage 0, bench crate 36+2 pass.
  - clippy `--all-targets --all-features -D warnings` (`clippy.log`): 1 error, collapsible_if at `jobs.rs:1981`. Not in the r2fix diff; from 65a20c5ea4 in the part8 base. Fixed on batch3 by `1d6f26df16`.
- (g) Cost: serde_json parse bench, same binaries, 3 alternating runs x 7 samples x 100 parses (`bench-rerun.log`): median 40.874 ms -> 46.421 ms, +13.57% (earlier +13.64%; not grown). End-to-end Rust `getPage` x1000, 2 alternations (`timing-summary.log`): pre 91.36 / 92.22 ms, final 92.66 / 92.54 ms median (+1.4% / +0.3%). PGLite and Postgres arms move within noise.

## Batch3 clippy commit (EMBER-p8-paths-ckpt-ruling-1, A)
`vorflux/part8-batch3` 74dff7ed4c -> `1d6f26df16` (fast-forward, `jobs.rs` only, 4/4 lines). Logs in `../../b3clippy/`: fmt 0, clippy `--all-targets --all-features --locked -D warnings` 0, `--test jobs` 15/0 (including the cycle-lock TTL range case), lib `jobs::` 23/0. Parity `cycle-locks.test.ts` not run (needs an addon from that tree).
