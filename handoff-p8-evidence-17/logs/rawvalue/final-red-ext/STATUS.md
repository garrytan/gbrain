# final-red-ext and audit gaps: red tests only

`vorflux/part8-rawvalue-final-red` was pushed at `f2b57b495e00631aa9a290cd109fa39e8d1346bc` (tree `8447069577`), one commit on `470a4f704d`: `part8-rawvalue-audit-gaps-red.test.ts`, `part8-rawvalue-final-red-ext.test.ts`, coverage.tsv (1467/1673). Now `198ac38045` (kept() test on top). tsc 0, regen 0. SQL only 45 / 0 (`all-sql-2.log`).

| arm | head `8c889ddcd7` addon `p8-8c88.node` | base `633e8c4f0e` addon `p8-633e-touched.node` |
|---|---|---|
| Rust | 11 pass / 34 fail (`all-head-2.log`) | 10 / 35 (`all-base-2.log`) |
| PGLite, Postgres | 45 / 0 | 45 / 0 |

Only case 5 differs: base fails "sealSegmentedPage: a stored record is not valid JSON: number out of range at line 1 column 348".

Green on Rust at both: ext 3 (both first-position shapes), ext 5, ext 4a, undefined-property edge; audit write_origin zero, config / write_origin / frontmatter beside shapes.

Rust red texts: case 1a createVersion / 1b updateSlug "a stored record is not valid JSON: unsupported nesting of RawValue at line 1 column 10"; case 3 "putPage page: invalid type: map, expected raw value"; case 2 "seed refused: pages row 0: seed pages.frontmatter: cannot read ..."; ext 1a createVersion "... line 1 column 2".

Two different things, kept apart:
- version listing: `getVersions` on Rust returns `[]` after ext 1a.
- purge version list: Rust has no `listSegmentedVersionsForPurge` method. It is a typed refusal ("needs the pages capability"), not a misread. Ext 1b stops at updateSlug and never reaches it.

Ext 2: seeds refused. Ext 4: stored double `42d6bcc41e900008` on all arms; Rust projects '100000000000000.13' for both pages (SQL .12 and .13); findDuplicatePage '...12' -> null, '...13' -> page A (SQL page B).

Edge inputs that predate Part 8 (napi Value arg `gbrain-napi/src/families/pages.rs:34-40`, `families/page_body.rs:108-114`, blame 3e9f412388 in master 1cbb948a85): NaN / +-Infinity SQL stores null, Rust "Failed to convert js number to serde_json::Number"; undefined array item SQL null, Rust "undefined cannot be represented as a serde_json::Value"; lone surrogate SQL refuses ("invalid input syntax for type json"), Rust stores U+FFFD (silent change); undefined property dropped on all arms.

number_text moved by Part 8 commit 527fead4b5 (`jsonb.rs:153-166` from `cli_reads/pg_text.rs:118-132`); logic predates. Snapshot / seed lines (pages.rs:475, jsonb_exact.rs:434-442 from 5c655c0417; jsonb_exact.rs:222-226; seed/decode.rs:110-125) are red at base and head; not blamed. Audit-gap fields on changed paths not verified (entities.rs:482-510, page_ops.rs:1062-1076, pages.rs:282).

Not reachable: RefreshRecord outcome / extra (no Rust BrainEngine writer); write_origin reserved-first / nested refused by writer write_trust.rs:295 (seed only); write_origin zero is not observable.

Deviations: one early probe ran on shared DB gbrain_test_pin (2 probe cases; `probe*.log`); ext 1b at first hid the refusal through settle (fixed before the final runs); wt-633e holds uncommitted copies of the test files for the base run.
