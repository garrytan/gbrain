## rust-engine/lint-ratchet

**Audited SHA:** `e201ba16328f961d2dd16eeaa7832f5a70f74fe8`
**Actual reviewer model:** `gpt-6.3-astra`
**Target:** https://github.com/garrytan/gbrain/tree/rust-engine/lint-ratchet
**Pinned master:** `b1ec66219681726e274dabcfa29db5be33ff1f49`

**Provider assessment:** {"verdict": "not-ready-to-land", "must_fix": 0, "should_fix": 6, "notes": 2, "summary": "The branch strengthens lint enforcement without an identified engine-runtime regression. Address the concrete checker defects, supply the mandatory changelog fragment and obtain exact-head parity and output evidence before landing.", "method": "Read-only static review of the supplied authored diff and verification evidence; no code or tests executed."}

### Gate checks

- **1 exact head parity:**
  - **status:** unverified
  - **evidence:** Head e201ba16328f961d2dd16eeaa7832f5a70f74fe8 has zero check runs and zero commit statuses, state pending. No tests were run.
- **2 byte identity:**
  - **status:** unverified
  - **evidence:** No exact-head CLI/JSON, MCP or Markdown comparison results were supplied. Attribute-only runtime edits are not proof of byte parity.
- **3 no open must fix:**
  - **status:** pass
  - **evidence:** No proven production, existing-test, brain-data or secret-loss blocker was identified. The missing mandatory release artifact remains a separate landing requirement.
  - **external review status:** unverified: no associated PR found; model pass covers this audit findings only
- **4 source size:**
  - **status:** pass
  - **evidence:** 641 authored source lines (+590/-51), versus approximately 15000 allowed. Current-master two-dot source size is 905; no inherited unlanded target was identified.
  - **method:** added+deleted for .rs/.mjs/.ts/.js/.sh/.py/.tsx/.c/.h; exclude test/tests/fixtures/generated path segments and .test/.spec suffixes. Cargo/workflow configs and TSV baselines counted separately, not source.
  - **authored:**
    - **added:** 590
    - **deleted:** 51
    - **changed:** 641
    - **net:** 539
  - **current master tree:**
    - **added:** 641
    - **deleted:** 264
    - **changed:** 905
    - **net:** 377
  - **inherited unlanded source:** 0
  - **stack evidence:** No other target SHA is ancestor; own independent lint-ratchet history merges master; nearest common pushed-master ancestor 58c3720a4be336d59f52d26f26e7821240fbde82
- **5 no master undo:**
  - **status:** pass
  - **evidence:** Pinned master b1ec66219681726e274dabcfa29db5be33ff1f49 is not an ancestor. All 28 master-only paths equal merge-base 58c3720a4be336d59f52d26f26e7821240fbde82 at head; authored/master path intersection is empty. No merge was executed.
- **6 ci enforcement:**
  - **status:** partial
  - **evidence:** .github/workflows/rust-engine.yml:85,142,146,191,245–271,289,312–315,360–362 selects the relevant paths, runs both scanner modes and denies Clippy warnings. All three workspace crates opt in; standalone benches are excluded. Scanner gaps remain and actual execution is unverified.
  - **required branch protection:** not separately queried in this target audit; process audit covers global rules

### Size and ancestry evidence

- **source counts:**
  - **authored:** 641
  - **current master two dot:** 905
  - **inherited unlanded:** 0
  - **authored files:** 44
  - **tree differing files:** 72
  - **stale master only files:** 28

### Coverage limits

- Static/read-only audit only; no checkout, build, target code execution, tests, fixes, or PR operations. All reviewed code came from verified pinned Git objects, not the working tree.
- All 44 authored files (+793/-55 all types), full changed functions and the complete new scanner/table supplied to Astra; all authored hunks checked. 28 unrelated stale-master-only paths inventoried/classified but their full deletion/change bodies were not separately reviewed as new code; head equals merge-base for every such path.
- Broader existing runtime/TypeScript parity coverage is not exhaustive: four explicit TypeScript SQL/reference files plus one existing access-member parity test and NAPI error helper provided. Existing unmodified source outside changed functions/references not fully reviewed.
- Scanner itself, self-tests, short-write, symlink, Unicode and path-collision examples were not executed. Findings are source-contract/static traces; real CI behavior and rustfmt interaction remain unverified.
- Exact-head GitHub check-runs total_count0, commit status total_count0/state pending, and no PR found by head branch. No external review threads or final PR labels/body could be verified; no green claim.
- No git merge performed, no merge-tree write; no exact merge-conflict result claimed. Authored/master path overlap empty, proving stale differences do not constitute authored reverts.
- First Astra request reached output token ceiling (status incomplete/max_output_tokens); retained as raw evidence, never treated as completed clearance. Second request completed and governs all final severities.
- No independent second-family model coverage claimed; provider returned gpt-6.3-astra for both requests. Model discovery response is saved.

### Findings

#### [should-fix] LR-001 — Required changelog fragment is absent

**Evidence location:** `changelog.d/README.md:5` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/changelog.d/README.md#L5
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** The 44-path authored diff contains no changelog.d addition. README lines 3–8 require one even for tests-only PRs.

**Scenario:** Landing this branch without a fragment omits its lint changes from the release notes.

**TypeScript/reference:** RUST_ENGINE.md:68,447; repository process requirement, not a TypeScript runtime contract.

**Proposed fix, test first:** Check for a branch-specific fragment in the authored inventory, then add changelog.d/rust-engine-lint-ratchet.md describing the CI changes.

**Verification and limits:** Verified complete authored path inventory has no changelog.d addition; head changelog.d/README.md:5-8 and pinned-master RUST_ENGINE.md:68,447 require fragments. Existing rust-engine-review-traps-docs fragment is inherited, not branch-specific.

**Confidence:** high

#### [should-fix] LR-002 — A short write can replace the baseline with incomplete contents

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:195` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L195
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** Line 195 ignores writeSync's returned byte count; lines 196–202 synchronize and rename without verifying completeness.

**Scenario:** During --write, a successful partial write followed by successful synchronization and rename replaces the previous TSV with a truncated file, potentially losing reviewed notes and ceilings.

**TypeScript/reference:** Node fs.writeSync byte-count contract; tooling only, no TypeScript engine equivalent.

**Proposed fix, test first:** First inject a short write and assert the complete UTF-8 table survives or the original remains unchanged. Write a Buffer in a checked loop, rejecting zero progress before rename.

**Verification and limits:** Verified full writeTable body: one writeSync(fd,string) at head line195, ignored return; fsync then rename at196-202; no completion loop. Source-contract verification only; no injected short write executed. Node fs.writeSync returns bytes written: https://r2.nodejs.org/docs/v26.12.1/api/fs.html .

**Confidence:** high

#### [should-fix] LR-003 — Symlink invocation can silently skip the entire checker

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:448` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L448
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** Line 36 derives SCRIPT from import.meta.url; line 448 compares it against resolve(process.argv[1]), which does not resolve symlinks.

**Scenario:** Invoke Node through a symlink to the script against a tree containing an unlisted s.trim(). If Node canonicalizes the ESM entrypoint but retains the lexical argv path, main never runs and the process can exit successfully.

**TypeScript/reference:** Node ESM entrypoint semantics; no TypeScript engine equivalent.

**Proposed fix, test first:** First spawn both real and symlinked entrypoints against an over-ceiling fixture and require exit 1 from both. Compare canonical paths while preserving import-only behavior.

**Verification and limits:** Verified SCRIPT=fileURLToPath(import.meta.url) at36 and lexical resolve(argv[1]) comparison at448; realpathSync is not used for entrypoint. Invocation-dependent Node ESM behavior supported by documentation search; no subprocess reproduction, no assertion of standard CI failure.

**Confidence:** medium-high; invocation-dependent, not demonstrated for standard CI

#### [should-fix] LR-004 — Distinct POSIX source paths can overwrite each other's counts

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:124` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L124
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** Line 124 unconditionally replaces backslashes with slashes. Line 127 uses Map.set rather than detecting a duplicate normalized key.

**Scenario:** On POSIX, put two s.trim() calls in a/b.rs and one in the distinct filename a\b.rs. Both become the same key; the later count of one can pass a ceiling of one despite the first file exceeding it.

**TypeScript/reference:** Scanner enforcement for SQL trim hazards such as src/core/engine-sql/entity-keys.ts:67; not an observed engine mismatch.

**Proposed fix, test first:** First add a POSIX fixture containing both paths and require refusal or distinct counts. Normalize only native separators and reject paths that cannot be represented unambiguously in the TSV.

**Verification and limits:** Verified walk sorts names at98, normalizes every backslash at124 and overwrites Map entries at127. POSIX a/b.rs and literal a\b.rs collide in static trace, later smaller positive count overwrites earlier larger count. No fixture executed; no actual colliding files claimed in head.

**Confidence:** high

#### [should-fix] LR-005 — Rust lexical whitespace can hide otherwise recognized method calls

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:77` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L77
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** Lines 50 and 77 use JavaScript \s instead of Rust Pattern_White_Space. U+0085, U+200E and U+200F are Rust lexical whitespace absent from JS \s.

**Scenario:** In a new file, s.trim(
) with an actual U+0085 between parentheses is a valid zero-argument Rust call. JavaScript's whitespace matcher rejects that character, so the scanner counts zero and its check passes.

**TypeScript/reference:** src/core/engine-sql/keyword-pages.ts:24–25 and entity-keys.ts:67 illustrate the JS/SQL semantics the ratchet is intended to protect.

**Proposed fix, test first:** First add cases with each differing whitespace character around the method and inside parentheses for both methods. Use one Rust lexical-whitespace predicate in matching and argument detection.

**Verification and limits:** Verified JS whitespace matching at50,77 and unchanged stripRust preserving lexical separators. Rust reference lists U+0085/U+200E/U+200F as lexical whitespace: https://doc.rust-lang.org/reference/whitespace.html . No fixture executed and no whole-CI bypass asserted; rustfmt interaction unverified.

**Confidence:** high for scanner behavior; independent rustfmt enforcement unverified

#### [should-fix] LR-006 — Unrecognized root syntax can direct --write at the wrong checkout

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:422` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L422
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** Lines 422–423 recognize only the separate --root token; lines 424–432 independently select modes without validating unknown or conflicting arguments.

**Scenario:** A maintainer runs --root=/tmp/fixture --write expecting to update the fixture. The unsupported root option is ignored and the default checkout's baseline can instead be rewritten.

**TypeScript/reference:** Script usage at lines 23–27; no TypeScript runtime counterpart.

**Proposed fix, test first:** First assert malformed root options, unknown flags and conflicting modes exit 2 without modifying either checkout. Parse and validate arguments before any filesystem operation.

**Verification and limits:** Verified argv parser at421-434 ignores unknown tokens, recognizes only exact --root, then independently executes --write. --root=... is unsupported but not rejected; default root may be rewritten. No command executed; documented --root <dir> remains supported.

**Confidence:** high; robustness defect, not a violation of documented --root <dir> syntax

#### [note] LR-007 — New dead-code reasons incorrectly describe production keyword callers

**Evidence location:** `rust/crates/gbrain-store/src/keyword/rank.rs:15` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/crates/gbrain-store/src/keyword/rank.rs#L15
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** The new reason says 'only the golden tests use these until the keyword members call them'; facts.rs:2186–2193 calls to_tsvector_in, ts_matches and ts_rank_cd. keyword/tsearch.rs:26 repeats the rationale.

**Scenario:** A reviewer relying on the new reason would conclude ranking is used only by golden tests, although production duplicate search already calls it.

**TypeScript/reference:** src/core/engine-sql/keyword-pages.ts:44–48 provides production keyword-query context; the contradiction is established directly by the Rust caller.

**Proposed fix, test first:** Check which individual items still require suppression with Clippy, narrow the existing allows where possible, and describe the actual remaining unused surface.

**Verification and limits:** Verified newly added reason at rank.rs:15 and tsearch.rs:26; production facts.rs:2189-2191 calls to_tsvector_in/ts_matches/ts_rank_cd. Existing broad allowances predate branch; no runtime regression attributed.

**Confidence:** high

#### [note] LR-008 — ASCII word boundaries overcount Unicode identifiers

**Evidence location:** `rust/scripts/check-text-rule-ratchet.mjs:91` — https://github.com/garrytan/gbrain/blob/e201ba16328f961d2dd16eeaa7832f5a70f74fe8/rust/scripts/check-text-rule-ratchet.mjs#L91
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-response-02.json`.

**Evidence:** The /\bis_whitespace\b/g expression treats é as a non-word character, unlike Rust identifier continuation rules.

**Scenario:** The valid Rust declaration fn is_whitespaceé() {} in an unlisted file contributes one is-whitespace occurrence and makes the scanner fail despite containing no such standalone identifier.

**TypeScript/reference:** No engine equivalent; the existing lexical helper in rust/scripts/check-store-boundaries.mjs:43–44 already recognizes Unicode identifier characters.

**Proposed fix, test first:** First test Unicode prefixes and suffixes alongside genuine char::is_whitespace paths. Match Rust identifier boundaries rather than JS ASCII word boundaries.

**Verification and limits:** Verified /\bis_whitespace\b/g at91; shared lexer uses Unicode ID_Continue at check-store-boundaries.mjs:43-44. JavaScript ASCII word boundary differs from valid Rust identifier suffix é. Static example only.

**Confidence:** high


