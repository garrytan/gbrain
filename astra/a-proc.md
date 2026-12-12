## Process

**Audited SHA:** `b1ec66219681726e274dabcfa29db5be33ff1f49`
**Actual reviewer model:** `gpt-6.3-astra`

**Provider assessment:** REQUEST_CHANGES

### Gate checks

- **parity exact head:**
  - **status:** FAIL_AS_REQUIRED_PROCESS_GATE
  - **assessment:** The PR checkout defaults to the synthetic merge tree. Canonical static coverage, actual-call checks on returned scenarios, typed refusal validation and per-file participation proofs exist, but exhaustive successful claimed-method parity tied to the literal PR head is not established.
  - **missing addon:** ENFORCED_IN_SHOWN_REQUIRED_JOB
  - **provider evidence:** GET github-addon-master-run.json and github-master-checks.json record rust-addon-required success at b1ec66219681726e274dabcfa29db5be33ff1f49, run 48926131027, job 150476951699. GET github-addon-pr11319-run.json records success associated with PR head c78a61e7ea6957dfb7ecca4f36585f8105640f49. These are provider conclusions, not checkout logs or per-method receipts.
- **byte parity:**
  - **status:** FAIL_AS_REQUIRED_BYTE_GATE
  - **cli json:** Proven comparator false negatives for deterministic representation and certain fractional changes. Individual no-engine and unidentified refusal paths also return without failure.
  - **plain cli:** Comprehensive required non-JSON stdout comparison is not demonstrated.
  - **mcp:** Remote access testing is listed at .github/workflows/rust-addon-required.yml:155. Complete deterministic Rust-versus-TypeScript MCP response bytes, including content, structured output and metadata, are not demonstrated.
  - **markdown:** No complete required cross-engine markdown byte comparison is demonstrated. The shared serializer at src/core/markdown.ts:1021-1043 does not prove identical engine-supplied inputs.
  - **reference arms:** Postgres lane membership is statically checked at test/engine-parity/coverage.test.ts:95-106. The general CLI test declares only PGLite and Rust at test/rust-cli-parity.serial.test.ts:59 and removes database URLs at :73. Required end-to-end comparison against both TypeScript engines is not established.
- **no open must fix:**
  - **status:** NOT_ENFORCED_BY_SHOWN_CONTROLS
  - **assessment:** This process audit has seven must-fix findings. Candidate-specific unresolved findings remain unknown. Contributor admission and generated status freshness are not authoritative review-resolution checks.
- **source cap:**
  - **status:** FAIL
  - **finding id:** ASTRA-07
  - **scope:** Required CI enforcement of the approximate per-PR source-churn policy
  - **policy:**
    - **approximate changed source lines:** 15000
    - **measurement:** Added plus deleted source lines, not net growth.
    - **exclusions:**
      - Tests, including embedded test code
      - Fixtures
      - Generated files
      - Documentation
    - **stack accounting:** Report cumulative branch-side, inherited unlanded and incremental changes separately using verified comparison boundaries.
    - **hard threshold established:** false
  - **provider api verdict:**
    - **status:** NO_DEMONSTRATED_REQUIRED_SOURCE_CHURN_GATE
    - **evidence:**
      - .github/workflows/rust-addon-required.yml:40-257
      - scripts/run-verify-parallel.sh:65-277,287-293
      - GET github-rules_branches_master.json
      - GET github-ruleset-24519255.json
    - **assessment:** The active ruleset requires rust-addon-required and verify, among other contexts, but lists no dedicated source-cap context. The supplied addon workflow and verify dispatcher do not demonstrate equivalent enforcement. The approximate size policy remains a human review requirement rather than a demonstrated automated merge condition. Absence of a separately named context alone would not exclude enforcement nested inside another required check.
  - **supporting target metadata:**
    - **mu18:**
      - **head:** 060865e1b3d7da5a8f7e1684da18b31444e91c0b
      - **merge base:** ad47a64a50a6eebc2030f42d9c6c850cef043458
      - **nearest pushed ancestor:** 1878d56532b52c3f70c678911e283c6dae38f879
      - **ancestor branch:** vorflux/mu-unitB
      - **commits behind head:** 47
      - **evidence:**
        - vorflux-mu-r18/source-counts.json
        - vorflux-mu-r18/metadata.json
      - **classification:** Refined source-file churn; embedded Rust-test exclusions not certified.
      - **changed lines in source files:**
        - **cumulative:** 177728
        - **inherited:** 177104
        - **incremental:** 656
        - **incremental added:** 553
        - **incremental deleted:** 103
      - **assessment:** The verified historical boundary establishes substantial inherited source-file churn relative to the incremental change. The cumulative footprint warrants explicit landing-scope review. An exact tests-excluded source-only total is not established.
    - **part8:**
      - **head:** 277a48541387a62209efb96d4e37cf78b1a8e8b9
      - **merge base:** 28174606db0652250697bf188f88f4964e8f21d1
      - **inherited checkpoint:** 75377e32cbabc2ade14d0690c0315de818b8e321
      - **evidence:**
        - vorflux-part8/source-counts.json
      - **classification:** Refined source-file churn excluding the generated plugin file; embedded Rust-test exclusions not certified.
      - **changed lines in source files:**
        - **cumulative:** 15457
        - **inherited:** 5981
        - **incremental:** 9486
      - **assessment:** Near the approximate policy boundary. Neither the classifier nor the approximate threshold establishes a definite violation.
    - **part9:**
      - **head:** 36fedde229980c7541a8998d3951ce9467e5f179
      - **merge base:** 509054b0be1bd1e62d41df5076ad24e3c68595cb
      - **incremental base:** daa3d33ceb06388a81e195a77805c6e7dace8c20
      - **evidence:**
        - vorflux-part9-handoff/meta.json
      - **classification:** Source-only churn under the documented per-target classifier, including explicit subtraction of changed embedded Rust-test lines.
      - **changed source lines:**
        - **cumulative:** 5801
        - **inherited:** 963
        - **incremental:** 4838
      - **embedded rust test lines excluded:**
        - **cumulative:** 335
        - **inherited:** 335
        - **incremental:** 0
      - **assessment:** Below the approximate policy boundary under the supplied classifier. This does not establish required CI enforcement.
  - **counting caveat:** Each cumulative, inherited and incremental value is a separately computed pairwise diff. Editing previously changed lines can make their totals non-additive. Measurements from different classifiers must not be combined.
- **master undo:**
  - **status:** NO_ACTUAL_UNDO_ESTABLISHED
  - **enforcement:** PRESENT_BUT_NOT_REQUIRED
  - **assessment:** The trusted and advisory preservation workflows are PR-event-triggered, not nightly. Their absence from the supplied required contexts is definite. Behind-only drift and two-dot deletions are not classified as undo. The checker detects specified rollback patterns, not every possible semantic reversal.
- **CI enforcement:**
  - **status:** FAIL_INCOMPLETE_ENFORCEMENT
  - **ruleset id:** 24519255
  - **integration id:** 15368
  - **required contexts:**
    - contributor-gate
    - typecheck
    - verify
    - gitleaks
    - semgrep
    - dependency-audit
    - keyless
    - executed-receipts
    - stress-changed-tests / stress-changed-tests result
    - rust-addon-required
  - **configuration:** GET github-rules_branches_master.json and GET github-ruleset-24519255.json establish active enforcement with strict_required_status_checks_policy=false and do_not_enforce_on_create=true. RepositoryRole actor_id 5 has bypass_mode=always and current_user_can_bypass=always. This is a documented configured exception, not evidence it was exercised.
  - **provider records:** At the audited SHA, GET github-master-checks.json contains success records for rust-addon-required, verify and typecheck and two skipped executed-receipts records. GET github-master-status.json contains one successful diagnostic heartbeat, not a complete Actions check inventory.
  - **additional observation:** The keyless job at .github/workflows/harness-check.yml:44 matches a required context in the supplied ruleset despite the advisory header comment. Lines 60-65 intentionally succeed without the external token; lines 130-161 gate measured cross-scope counts when available. It is not a substitute for comprehensive Rust parity.
- **nightly 29 mutants:**
  - **status:** REPORT_ONLY
  - **assessment:** Not a merge blocker. The supplied material does not independently establish the complete 29-mutant implementation or its results.
- **speed default only:**
  - **status:** NOT_APPLICABLE_TO_OPT_IN_MERGE
  - **assessment:** Speed and quality-delta thresholds apply to the later default-on decision under internal/docs/designs/RUST_ENGINE.md:517,817-828. No additional performance merge requirement is proposed.

### Coverage limits

- Read-only assessment of the supplied SHA-pinned text, completed API finding summaries, bounded source accounting and named provider GET snapshots. No target code or tests were run for this audit. Read-only Git and GitHub GET evidence was collected. No native verdict or independent test execution result is claimed.
- Some cited workflow and comparator locations were supplied through completed API summaries rather than complete source listings. The additional full source and live records were used to revise or reject their conclusions. Truncated responses are not verdict sources.
- The provider check records are selected snapshots, not complete PR checkout logs, engine identities, execution receipts or review dispositions. Successful run association does not establish the precise tested tree.
- The supplied configuration proves which contexts are explicitly required. It does not exclude every unknown external merge tool or human review process.
- The full Rust implementations, TypeScript engine implementations, parity scenario corpus, divergence registry and candidate-specific source diffs were not delegated. Product correctness, helper reuse, actual data loss, panic reachability and concrete master reversals remain outside the established findings.
- Source accounting uses the supplied git diff --numstat --no-renames classifier over selected code extensions under src, rust, scripts and packages. It excludes specified test, fixture, generated and dependency paths and test/spec filenames; includes build.rs and benchmark code; and excludes docs, configuration, workflow YAML and SQL. It is bounded path-based accounting, not semantic classification. Unknown historical inheritance remains unknown.
- The filtered receipt validator's shared-lane aggregation is a secondary execution-evidence limitation. The complete receipt-loader and producer behavior was not provided, so no additional definite end-to-end bypass is inferred.
- A design-plan deferral or stale documentation statement alone was not treated as proof of a current implementation defect.
- This correction is limited to ASTRA-07 and the source-cap gate. Other prior findings and gates remain unchanged.
- No code or tests were run for this correction. The target measurements are supplied static Git computations, not independently executed audit results.
- The original target-source-counts.json used broad path and extension classification that included generated files and embedded Rust test modules. Its figures are superseded for source-only reporting and are not used as certified counts.
- The supplied mu18 and part8 refinements do not establish complete embedded-test exclusions. Their reported source-file churn must not be represented as final source-only certification.
- Part9's source-only measurement is bounded by its documented directory, extension and embedded-test classification rules.
- The supplied provider configuration establishes the required context list, not the complete internal behavior of every required context. No specific candidate merge bypass is asserted.
- No numerical tolerance for the approximately 15,000-line policy was supplied. Near-boundary cases require policy interpretation rather than an invented hard cutoff.
- Astra model assertions were checked against pinned source snapshots. Actual-checkout logs, complete claimed-method runtime receipts and per-target review-thread dispositions remain outside PROCESS scope.
- Initial broad target-source-counts.json is preserved as intermediate accounting only. It must not substitute for per-target test/generated-excluded source counts; correction response explicitly supersedes its source-only claims.

### Findings

#### [must-fix] ASTRA-01 — Required PR addon testing defaults to the synthetic merge commit rather than the literal PR head

**Evidence location:** `.github/workflows/rust-addon-required.yml:61` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/.github/workflows/rust-addon-required.yml#L61
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Evidence:** Lines 21-25 select pull_request and master push events. Neither checkout attempt at lines 60-71 specifies a ref. The pull_request default is the synthetic merge commit. The cached addon action derives its build keys from the checked-out tree at .github/actions/cached-rust-addon/action.yml:21-30. GET github-rules_branches_master.json and GET github-ruleset-24519255.json require rust-addon-required with strict_required_status_checks_policy=false. GET github-addon-pr11319-run.json records a successful pull_request run 48912196476 associated with c78a61e7ea6957dfb7ecca4f36585f8105640f49; it does not establish the checkout SHA. GET github-addon-master-run.json records a successful push run 48926131027 at the audited master SHA.

**Scenario:** A branch depends on a correction already on master but absent from its own tree. The synthetic merge includes that correction, so the required PR job can succeed without demonstrating that the submitted head works independently.

**TypeScript/reference:** internal/docs/designs/RUST_ENGINE.md:818; test/engine-parity/harness.ts:368-386. The explicit PR-head checkout pattern already exists at .github/workflows/harness-check.yml:68-83. GitHub Actions pull_request event and actions/checkout default-ref semantics.

**Proposed fix, test first:** TEST-FIRST: add workflow-contract tests covering both checkout attempts, push events and a fixture where the PR head fails but its synthetic merge passes. Explicitly check out github.event.pull_request.head.sha for PR-head parity, use the event SHA for pushes, assert the resulting git HEAD and bind the addon and execution receipts to it. Retain separate merge-tree testing if desired.

**Verification and limits:** Definite workflow checkout-policy mismatch. The supplied provider records establish run association and conclusions, not the actual checkout of the individual PR run. No failing candidate is asserted.

**Confidence:** high

#### [must-fix] ASTRA-02 — Static method coverage and aggregate Rust outcomes do not require successful parity evidence for every claimed method

**Evidence location:** `test/engine-parity/harness.ts:521` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/test/engine-parity/harness.ts#L521
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Evidence:** test/engine-parity/coverage.ts:385-415,424-460,488-510 builds a canonical interface and declaration census. Its Rust cell uses rustRefusal, and coverage is computed from declarations. coverage.test.ts:28-38,89-106 checks freshness, family assignment, declarations, nonempty file discovery and Postgres lane wiring. These are real protections. However, harness.ts:521-542 combines called and declared methods when accepting a terminal refusal and returns before the declared-call assertion at 548-549. Lines 466-480 provide aggregate tally pins, not method-outcome identities. scripts/ci-rust-addon-lane-verdict.ts:142-146 accepts a positive sum of equal, refused and divergent cases; test/scripts/ci-rust-addon-lane-verdict.test.ts:75 accepts refusal-only evidence. scripts/build-rust-engine-status.ts:83-98,199-216,219-231 checks member presence and rendered status freshness, not successful per-method comparisons.

**Scenario:** A case declares methods A and B. An explicitly unsupported option of A causes a legitimate typed refusal before B runs. The refusal is permissible, but B still appears in the static census. If no other successful case exercises B, the generic proof cannot establish parity for B. Exchanging the outcomes of two cases can also preserve aggregate tally counts while losing the only successful comparison for one method.

**TypeScript/reference:** internal/docs/designs/RUST_ENGINE.md:818; test/engine-parity/coverage.ts:18-27,497-505,522-528; recordingEngine and parityTest at test/engine-parity/harness.ts:323-345,402-459; checkRustArm at 514-570. The explicit unsupported-option policy is valid and must remain supported.

**Proposed fix, test first:** TEST-FIRST: construct cases for a served method with no successful comparison, an early permitted refusal hiding a later declaration, exchanged case outcomes with unchanged totals, and a legitimate unsupported option alongside a successful supported-input case. Require the first three coverage deficits to fail and the last to pass. Reconcile the existing canonical served-member inventory with exact-head receipts recording actual calls, case identity, reference arm and comparison outcome. Track unsupported options and approved divergences separately rather than counting every refusal as successful method parity.

**Verification and limits:** Static control-flow and census analysis. No specific currently uncovered production method is established. The complete parity-case corpus and execution receipts were not supplied.

**Confidence:** high for the demonstrated generic proof limitation; medium for whether any current claimed method lacks compensating successful cases

#### [must-fix] ASTRA-03 — Deterministic CLI byte drift is accepted, and complete agent-output byte parity is not required by the demonstrated CI wiring

**Evidence location:** `test/rust-cli-parity.serial.test.ts:300` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/test/rust-cli-parity.serial.test.ts#L300
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Shared root:** cli-parity-serialization-loss

**Evidence:** Lines 88-91 decode output as text. Lines 115-130 normalize UUIDs, timestamps, IDs, clock values and paths and recursively sort object keys. Lines 141-151 permit relative numeric error for every non-integer pair; lines 155-157 parse JSON. Lines 294-304 compare normalized values and exit codes, discarding JSON representation and successful-command stderr. The separate whoami shared comparisons at 409-425 are stronger but limited. .github/workflows/rust-engine.yml:79-187,615-618,920 places the general CLI file in a path-filtered matrix. .github/workflows/rust-addon-required.yml:130-195 schedules targeted suites and engine-parity files, not that general CLI file. GET github-rules_branches_master.json and GET github-ruleset-24519255.json require rust-addon-required but not the filtered addon matrix or a separate byte-parity context. scripts/run-verify-parallel.sh:65-277,287-293 contains no dedicated three-engine output comparison.

**Scenario:** PGLite prints {"a":1,"b":2} and Rust prints {"b":2, "a":1.0} for a deterministic read. The general comparator accepts the differing bytes. A deterministic fractional value changing from 0.5 to 0.5000001 also passes. A CLI-only or markdown-only PR can additionally fall outside the filtered workflow. The demonstrated required lanes do not establish rejection of a changed MCP content block or exported markdown final newline.

**TypeScript/reference:** internal/docs/designs/RUST_ENGINE.md:499,656-657,792,818; TypeScript CLI invocation at test/rust-cli-parity.serial.test.ts:50,88-91,279-282; serializeMarkdown at src/core/markdown.ts:1021-1043; assembleToolResult at src/mcp/dispatch.ts:1198-1209. test/engine-parity/harness.ts:458,553 compares returned observables structurally, not rendered bytes.

**Proposed fix, test first:** TEST-FIRST: require negative controls for reordered keys, whitespace, trailing newlines, numeric spelling, deterministic fractional drift, Unicode escape spelling, omitted versus null fields, unexpected contractual stderr, MCP content and metadata changes, and markdown delimiters. Add workflow fixtures for CLI-only, MCP-only and markdown-only changes. Capture raw deterministic output on the same stabilized fixtures against PGLite, Postgres and Rust. Compare bytes and exit status directly; retain parsed representations for diagnostics. Isolate genuinely volatile fields and ranked comparisons under explicit policies. Require each output suite and reference arm in an unfiltered exact-head job.

**Verification and limits:** The CLI examples follow directly from the supplied comparator arithmetic and normalization. No actual production output mismatch is asserted. Comprehensive required Rust MCP and markdown byte comparisons are not demonstrated.

**Confidence:** high for comparator false negatives and direct wiring omissions; medium for absence of every possible indirect output check

#### [must-fix] ASTRA-04 — An individual CLI command can lose Rust support without failing its parity case

**Evidence location:** `test/rust-cli-parity.serial.test.ts:283` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/test/rust-cli-parity.serial.test.ts#L283
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Shared root:** cli-command-no-engine-success

**Evidence:** Lines 267-275 assert setup state only. Lines 283-290 record no-engine or refused and return without a failing assertion. refusedMember at 160-167 accepts engine_capability_missing even when the member cannot be identified. Lines 232-239 only print the outcome table. Lines 247-258 and 292-293 permit typed setup refusal to replace the full reference with a reduced PGLite mirror.

**Scenario:** Setup selects Rust successfully, but a subsequent read reports Unknown engine type: "rust". Its case records no-engine and returns successfully. A formerly supported command returning an unidentified capability refusal likewise escapes comparison. A reduced mirror can be appropriate for intentionally unsupported setup, but cannot prove the full fixture still works for a claimed command.

**TypeScript/reference:** internal/docs/designs/RUST_ENGINE.md:818 distinguishes claimed support from typed refusal of unsupported operations. The TypeScript PGLite reference is required to succeed at test/rust-cli-parity.serial.test.ts:279-282. The sanctioned option-refusal policy is described at test/engine-parity/coverage.ts:18-27.

**Proposed fix, test first:** TEST-FIRST: simulate successful setup followed by one no-engine command, a newly refused claimed command, a refusal naming the wrong or unknown member, and a refused required setup write. Require failures. Add explicit per-command and setup capability expectations, reject no-engine on every invocation, and permit typed refusals only for documented unsupported cases. Label reduced-fixture comparisons separately and require full setup for claims made against the full fixture.

**Verification and limits:** Proven acceptance paths in the CLI test. Whether any particular existing command has actually regressed is unknown. This is distinct from the missing-addon artifact check.

**Confidence:** high

#### [must-fix] ASTRA-05 — PR-triggered master-preservation checks are present but not required by the active ruleset

**Evidence location:** `.github/workflows/rust-master-preserved-base.yml:19` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/.github/workflows/rust-master-preserved-base.yml#L19
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Evidence:** Lines 6-8 select pull_request_target; lines 23-50 use trusted base code and verify the fetched PR head. The companion .github/workflows/rust-master-preserved.yml:20 is advisory. GET github-rules_branches_master.json and GET github-ruleset-24519255.json list neither Rust master preserved (base) nor Rust master preserved (advisory). GET github-protection.json and GET github-protection-recheck.json both return 404 Branch not protected for classic protection. scripts/run-verify-parallel.sh:65-277,287-293 does not invoke the preservation checker. .github/workflows/test.yml:1702-1704,1731-1742 collects same-workflow receipts in report-only mode, not the separate preservation result.

**Scenario:** A Rust integration cut accidentally restores an earlier version of a master file. The trusted preservation checker detects the rollback, but its failed result is not an independently required context under the supplied configuration, and the shown required aggregators do not consume it.

**TypeScript/reference:** scripts/check-master-preserved.ts:80-119,164-211,317-328; test/scripts/check-master-preserved.test.ts:32-46,108-112,152-173,204-209,380-382. The policy concerns actual reversals of landed changes, not untouched files missing from a stale branch.

**Proposed fix, test first:** TEST-FIRST: model a genuine rollback of a current-master change, an untouched behind-only branch, a valid novel shared-file edit and stale evidence for a previous PR or base SHA. Require a trusted preservation result bound to the intended head and relevant base, published through an enforceable required context or verified fan-in. Assert the live ruleset wiring and refresh evidence when the relevant base changes.

**Verification and limits:** Definite absence of both named preservation contexts from the supplied active ruleset and no preservation fan-in in the shown aggregators. No actual master undo or exercised bypass is established.

**Confidence:** high

#### [must-fix] ASTRA-06 — Contributor admission and generated status freshness do not enforce resolution of must-fix reviews

**Evidence location:** `.github/workflows/fix-wave-gate.yml:56` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/.github/workflows/fix-wave-gate.yml#L56
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Evidence:** Workflow lines 15-18 subscribe to PR metadata and label events rather than review-resolution events. scripts/fix-wave-gate.ts:90-106 accepts same-repository branches without reviewing findings. GET github-rules_branches_master.json and GET github-ruleset-24519255.json require contributor-gate but contain only required_status_checks, with no review-resolution rule or named must-fix context. scripts/run-verify-parallel.sh:86-87 runs check:rust-engine-status. scripts/build-rust-engine-status.ts:68-74 accepts nonempty must-fix states and nonnegative open counts, renders them at 168-184 and checks page freshness at 219-231; it does not require zero open findings.

**Scenario:** A same-repository PR receives a must-fix finding after its CI becomes green. Contributor admission remains satisfied. Even a correctly regenerated status page containing an open item can pass the status freshness check. Neither result establishes resolution of that PR's review finding.

**TypeScript/reference:** TypeScript sameRepo, needsTimeline, decide and runGate at scripts/fix-wave-gate.ts:90-145; validateInputs and renderStatus at scripts/build-rust-engine-status.ts:50-81,83-186. The requested no-open-must-fix policy is separate from contributor-origin eligibility and documentation freshness.

**Proposed fix, test first:** TEST-FIRST: cover an unresolved same-repository finding, a finding added after green CI, resolution, reopening, superseded heads and unavailable review evidence. Implement a required trusted review-state check tied to the candidate SHA and authoritative findings and dispositions. Refresh it on relevant review changes and fail closed when required evidence is unavailable. Keep contributor admission and status generation separate.

**Verification and limits:** The active ruleset and examined TypeScript controls do not implement this policy. Actual outstanding findings on individual candidate PRs cannot be determined from the supplied records.

**Confidence:** high for the supplied enforcement gap; unknown for external review orchestration

#### [must-fix] ASTRA-07 — No demonstrated required source-churn gate enforces the approximately 15,000-line landing policy

**Evidence location:** `.github/workflows/rust-addon-required.yml:40` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/.github/workflows/rust-addon-required.yml#L40
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-source-accounting-correction.json`.

**Evidence:** At audited master b1ec66219681726e274dabcfa29db5be33ff1f49, .github/workflows/rust-addon-required.yml:40-257 contains no PR source-churn accounting. scripts/run-verify-parallel.sh:65-277,287-293 lists the verify checks; lines 185-190 identify module and function size ratchets, not PR additions-plus-deletions accounting. GET github-rules_branches_master.json identifies the required contexts under ruleset 24519255, and GET github-ruleset-24519255.json confirms active enforcement of that context list. Neither response identifies a dedicated source-churn context. The supplied per-target static Git accounting illustrates why cumulative and inherited measurements matter, but the process finding does not depend on establishing an individual candidate's numerical violation.

**Scenario:** A stacked integration PR can present a small incremental change while carrying substantial inherited unlanded work. Reviewers relying on the incremental diff alone would underestimate the proposed landing. Similarly, a balanced rewrite containing 9,000 source additions and 9,000 source deletions represents 18,000 changed source lines despite zero net growth. Neither the addon test job nor the identified size ratchets enforces the requested cumulative PR accounting.

**TypeScript/reference:** Requested landing policy: approximately 15,000 changed SOURCE lines per PR, measured as additions plus deletions, excluding tests (including embedded test code), fixtures, generated files and documentation, with inherited unlanded work reported separately. scripts/check-master-preserved.ts:117-119, as identified in the prior audit, concerns changed path sets rather than this source-line measure. No TypeScript engine behavior is implicated by this process finding.

**Proposed fix, test first:** TEST-FIRST: construct Git-history fixtures for balanced rewrites, excluded paths, *.generated.* files, embedded Rust #[cfg(test)] modules, mixed production/test hunks, renames, verified historical stack ancestors, partially landed stacks and repeated edits to the same lines. Assert independently computed cumulative, inherited and incremental additions-plus-deletions counts; include cases where the pairwise totals do not add up. Then implement a required exact-head CI source-churn check using pinned merge-base and verified stack-boundary SHAs. Publish classifier scope, exclusions, unresolved classifications and all three measurements. Require explicit review of unresolved inheritance or exclusions, define an approved tolerance or exception process for the approximate boundary, and split clearly oversized landings absent an approved exception.

**Verification and limits:** Static supplied Git accounting only. The historical mu18 nearest pushed ancestor is verified, not unknown. The refined mu18 and part8 classifiers report changes in source files, not certified test-excluded source-line totals. Part9 explicitly subtracts embedded Rust-test changes under its documented classifier. No candidate merge outcome, hard-threshold violation, actual master undo or executed test result is asserted.

**Confidence:** High for the missing demonstrated required enforcement and the corrected historical ancestor attribution; qualified for source-only classification where embedded test exclusions remain unverified.

#### [should-fix] ASTRA-08 — The shared microsecond timestamp fixture does not establish equivalent Rust timestamp preconditions

**Evidence location:** `test/engine-parity/harness.ts:220` — https://github.com/garrytan/gbrain/blob/b1ec66219681726e274dabcfa29db5be33ff1f49/test/engine-parity/harness.ts#L220
**Model:** `gpt-6.3-astra`. **Raw provider response:** `raw-final-adjudication.json`.

**Shared root:** parity-microsecond-fixture

**Evidence:** stampUpdatedAt at lines 212-229 describes cases needing two pages in the same millisecond. The Rust branch returns immediately, whereas the PGLite and Postgres branches explicitly assign the requested timestamptz at line 224. Writing pages in chronological order does not guarantee the same millisecond or microsecond separation.

**Scenario:** Two pages should differ only below millisecond precision, with slug order opposing chronological order. The SQL fixtures receive those exact timestamps, but ordinary Rust writes can occur in different milliseconds. A millisecond-truncating implementation could therefore produce the expected order without exercising the intended tie condition.

**TypeScript/reference:** TypeScript stampUpdatedAt and its SQL UPDATE at test/engine-parity/harness.ts:218-225; deterministic ordering requirement at internal/docs/designs/RUST_ENGINE.md:656.

**Proposed fix, test first:** TEST-FIRST: add a controlled same-millisecond, distinct-microsecond ordering fixture with an opposing secondary sort. Demonstrate that a millisecond-truncating test double fails. Provide deterministic Rust clock or test-seeding support and assert the timestamp preconditions on every arm before comparing order.

**Verification and limits:** The helper asymmetry is directly established. Its complete caller inventory and any compensating Rust precision tests were not supplied. No production timestamp defect is asserted.

**Confidence:** high for fixture asymmetry; medium for its effect on complete suite coverage


