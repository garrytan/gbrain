## rust-engine/text-rules-module

**Audited SHA:** `b0696ee3b29209fa5beb302d55e3f60cf647b19f`
**Actual reviewer model:** `gpt-6.3-astra`
**Target:** https://github.com/garrytan/gbrain/tree/rust-engine/text-rules-module
**Pinned master:** `b1ec66219681726e274dabcfa29db5be33ff1f49`

**Provider assessment:** HOLD — not ready for merge under D23. The final source verification establishes two inherited deterministic parity defects: insertFacts returns incorrect JavaScript warning bytes for reachable finite supersession references (ASTRA-001), and searchVector accepts pagination values that the reference SQL cannot represent, returning a successful empty result on a healthy empty index (ASTRA-003). The extraction preserves these production behaviors rather than introducing them, but newly authored Rust tests explicitly preserve incorrect number spellings. A third verified difference, searchVector.stale (ASTRA-007), survives conversion to the public SearchResult and exposes an existing disagreement between the TypeScript reference dialects; its intended contract requires clarification. No new production regression attributable to the consolidation, actual master undo, new data-loss mechanism, transaction-boundary regression, privacy leak, or data-reachable production panic was established. Exact-head parity, user-surface byte identity and integration remain unverified. This is a source-based verdict, not an executed reproduction or passing-test attestation.

### Gate checks

- **1 exact head parity:**
  - **status:** unverified
  - **evidence:** Audited head b0696ee3b29209fa5beb302d55e3f60cf647b19f has no identified PR, zero check runs and zero statuses in the supplied GitHub evidence. No project build, addon loading, parity suite, golden comparison or integration test was executed. Source inspection cannot establish that every claimed BrainEngine method passes parity or that every unsupported operation consistently refuses with engine_capability_missing.
  - **required to close:** Obtain successful exact-head execution evidence for the claimed BrainEngine methods using a positively identified Rust backend, including the new differential cases described in the findings. Verify unsupported operations against the capability-refusal contract.
- **2 output byte identity:**
  - **status:** fail
  - **evidence:** ASTRA-001 establishes different deterministic warning bytes at the insertFacts result boundary. ASTRA-003 establishes successful empty output where the reference pagination parameters cannot be represented by SQL. ASTRA-007 establishes a public stale-field difference between Rust and the Postgres reference, while Rust agrees with PGLite. These differences are not ranked-result tolerances. The specific propagation of these results to CLI, JSON, MCP and Markdown was not executed, so a mismatch on every individual surface is not claimed.
  - **comparison rules:** internal/docs/designs/RUST_ENGINE.md:652-659 requires exact deterministic results, ordering, envelopes and visibility. Trigram results must match exactly. Keyword and title results must match exactly with the compatibility ranker; an alternative ranker uses overlap@10, rank correlation and the applicable evaluation gates. Vector overlap@10 is reported rather than gated, while recall@10 against the same exact scan must be at least the primary's. Fused overlap@10 and rank correlation are reported. Every item in a mirrored response requires row- and content-level privacy checking; an unauthorized item is not a permissible ranking difference. D23 at lines 817-823 requires byte-identical CLI, JSON, MCP and Markdown output and does not impose a performance merge gate.
  - **required to close:** Correct the confirmed deterministic mismatches, settle the reference-dialect stale contract, and obtain exact-head output and ranked-comparison evidence. No ranking measurements or user-surface golden results were supplied.
- **3 no open must fix:**
  - **status:** fail
  - **evidence:** ASTRA-001 and ASTRA-003 remain open must-fix findings under the supplied D23 correctness standard. Both production defects are inherited. ASTRA-001 additionally incorporates newly authored assertions that preserve incorrect reference output. Neither must-fix is characterized as a newly introduced production regression.
- **4 source size:**
  - **status:** pass
  - **evidence:** The supplied merge-base attribution establishes 563 authored production source lines changed: 225 additions and 338 deletions after excluding inline tests. Authored source including inline Rust tests is 695 lines. Inherited unlanded source is zero. The complete test-only rust/crates/gbrain-store/src/fingerprint_fixture.rs has zero changed lines and therefore requires no further subtraction. The inclusive master-to-head source drift of 2,414 lines consists of 695 authored lines and 1,719 missing-master lines. The authored production change is well below the approximately 15,000-line source limit.
- **5 master preservation:**
  - **status:** no_actual_undo_found_integration_unverified
  - **evidence:** Relative to merge base 60bcf1e389e95e8817e82afeca97db3b0fb8e9c5, the supplied inventory establishes that the 26 authored paths and 98 missing-master paths are disjoint. Newer work on master b1ec66219681726e274dabcfa29db5be33ff1f49 absent from head b0696ee3b29209fa5beb302d55e3f60cf647b19f is ancestry drift, not an authored reversal. No actual undo was found. Disjoint paths do not establish successful integration, preservation of every semantic interaction or compatibility with current master.
  - **required to close:** Obtain a trusted current-master integration and preservation result. Do not classify missing newer master files as branch-authored deletions without merge-base attribution.
- **6 ci enforcement:**
  - **status:** strong_addon_requirement_incomplete_global_enforcement_no_head_execution
  - **evidence:** The supplied independently verified process evidence establishes that active master ruleset 24519255 requires rust-addon-required. Neither Rust master preserved (base) nor the advisory preservation check is required. The ruleset has no review or thread-resolution requirement, and strict_required_status_checks_policy is false. Requiring the addon is meaningful protection against an absent Rust backend. It does not establish current-master integration, force review resolution, or compensate for tests that omit warning bytes, invalid pagination outcomes and deterministic vector metadata. Zero checks and statuses were observed on this exact head.
  - **attribution:** The incomplete enforcement is a global PROCESS issue, not a branch-authored CI weakening. The workflow descriptions and supplied ruleset evidence do not constitute execution evidence.
  - **required to close:** Retain the addon requirement, obtain exact-head execution evidence, and independently validate the trusted base-side preservation check with controlled passing and failing cases before considering it as an additional required check. Strengthen the differential assertions identified in the findings.

### Size and ancestry evidence

- **source counts:**
  - **incremental:**
    - **all files:** 26
    - **source files:** 20
    - **source added:** 339
    - **source deleted:** 356
    - **source changed:** 695
    - **rows:**
      - **inventory entries omitted:** 26
      - **note:** Full path inventory remains in local evidence; aggregate counts are retained.
  - **current master tree:**
    - **all files:** 124
    - **source files:** 57
    - **source added:** 475
    - **source deleted:** 1939
    - **source changed:** 2414
    - **rows:**
      - **inventory entries omitted:** 124
      - **note:** Full path inventory remains in local evidence; aggregate counts are retained.
  - **missing master:**
    - **all files:** 98
    - **source files:** 37
    - **source added:** 1583
    - **source deleted:** 136
    - **source changed:** 1719
    - **rows:**
      - **inventory entries omitted:** 98
      - **note:** Full path inventory remains in local evidence; aggregate counts are retained.
  - **inline test changes:**
    - **added:** 114
    - **deleted:** 18
    - **method:** Count changed lines inside #[cfg(test)] Rust modules/functions; directory test/ excluded separately.
  - **incremental source excluding inline tests:**
    - **added:** 225
    - **deleted:** 338
    - **changed:** 563
  - **inherited unlanded source changed:** 0
- **ancestry:**
  - **pinned master is ancestor:** false
  - **inherited unlanded source lines:** 0
  - **authored paths:** 26
  - **missing master paths:** 98
  - **shared paths:**
  - **authored commit:** b52ca50b8fa7d33db2eb218ec1cbb50d9c063397
  - **nearest pushed master ancestor:** 60bcf1e389e95e8817e82afeca97db3b0fb8e9c5

### Coverage limits

- Mandatory parity answer — What does this port do differently from the TypeScript that no parity case checks? Rust spells reachable finite oversized supersession references differently from JavaScript in returned insertFacts warnings (ASTRA-001), accepts vector pagination values that the reference SQL cannot represent and returns [] on a healthy empty index (ASTRA-003), and exposes stale=true for a qualifying vector hit where the Postgres TypeScript dialect exposes false, while agreeing with PGLite (ASTRA-007). The supplied parity cases compare warning counts, ordinary pagination, slugs and rounded scores rather than these deterministic outcomes. The first two are confirmed inherited source mismatches; the third is a confirmed inherited reference-dialect difference with an unresolved contract. No new production behavior regression was found in the extraction.
- Mandatory panic answer — Which input would make this code panic, and what would the caller see? No admitted production input was demonstrated to do so. A malformed internal TransitionRow.occurred_on shorter than ten bytes or with a non-boundary at byte ten would locally panic at rust/crates/gbrain-store/src/link_queries/relationship_refresh.rs:96,184, but its reachability depends on omitted link_temporal constructors and decoding. Test malformed historical records through the actual ingestion or restore path first. If reachable, return a typed StoreError with the contract's appropriate invalid-input or persisted-data code instead of allowing the N-API guard to produce internal_error. The supplied caller proves the temporal-key expect and t[0] fallback are guarded.
- Review provenance: Astra performed a source-only, tool-free review of the supplied evidence. The separate local reviewer collected read-only git-object and GitHub GET evidence and ran extraction/helper scripts in /var/tmp. No project code, tests, builds, checkouts or repository writes were performed. No runtime outcome, compiler result, SQL error envelope, addon receipt or CI pass is represented as observed.
- The prior drafts were not independent verification of omitted code. Statements that no parity case checks an input mean that no such differential assertion was present in the supplied evidence. This is not an independent repository-wide absence proof for every unchanged test file.
- ASTRA-002 remains a coverage gap. Add a differential searchVector case with limit=20 and offset=2813227656015.5312, plus a neighboring non-tie fraction. Capture the actual requested candidate limit, driver serialization, reference code and message. Change the Rust refusal formatter against that oracle. The helper documentation at rust/crates/gbrain-store/src/text_rules.rs:149-153 is not an executable reproduction.
- ASTRA-003's empty-index Rust outcome is established through the complete supplied wrapper chain. The exact PGLite and Postgres refusal envelope, statement selected by the planner and behavior of every populated scan were not executed. The populated-store differential test should verify that no unrelated scan error masks the pagination contract. Raw fractional offsets whose fractional part disappears during candidate-window arithmetic also require direct coverage.
- ASTRA-004 remains a native seeded-store coverage gap. Establish admission and routing for each repair operation before asserting engine-boundary parity. Compare U+0085 and U+1680 in otherwise identical candidate heads against PGLite and en_US.utf8 SQL, including candidate flags, ordering and capped counts. The SQL count at src/core/repair/purged-page-facts.ts:111-119 uses LIMIT without explicit ordering, while the native store iterates ordered source IDs; mixed evidenced and ambiguous candidates near the cap require a defined comparison contract. If seeded operation is supported, select the validated source semantics for each independent SQL predicate; otherwise refuse unsupported semantics. Do not union withdrawal fingerprint folds.
- The Rust documentation at rust/crates/gbrain-store/src/facts/repair.rs:514,587 names a nonexistent engine-sql/facts-repair.ts module. The supplied actual SQL reference is src/core/repair/purged-page-facts.ts:69-119. Correct the stale documentation reference without treating it as evidence that the native methods are already advertised BrainEngine members.
- Retain separate behavioral checks for JavaScript trim and non-Unicode /i, PGLite plain btrim, lower and POSIX space, and en_US.utf8 lower and regexp behavior. Include FEFF, NBSP, NEL, U+1680, U+2007, U+202F, U+0130, Greek sigma, the Kelvin sign and seeded lowercase exception ranges. JavaScript non-Unicode /i and Rust Unicode case-insensitive matching are not interchangeable. The supplied shared helper does not establish every regex caller or every seeded operation's appropriate provider.
- For vector message metadata, compare whitespace-only message_id and associated source_subject across the SQL [[:space:]] predicate, Rust filtering and the shared JavaScript trim at src/core/utils.ts:606-617. The double filtering can erase some raw SQL differences but not necessarily all locale-dependent ones. No final mismatch is asserted without confirming the effective Rust pg_space rule and seeded-store contract.
- The Unicode-version test must run under the exact pinned Rust 1.100.0 toolchain with independently refreshed SQL fixtures before accepting the Unicode 18 table. A future toolchain bump needs both the compiler-constant check and exhaustive semantic comparison, not merely an updated expected version. The version assertion and scalar checks in rust/crates/gbrain-store/src/text_rules.rs:189-212,223-246 were not executed.
- The complete seed-context loader, withdrawal matcher implementation, independent fixture-generation process and privacy source-pin behavior were not independently reverified from full source in this final supplement. The shared module includes exhaustive fixture assertions, and the fingerprint fixture file is test-only and unchanged. No additional weakened-test claim is supported beyond ASTRA-001, but those facts do not prove independent oracle freshness or passing coverage.
- The jsonb comparator is verified at source level, and its equal-length, multibyte, nested and page-round-trip tests exist. Add a listEntityKeyRows boundary test with duplicate requested keys, numeric-looking keys such as "2" and "10", equal-byte-length keys such as "aa" and "é", and nested objects. Compare the actual JavaScript Object.keys sequence and serialized bytes after both drivers and N-API conversion. PostgreSQL raw jsonb ordering and JavaScript integer-index enumeration are different stages; neither should be imposed blindly on the other.
- The shared jsonb module also retains a separate equivalent length-then-byte comparator inside jsonb_text at rust/crates/gbrain-store/src/jsonb.rs:87-92. It agrees with key_cmp at lines 18-22 in the supplied source. This is not a demonstrated byte defect, but future consolidation should reuse the existing comparator after preserving nested ->> text fixtures. Numeric jsonb text rendering deserves independent SQL-derived fixtures rather than assuming serde_json number spelling is PostgreSQL numeric output.
- SQL text collation is separate from jsonb key ordering and JavaScript UTF-16 sorting. rust/crates/gbrain-store/src/identity_reviews.rs:252-265,293 uses Rust string ordering for keyset pagination, whereas src/core/engine-sql/entity-keys.ts:76-78 uses database tuple comparison and ORDER BY. Test mixed-case and non-ASCII source/slug keys against any admitted non-bytewise collation before claiming seeded-store equivalence.
- No new rounding, NFC/NFD normalization, date parsing, default-field or JavaScript string-offset behavior was established by the extraction. Lone-surrogate conversion through wellFormed and N-API, timestamp formatting and slicing invariants, missing-versus-null fields, and nonfinite JSON serialization require boundary fixtures before asserting complete byte identity.
- The supplied material does not include the detached keyword-index builder or its failure-reporting path. No new detached-thread panic was established. Do not assume the N-API guard catches detached work; verify independently that a detached failure becomes an observable build or index failure rather than silently incomplete search results.
- Data loss and ACID review: the shown fact write preserves one logical transaction for optional page deletion, validation, insertion and linking. Rollback after deleteForPageFirst followed by a later invalid row, allocator behavior on conflict and rollback, trust-trigger equivalence, durability and retry semantics were not executed. A test-first ACID check should compare the complete preimage and post-failure state across engines, including protected expired legacy rows and excluded source prefixes. The warning fix must not split the transaction or convert dangling references into batch-aborting errors.
- Privacy and access review found no demonstrated new disclosure. Complete evidence still requires caller-scoped parity checks for row and content visibility, private provenance, owner-only data, alias whitespace, missing visibility, and withdrawal and purge suppression at comparable policy generations. The plan's privacy rules do not permit unauthorized ranked results to be excused as ranking differences.
- The verified global ruleset provides meaningful addon enforcement but does not require master preservation, strict current-base status, review or thread resolution. This is separate from the branch-authored source findings and is not evidence of actual master undo. Exact-head execution and trusted current-master integration remain outstanding.

### Findings

#### [must-fix] ASTRA-001 — insertFacts returns non-JavaScript warning bytes for reachable finite supersession references, and new Rust tests pin the incorrect spellings

**Evidence location:** `rust/crates/gbrain-store/src/facts.rs:2590` — https://github.com/garrytan/gbrain/blob/b0696ee3b29209fa5beb302d55e3f60cf647b19f/rust/crates/gbrain-store/src/facts.rs#L2590
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-03.json`.

**Attribution:** The production formatter mismatch is inherited. The newly authored assertions that encode the mismatch are part of this finding and must be corrected with the formatter. The previously separate ASTRA-005 test-oracle concern is consolidated here.

**Evidence:** src/core/facts-fence.ts:259-264 accepts positive finite digit sequences without an int4 ceiling. src/core/facts/extract-from-fence.ts:265-292,301-318 explicitly stamps expired_at for inactive rows and preserves the supersession reference. src/core/rust-engine/store-members/facts.ts:123-130,137-146,154-161 rejects nonfinite targets but passes finite targets through unchanged. rust/crates/gbrain-napi/src/families/facts.rs:32-38 deserializes the batch. rust/crates/gbrain-store/src/facts.rs:1131-1133 represents the target as Option<f64>; lines 1435-1438 validate the row's own row_num separately. Lines 1845-1884 insert the row and invoke resolution in one write. Lines 2533-2541 exclude an unsafe target from lookup, but 2562-2568,2579-2599,2619-2621 still construct and return the warning for the inserted row. Expiry does not suppress that warning. rust/crates/gbrain-store/src/text_rules.rs:170-182 uses i128 or Rust Display rather than ECMAScript formatting. The authored assertions at 269-280 explicitly require the divergent large-number strings. The neighboring JavaScript-named test at 258-266 also requires `-0` rather than JavaScript's `0`.

**Scenario:** Use a valid source and a previously unoccupied fence coordinate with row_num=3, source_markdown_slug="people/pat-example", a struck claim, and context containing `superseded by #1000000000000000000000`. The digit-only parser accepts that finite positive value as 1e21. The mapper marks the inactive row expired and carries the target into insertFacts. TypeScript returns `people/pat-example row 3: "superseded by #1e+21" names a row absent from the fence — leaving superseded_by NULL`. Rust returns the same warning with `#1000000000000000000000`. A second finite input, 123456789012345680000, produces `123456789012345683968` in Rust instead of JavaScript's `123456789012345680000`. Both paths leave the link NULL. The demonstrated defect is the returned warning string, not an incorrect supersession write or an active-view leak.

**TypeScript/reference:** src/core/engine-sql/facts.ts:278-284,295-300,335-375,385-387; src/core/facts/supersede-resolve.ts:38-52,62-75,79-96,117-129. The reference deliberately treats an oversized target as dangling rather than aborting the transaction, and the shared TypeScript resolver interpolates the original JavaScript number.

**Proposed fix, test first:** First add parser-to-extraction and insertFacts differential cases using the full digit sequence for 1e21, a fresh expired row and the large rounded integer. Compare the complete ordered warnings array byte for byte, inserted IDs/counts, inactive status and absence of supersession links. Include a duplicate-coordinate control that must not generate another warning. Generate independent TypeScript String(number) fixtures for -0, 1e-7, 1e-6, 1e20, 1e21, the large rounded integer and the documented shortest-decimal tie. Then implement ECMAScript-compatible shortest-decimal formatting and exponent selection, and replace the incorrect Rust expectations. Do not simply substitute the existing js_number helper without testing its documented negative-zero and tie discrepancies. Preserve the int4 lookup guard and atomic transaction.

**Verification and limits:** confirmed_source_mismatch

**Confidence:** high

#### [must-fix] ASTRA-003 — searchVector accepts unrepresentable SQL pagination values and returns successful empty output instead of refusing

**Evidence location:** `rust/crates/gbrain-store/src/vectors.rs:489` — https://github.com/garrytan/gbrain/blob/b0696ee3b29209fa5beb302d55e3f60cf647b19f/rust/crates/gbrain-store/src/vectors.rs#L489
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-03.json`.

**Attribution:** Inherited validation behavior. It merits must-fix priority because a claimed engine member changes refusal into successful empty output, not merely because the input is unusually large.

**Evidence:** src/core/rust-engine/store-members/vectors.ts:24-27,58-61,89-109,123-128 accepts offset and passes finite Number(o.offset || 0) to the addon without an integer-range check. rust/crates/gbrain-napi/src/families/vectors.rs:16-26 forwards resolved options to Store::search_vector. rust/crates/gbrain-store/src/vectors.rs:1560-1572 loads the index and dispatches to search_chunks. Lines 1345-1352 unconditionally call search_chunks_by with forced_scan_path(). Lines 1373-1375 resolve the offset, and 463-489 explicitly permit float-to-usize saturation. Lines 1387-1389 select the empty-index branch before scan-path selection can affect the result. Lines 1411-1416 apply skip(offset) and take(limit) to the empty hit list. The final TypeScript adapter maps the empty result array unchanged. The complete supplied dispatch path therefore establishes the empty-index outcome without relying on unknown populated-scan internals.

**Scenario:** Use an otherwise admissible searchVector call with a valid query embedding, the supported default embedding column, accepted caller policy, limit=20 and offset=1e21 on a healthy empty vector index. The adapter preserves 1e21. In resolve_offset, adding 100 leaves the same finite integral binary64 value. The fractional, nonfinite and negative checks all pass, and casting to usize saturates on supported 64-bit targets. The unconditional search_chunks wrapper forwards to search_chunks_by, which resolves the offset before checking the empty index. It then constructs an empty hit list and returns []. The reference statement binds a final OFFSET beyond PostgreSQL bigint range; the initial candidate LIMIT is also unrepresentable before any planner adjustment. This is a deterministic successful-result versus refusal discrepancy, not a ranked-search quality difference or a number-formatting error.

**TypeScript/reference:** src/core/pglite-engine.ts:1895-1904,1913-1927 and src/core/postgres-engine.ts:1902-1919,1931-1934 pass the offset into the shared statement. src/core/search/vector-statement.ts:393-398,456-459,498,510,531,552,564-589 binds candidate LIMIT, final LIMIT and OFFSET. The index-walk candidate additionally uses explicit ::int casts. PGLite can replace the requested inner limit at src/core/pglite-engine.ts:1915-1917, but that does not make the original final OFFSET representable. The exact driver error text, SQLSTATE, first failing parameter and selected execution form were not observed.

**Proposed fix, test first:** First add searchVector differential tests with offset=1e21 on empty and small populated stores using a known-valid embedding and supported default configuration. Capture the actual PGLite and Postgres refusal contracts, including code and message. Add cases around the representable boundaries of each applicable SQL parameter type, including candidate-window arithmetic and a tiny positive fractional offset such as Number.EPSILON whose fraction disappears when 100 is added. Validate the raw offset as well as any computed candidate limit before conversion. Return the corresponding typed StoreError, following StoreError::invalid where it matches the established contract. Do not impose an unconditional int4 ceiling on statement forms that accept bigint, and do not treat saturation as successful validation.

**Verification and limits:** confirmed_source_mismatch

**Confidence:** high for the source-level discrepancy and empty-index result

#### [note] ASTRA-007 — Public searchVector.stale follows PGLite but disagrees with the Postgres reference for pages with newer timeline entries

**Evidence location:** `rust/crates/gbrain-store/src/vectors.rs:1425` — https://github.com/garrytan/gbrain/blob/b0696ee3b29209fa5beb302d55e3f60cf647b19f/rust/crates/gbrain-store/src/vectors.rs#L1425
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-03.json`.

**Attribution:** Inherited reference-dialect disagreement. Rust already follows PGLite. No new production behavior regression was introduced by the extraction, and a Rust-only correction cannot be prescribed until the reference contract is settled.

**Evidence:** rust/crates/gbrain-store/src/vectors.rs:1421-1439 reads the latest timeline entry and emits stale. src/core/rust-engine/store-members/vectors.ts:123-128 spreads the Rust row into rowToSearchResult. src/core/utils.ts:585-597 explicitly sets stale: Boolean(row.stale). The mapper therefore does not discard or recompute this flag.

**Scenario:** Return the same eligible vector-search hit on all engines for a page whose latest timeline entry was created strictly after the page's updated_at timestamp. Rust computes stale=true. PGLite projects true through the corresponding timestamp comparison. The Postgres statement instead projects literal false. The shared TypeScript mapper copies Boolean(row.stale), so the disagreement survives at the public SearchResult boundary. The difference is deterministic metadata on an otherwise identical hit, not an allowed ranking variation.

**TypeScript/reference:** src/core/search/vector-statement.ts:479,575-584 selects the timestamp comparison for PGLite and literal false for Postgres. src/core/pglite-engine.ts:1927-1928 and src/core/postgres-engine.ts:1916-1918,1934 map their search rows through rowToSearchResult. src/core/utils.ts:596 preserves the projected distinction.

**Proposed fix, test first:** First add a three-engine searchVector case with the same qualifying page and deterministic timestamps, asserting the complete public SearchResult.stale value. Include controls for no timeline entry, an older entry and an equal timestamp. Establish whether PGLite's computed flag or Postgres's literal false is the intended engine-neutral contract, and whether any difference is explicitly sanctioned. Resolve the TypeScript reference disagreement and align Rust with the chosen contract. Do not blindly change Rust to false or excuse deterministic metadata drift under ranked-list tolerances.

**Verification and limits:** confirmed_source_difference_reference_contract_unresolved

**Confidence:** high for the public-boundary source difference; intended cross-dialect contract unresolved


