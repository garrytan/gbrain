# EMBER-p8-C1-1 evidence: the stored-JSON read fix

Branch `vorflux/part8-c1`, head **83a204e449**. Two commits on r2fix **8c889ddcd7** (r2fix is unchanged):

| Commit | What | Files |
|---|---|---|
| **0faf9e948c** | Tests only. 45 parity cases (3 files) and one native `jsonb_exact` test. | 5 files, +743/-31 |
| **83a204e449** | The fix. | 9 files, +193/-84 |

No PR. No merge. No join branch. Guard fix c4d207b546 is not changed.

## Red, then green (45 cases, all 3 engines in each run)

| Run | Addon | Pass | Fail | Log |
|---|---|---|---|---|
| Red: tests at 0faf9e948c, Rust at 8c889ddcd7 | `p8-8c88.node` | 11 | 34 | `logs/red-0faf.log` |
| Revert: fix patch reversed in the tree, then restored byte-identical | `p8-c1-rev.node` | 11 | 34 | `logs/revert.log`, `logs/gates.out` |
| Green: 83a204e449 (final tree, after fmt) | `p8-c1.node` | **35** | **10** | `logs/green-3.log` |

- PGLite and Postgres pass all 45 in each run. Every failure is on the Rust arm only (`error: [rust]`, or a Rust store refusing a seed from a SQL primary).
- Each build log names `Compiling gbrain-store v0.0.0 (/var/tmp/p8/wt-c1/...)` (`logs/build-3.log`, `logs/addon-build-rev.log`).

### 24 cases turn green
- Page history after a rename: createVersion, getVersions, updateSlug on a segmented page whose frontmatter has the reserved `$serde_json::private::RawValue` key.
- Seed import of frontmatter, source config and write_origin that have the reserved key.
- putPage with the reserved key nested and holding an object.
- The 17-digit number: `100000000000000.12` is exactly halfway (`...0.125` as an f64). Rust printed `.13`; JS and Postgres keep `.12`. Rust now takes the even digit.
- The 4 audit-found reads: source config through the served source callers (the updateSourceConfig patch), write_origin through readSourcesNotReadable, frontmatter through listSourcePathPages.

### 10 cases stay red (DECISION)
NaN, Infinity, -Infinity, an undefined array item and a lone surrogate, each through putPage/getPage and through a segmented shell. The napi boundary refuses the JS value before the store runs: `{"error":"Failed to convert js number to serde_json::Number"}` (`logs/green-3.log`). A match needs a new napi input design. Ember earlier put edge inputs in the planned edge-input PR. No case was loosened.

## Root cause
serde_json 1.0.157 builds with `raw_value`. Its generic `Value` visitor reads the key `$serde_json::private::RawValue` as the raw-value transport at any depth, and `RawValue::from_string` refuses an object whose first key is that token ("unsupported nesting of RawValue"). Raw capture from a text stream does not have this check.

## The fix (83a204e449)
| File | +/- | Change |
|---|---|---|
| `gbrain-store/src/jsonb/plain.rs` | +68/-49 | One generic `de_exact`/`ser_exact` for every `jsonb_exact::Exact` column: capture the text, parse it with the plain-key reader, keep the text. `de_opt_object` for plain-key objects. Removed the frontmatter-only pair and `de_map`. 2 unit tests. |
| `gbrain-store/src/jsonb_exact.rs` | +7/-16 | `from_pg_text`, `Serialize` and `Deserialize` use the plain reader. |
| `gbrain-store/src/jsonb.rs` | +92/-1 | `number_text` breaks a halfway tie to the even digit (`even_tie`). 2 unit tests. |
| `gbrain-store/src/pages.rs` | +4/-6 | PageInput.frontmatter through `de_opt_object` (key order kept for content_hash). Page and version write_origin through `de_opt_value`. |
| `gbrain-store/src/write_trust.rs` | +4/-6 | Origin check and parse through `plain::from_slice`. |
| `gbrain-store/src/seed/decode.rs` | +2/-1 | Seed row JSON through `plain::from_slice`. |
| `gbrain-napi/src/store_binding.rs` | +12/-1 | `required_object`: takes the napi-built object as it is, with no second decode. |
| `gbrain-napi/src/families/sources.rs`, `boundary_props.rs` | +2/-2 each | updateSourceConfig patch through `required_object`. |

## Checks (`logs/gates.out`, then the final-tree reruns)
| Check | Result |
|---|---|
| `cargo test -p gbrain-store` (all) | 2703 pass, 1 fail: `key_registry::the_scan_sees_the_kinds_it_exists_to_tell_apart` ("FACT 0x12"). Base red; same failure in `base-reds/addon-key-fix-native-store-all.log`. C1 does not touch keys. |
| `cargo test -p gbrain-store --lib -- jsonb pages seed write_trust sources` (final tree) | 589 pass, 0 fail (`logs/cargo-touched-2.log`) |
| `cargo test -p gbrain-napi` | 39 pass, 0 fail |
| `cargo fmt --check` (store, napi), final tree | pass (`logs/fmt-3.log`) |
| `cargo clippy -D warnings` (store, napi), final tree | 1 error: `jobs.rs:1981` collapsible_if. Base red; same in `base-reds/addon-key-fix-clippy.log`. C1 does not touch jobs.rs. My one new lint (`is_multiple_of`, jsonb.rs:216) is fixed (`logs/clippy-2.log`). |
| `check-store-boundaries.mjs` | ok: 558 files, 8924 cross-domain imports, all on the allowlist |
| `test/rust-engine-store-boundaries.test.ts` | 280 pass, 1 fail: "review 14 ... three section-four headings". Base red; same in `base-reds/addon-key-fix-store-boundary-tests.log`. |
| `check:module-size`, `check:function-size` | pass |
| `check:regen-all` | pass |
| `typecheck` | pass |

The gate run used the tree before two edits: the `is_multiple_of` lint fix and its fmt wrap. Both are layout or behavior-identical. After them: fmt, clippy, the touched cargo tests and the green parity run were run again (above). The full store and napi test runs, the boundary checks, size checks, regen-all and typecheck were not run again.

## Follow-ups (not fixed here)
1. `js_number_text` (serde_json/ryu digits) probably has the same halfway-tie difference.
2. Stored records written by old code whose exact column starts with the reserved key now read through the plain path. Old rows that failed to read now read; no stored bytes change.
3. Keyed-index frontmatter-id keys for halfway-tie numbers change after upgrade (`.13` to `.12`).
4. The other generic `jsonb::de_value` / `de_opt_value` / `de_map` users stay for the named "RawValue key across every JSON field" census.
5. File overlap at the final join: guard fix c4d207b546 edits `pages.rs` (594-597); C1 edits `pages.rs` (frontmatter and write_origin attrs, about lines 141, 188, 279, 497).

## Reproduce
`c1-run.sh <addon> <db> <log>` recreates the DB (with `vector`) and runs the 3 parity files. `c1-gates.sh` runs the revert check and the gates. `c1-fix.patch` is the fix diff.
