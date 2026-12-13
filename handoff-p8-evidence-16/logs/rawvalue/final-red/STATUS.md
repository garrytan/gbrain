# final-red: five cases from the final read-only check

Branch `vorflux/part8-rawvalue-final-red`, off `8c889ddcd7` (r2fix stays at `8c889ddcd7`). One test-only commit `470a4f704d`: `test/engine-parity/part8-rawvalue-final-red.test.ts` plus coverage.tsv.
Addon: p8-8c88.node, built fresh from the `8c889ddcd7` Rust tree (`addon-build.log`).

| case | PGLite | Postgres | Rust at 8c889ddcd7 |
|---|---|---|---|
| 1a version snapshot: segmented page, nested reserved key, createVersion + getVersions | green | green | RED: createVersion `store_corrupt` "a stored record is not valid JSON: unsupported nesting of RawValue at line 1 column 10" |
| 1b same page, updateSlug + createVersion + listSegmentedVersionsForPurge | green (2 snapshots) | green | RED: updateSlug fails with the same `store_corrupt`. listSegmentedVersionsForPurge is not reached; the Rust engine has no member for it (`src/core/rust-engine/members/facts.ts:229`, coverage `refuses:pages`) |
| 2 shadow seed: first jsonb key is the reserved name, plus a nested `{"$serde_json::private::RawValue":"0"}` | primary reads as written | primary reads as written | RED: seed refused from both primaries: "pages row 0: seed pages.frontmatter: cannot read ..." |
| 3 inline putPage, nested reserved key holding an object | green | green | RED: putPage refused "invalid type: map, expected raw value" |
| 4 number text 100000000000000.12 via readIdentitySiblingCandidates + findDuplicatePage | ".12" | ".12" | RED: identity reads "100000000000000.13" |
| 5 nested reserved key + MAX_VALUE, 1e21, 5.838770264591312e71, seal, reconnect | green | green | NOT RED: green (equal to PGLite) |

Counts: SQL only 6/0 (`sql-only.log`). Three arms 1 pass / 5 fail (`parity-red-8c88.log`); Rust tally "1 equal to PGLite, 0 stopped on a typed refusal" (case 2 is a plain test, outside the tally). tsc 0, check:regen-all 0.
Coverage: covered 1465 -> 1466 (listSegmentedVersionsForPurge gains its first parity case, Rust `refuses:pages`); other count changes are case counts.
One fix to my own expectation before the final run, not a loosening: case 1b first expected one version row; SQL gives two because updateSlug also takes a snapshot.

Part 8 vs master `1cbb948a85` (blame at `8c889ddcd7`, commits classed as master / 7b / part 8):
- Case 1: the failing reader is master code: VersionRecord.frontmatter pages.rs:475 (5c655c0417) and `Exact` Deserialize jsonb_exact.rs:434-442 (5c655c0417). Part 8 changes the step before it: `9ccf784688` gives PageRecord.frontmatter a plain decoder and serializer (pages.rs:141-144) and SegmentedPageMeta frontmatter a plain decoder, so the segmented page now keeps the object and the version read is the next hop. Part 8 does not change the version decoder.
- Case 2: master code: `Exact::from_pg_text` jsonb_exact.rs:222-226 (5c655c0417) and `Row::exact_object` seed/decode.rs:110-125 (555ccfb1f8, 5c655c0417). Part 8 neither changes nor calls the seed path.
- Case 3: master code: PageInput.frontmatter pages.rs:282 (3e9f412388). Part 8 does not change it; putPage is coverage group `pages`, not p8.
- Case 4: `number_text` jsonb.rs:153-166 was moved by part 8 `527fead4b5` from cli_reads/pg_text.rs:118-132 at master with an identical body. The readers are master: cli_reads/entities.rs:482-510 (field_text at jsonb_exact.rs:317) and page_ops.rs:1062-1076. readIdentitySiblingCandidates is group `sibling_reads_direct`, findDuplicatePage is `pages`; neither is p8.
- Case 5: part 8 path (r2fix `c21919d7b1` reread, `1805a1fde1`, `9ccf784688`), green at `8c889ddcd7`.

Not added, per the ruling: NaN / Infinity / undefined and lone surrogate inputs (edge-input PR).
