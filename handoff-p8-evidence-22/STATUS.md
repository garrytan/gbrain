# EMBER-p8-C1-4 / C1-2 evidence

## 1. Lone surrogate, both paths, both revisions

Input frontmatter `{ v: "a\ud800b" }` (UTF-16 units `0061 d800 0062`). Probe: `probes/zz-c1-surrogate-probe.test.ts` (scratch, not committed), run from /var/tmp/p8/wt-c1 (TS identical at both revisions; only the addon changes). Each arm uses a reopenable store (file-backed PGLite), reads with getPage + getAllSlugs, calls `engine.reconnect()`, then reads again. Logs: `logs/c1-surrogate-8c88.log` (addon from 8c889ddcd7), `logs/c1-surrogate-c1-head.log` (addon from 83a204e449).

| Path | Revision | Rust: refuse or store | Stored text as read back (getPage) | After reconnect | PGLite / Postgres |
|---|---|---|---|---|---|
| putPage | 8c889ddcd7 | STORES, no error | `v` = UTF-16 `0061 fffd 0062`, UTF-8 `61 ef bf bd 62`; frontmatter JSON UTF-8 `7b2276223a22 61efbfbd62 227d` | same bytes; slug `notes/sur-put` present | 22P02 "invalid input syntax for type json"; getPage null, no slug, also after reconnect |
| putPage | 83a204e449 | STORES, no error | same bytes | same bytes; slug present | same 22P02, no row |
| segmented shell | 8c889ddcd7 | STORES, no error | same bytes | same bytes; slug `notes/sur-shell` present | same 22P02, no row |
| segmented shell | 83a204e449 | STORES, no error | same bytes | same bytes; slug present | same 22P02, no row |

Same failure mode at both revisions: a silent change of stored text (U+D800 becomes U+FFFD), not a refusal.

Conversion point: the addon takes the argument as `serde_json::Value` (`rust/crates/gbrain-napi/src/families/pages.rs:38` `page: Value` for putPage; `rust/crates/gbrain-napi/src/families/page_body.rs:112` `meta: Value` for createSegmentedPageShell; unchanged between the two revisions). napi 3.16.2 builds that Value in `bindgen_runtime/js_values/serde.rs:169` (`ValueType::String => String::from_napi_value`), which calls `napi_get_value_string_utf8` at `bindgen_runtime/js_values/string.rs:56,70`. Node-API encodes the lone surrogate as U+FFFD there, before gbrain code runs.

## 2. Writer prerequisite tests (pushed)

`vorflux/part8-writers-prereq` = **a9cec858f8**, one test-only commit on master-based ed9c27411a: 5 files, +864/-34 (fixtures helper, 3 test files, coverage.tsv). Base addon built from ed9c27411a (`logs/build-ed9c.log`).

Run on the base (`logs/writers-prereq-base.log`): **39 pass, 72 fail**. Every failure is on the Rust arm (70 `[rust]` assertion diffs, 2 `rust_store_unreadable` read failures); PGLite and Postgres: 0 failures.
