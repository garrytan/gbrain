Ran on claude-opus-5-5, not Gemini (the schedule's Gemini model key fell back to Opus)

# Cross-model review: Rust engine tests, CI gates, and the member write rechecks

## TL;DR

- The Rust engine's tests and CI gates catch a missing addon and most crashes. But some tests pass when the Rust engine refuses work, and some only report a problem without failing the build.
- 1 must-fix: on master, the engine parity test counts every typed refusal from the Rust arm as a pass, with no limit on the number.
- 9 should-fix: 6 in the tests and CI gates (F1, F2, F4-F7), and 3 in the member write rechecks on `vorflux/m8-m9-extract-stubs` (P1-P3).
- The B2, C2, D2 and F2 rechecks mostly work. Injected bugs in B2, D2 and the owner-only recheck made their tests fail. An injected bug in the C2 visibility recheck did not make any test fail (P1).

We learned that the Rust gates pass when the Rust engine refuses work, and only report quality and privacy differences. You should port the refusal pins to master and make the nightly pre-gate fail on a verb difference, starting with the MCP privacy case.

Model: claude-opus-5-5

## Refs reviewed

| Ref | Full SHA |
|---|---|
| `master` | `f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088` |
| `rust-engine/main` (trunk) | `c75cce9076c3f7904c038c7b87e30f9d8023a921` |
| `vorflux/m8-m9-extract-stubs` | `d7947ebc4532727a98e838e31c8a1ce1d155c96a` (base `4ff8cc2cc1`) |

The last fetch was at 2026-12-07 about 01:50 UTC. No ref changed during the review.

## Findings

### F3: master engine parity accepts any number of typed refusals from the Rust arm

- Rank: must-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/engine-parity/harness.ts#L457
- Failure scenario: `checkRustArm` (L441) gives every reached member the Rust capability (L452). When the Rust arm returns a typed refusal, the harness increments `tally.refused` and passes the case (L457-468). Suppose a change makes the Rust engine refuse a member it used to serve, for example `put_page` or `search`. Every parity test still passes. The refusal oracle comes from the production lists `RUST_ENGINE_MEMBERS` and `STORE_MEMBERS` (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/engine-parity/rust-arm.ts#L21), so the code under test also decides what a valid refusal is. The lane verdict needs only `cases > 0` for the Rust arm line (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/scripts/ci-rust-addon-lane-verdict.ts#L146). So a Rust arm that refuses nearly everything is still a green lane.
- Fix: port trunk's per-file refusal pins to master (`test/engine-parity/rust-tally.tsv` and `checkRustTally`, https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/test/engine-parity/harness.ts#L708). Trunk regenerates the pins with `--write` from the code under test (https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/test/engine-parity/rust-tally.ts#L14). So also require a CODEOWNER review on any change to the pin files, or add a CI check that fails when a "served" count goes down. I checked that a throw in `afterAll` makes `bun test` exit 1, so trunk's pin check is not vacuous.

### F1: the nightly pre-gate's Rust status ignores memory verb differences, including the MCP privacy case

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/scripts/engine-pregate.ts#L1207
- Failure scenario: `rustStatus` checks only the import and get smoke steps (L1217) and LongMemEval. The doc comment says "Quality numbers and verb differences stay report-only" (L1175-1179). `besidesKnownGap` (L1189-1205) checks only that the verb suites ran. The pre-gate classifies the case `never leaks private facts to remote callers` (`FENCE_CASE`, L459, `classifyCases` L464-477), but a `differ` result on it does not change the status. `test/memory-verbs-conformance.test.ts` runs on PGLite only (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/memory-verbs-conformance.test.ts#L33). So if the Rust engine returns a private fact to a remote MCP caller, the nightly stays green.
- Fix: make `rustStatus` fail on any `differ` result, or at least on the fence case. Run the memory verbs conformance suite on the Rust arm in a required job.

### F2: the pre-gate smoke passes on any exit code 0 and ignores search and list

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/scripts/engine-pregate.ts#L387
- Failure scenario: `import: step(imp, () => null)` (L387) passes on any exit 0, so an import that writes zero pages passes. `importSmoke` checks search and list (L388-390), but `rustStatus` does not read them. The workflow says "Report only: no metric, verb check, init refusal or smoke result fails this workflow" (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.github/workflows/engine-pregate-nightly.yml#L10). `scripts/engine-pregate-baseline.json` is a normal editable file. So a Rust build whose search returns nothing is not caught by the pre-gate.
- Fix: check the import's page count, and make `rustStatus` read the search and list results. Put a CODEOWNER on the baseline file.

### F4: CLI parity has no limit on refused commands

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/rust-cli-parity.serial.test.ts#L287
- Failure scenario: a refused command returns early as a pass (L287-291). A refused setup write switches the case to the mirror engine (`useMirror`, L254-256). `scripts/require-executed-tests.ts` checks only that some test ran. So a Rust CLI that refuses most commands still passes CLI parity. The `describe.skipIf` at L241 and L404 is covered by `GBRAIN_TEST_REQUIRE_RUST_ADDON` (L55-56), so a missing addon is caught. A refusing addon is not.
- Fix: add a refusal pin per command, the same as the F3 fix, and fail when the number of served commands goes down.

### F5: the Rust private-reads test does not run when access, MCP or search code changes

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.github/workflows/rust-engine.yml#L75
- Failure scenario: `test/rust-engine-private-reads.test.ts` imports `src/core/search/private-visibility.ts`, `src/core/access/caller.ts`, `src/core/access/members.ts` and `src/mcp/dispatch.ts` (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/rust-engine-private-reads.test.ts#L31). The `pull_request` paths (L75-108) and `push` paths (L111-131) of `rust-engine.yml` do not include `src/core/access/**`, `src/mcp/**` or `src/core/search/**`. The daily cron runs only the checks job. `rust-addon-required.yml` lists "Files that load the addon and that no other workflow runs" (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.github/workflows/rust-addon-required.yml#L200), and this file is not in the list. So a PR that changes private-visibility rules can merge without the Rust private-reads test running.
- Fix: add those three path globs to both path lists in `rust-engine.yml`, or add the test file to the list in `rust-addon-required.yml`.

### F6: the injected-bug audit cannot be reproduced

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/c75cce9076c3f7904c038c7b87e30f9d8023a921/internal/docs/research/rust-test-audit.md#L4
- Failure scenario: the audit says it ran on a "local scratch branch that was never pushed" (L4). It reports "23 of 29 reachable mutants caught (79%)" (L37), with M29 unreachable (L89). Round 2 on `rust-engine/test-audit-r2` (`bccbc0e30b`) reports 23 of 29 plus 4 of 9 new. No mutant patches, runner script or CI job exist in the repo. So nobody can check a later claim that the tests now catch 29 of 29, and a test change that stops catching a mutant is not detected.
- Fix: commit the mutant patches and a runner script, for example under `test/mutants/`. Run them in a scheduled job that fails when a caught mutant is no longer caught.

### F7: /ship review leaves out the golden files

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/.gstack/ship-policy.json#L26
- Failure scenario: `review_exclude_paths` (L26-30) includes `docs/**`, `rust/docs/**`, `test/fixtures/goldens/**` and the 3 Rust keyword fixtures. Goldens are regenerated with `GBRAIN_TEST_UPDATE_GOLDENS=1` (https://github.com/garrytan/gbrain/blob/f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088/test/cli-goldens.test.ts#L18). gstack keeps an excluded file in review only when code names its full path. `test/helpers/golden.ts` joins golden paths at run time, so most goldens stay excluded. So a PR can change CLI behavior and regenerate the goldens to match, and the /ship reviewer never sees the golden diff. The keyword fixtures are lower risk, because the keyword-goldens job checks them against PostgreSQL 18.6.
- Fix: remove `test/fixtures/goldens/**` from `review_exclude_paths`, or have /ship print a one-line notice when a PR changes a golden file.

### P1: no test covers the C2 visibility recheck on an existing page

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/src/core/enrichment-stub-write.ts#L238
- Failure scenario: the C2 test "an existing page made private to another member while the call runs" (https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/test/engine-parity/member-write-rechecks.test.ts#L295) makes the page private with `putPage` (L303). That changes the page revision, so the existing revision check refuses the write first. I replaced the `stub.mustRead && remoteTargetHidden(...)` line at L238 with a no-op and ran `bun test test/engine-parity/member-write-rechecks.test.ts -t C2` on PGLite. Both C2 tests still passed. So a change that hides an existing page without a new revision (a folder rule, a group membership change, owner-only on the source, or a privacy setting) is not tested. If the recheck breaks, a caller can add a timeline entry and backlink to a page it can no longer read.
- Fix: add a C2 case that hides the page with no revision change, for example a folder rule or an owner-only change on the source while the call runs. Confirm that the case fails with the L238 check removed.

### P2: an owner change is not serialized by the source row lock, but the B2 comment says it is

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/src/core/persistence/page-visibility.ts#L232
- Failure scenario: the comment on `folderReadersStillHold` (L229-233) says the caller holds the source row lock, so "a source federated, or an owner changed, while the call ran refuses here". But `setOwner` only calls `engine.setConfig(OWNER_MEMBER_KEY, member)` and takes no source lock (https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/src/core/access/owner.ts#L157). So an owner change can commit after the recheck reads the owner and before the write commits, and the write is not refused. The result is the same as "write, then owner change", so the impact is low. The B2 owner test uses a seam (`changesDuring`), so it cannot reach this window. The risk is that a later change relies on the comment.
- Fix: make `setOwner` take the same lock (for example the default source row, `FOR UPDATE`), or correct the comment to say an owner change is read at recheck time and is not serialized.

### P3: extract_entities drops the `secrets_redacted` notice

- Rank: should-fix
- Model: claude-opus-5-5
- Permalink: https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/src/core/ops/extraction.ts#L90
- Failure scenario: `extract_entities` keeps only `.params` from `screenWriteSecrets(ctx, 'extract_entities', { text, source_slug })` and drops the `redacted` result. `put_page` returns `secrets_redacted` when it redacts text (https://github.com/garrytan/gbrain/blob/d7947ebc4532727a98e838e31c8a1ce1d155c96a/src/core/persistence/page-mutations.ts#L312). So a remote caller that sends a secret in `extract_entities` gets stubs with the secret redacted and is not told. The caller can think the stored text matches what it sent.
- Fix: return `secrets_redacted` in the `extract_entities` reply in the same shape as `put_page`, and add the field to the existing F2 redaction test.

## Labels B2, C2, D2, F2

The labels are not in the commit messages. They appear in the "Contract (X)" comments of `test/engine-parity/member-write-rechecks.test.ts` and in the D2 comments in `src/core/enrichment-service.ts` (L410 and L555). All 4 labels are on `vorflux/m8-m9-extract-stubs`. The test file is pinned `0 0` in both `rust-tally.tsv` and `rust-managed-tally.tsv`, and its expects run directly on every arm, not through `checkRustArm`.

### B2: a member's new page takes the source's sharing as it is when the page is saved

- Commit: `3b2d83bf30`. A source federated, or an owner changed, during the save refuses with `revision_conflict`. A source made owner-only refuses with `page_not_found`.
- `folderReadersStillHold` reads the default-source writer again inside the write (page-visibility.ts L236-242). `grantStillHolds` in `enrichment-stub-write.ts` locks the source row and calls `ownerOnlyWriteStillAllowed`.
- Injected bug 1: I disabled the `writerStamp && unstampedCreate` branch (page-visibility.ts L242). 3 B2 tests failed: put_page on a federated source, extract_entities on a federated source, and the owner change.
- Injected bug 2: I removed `ownerOnlyWriteStillAllowed` from `grantStillHolds`. The extract_entities owner-only test failed. The put_page owner-only test passed, because put_page has its own check.
- Gap: P2.

### C2: the timeline entry and backlink extract_entities adds to an existing page are checked at the write

- Commit: `09584b337b`. `existingEntityTarget` (enrichment-stub-write.ts L105) runs only for unmanaged writes. Managed timeline writes go through the page mutation door. `onWrittenStub` checks `mustRead` at L238.
- The key-revoked test exercises `grantStillHolds`.
- An existing entity outside the allowed prefix now fails the whole call. That is acceptable, because the batch reply reports "N of M written".
- Gap: P1. The visibility recheck at L238 has no test that fails without it.

### D2: no backlink for a source page the caller cannot read

- Commit: `90796fe023`. Unmanaged path: after `addLink`, the link closure checks `remoteTargetHidden` on the source page again and throws to roll back. `backlinkCreated` stays false.
- Injected bug: I replaced the recheck in `enrichment-service.ts` with a no-op. Both D2 tests failed. `remoteTargetHidden` treats a missing page as not hidden, so the test does reach the recheck: the source page is created hidden during the call.
- Managed path (L555-558): only the reply is masked. I did not verify whether publication still writes the link row to the now-hidden source page. This is a note, not a finding.
- The small window on the source page key is serial-equivalent, so it is not a finding.

### F2: extract_entities screens its text and source slug for secrets

- Commits: `af9fdab4d7` (the text) and `d7947ebc45` (the source slug too).
- `extraction.ts` L90 screens `{ text, source_slug }` and uses the screened source slug everywhere. Remote callers are screened. Local callers are skipped, the same as put_page. The only caller of `enrichEntities` is `extraction.ts`. `extractAndEnrich` passes no ctx.
- The tests are not vacuous: they cover block, redact on a new stub, redact on an existing page's timeline entry, and the source slug.
- Gap: P3.

## Checks not done

- No CI runs were triggered or read. All CI claims come from reading the workflow files.
- No full test suites ran. Only the B2, C2 and D2 blocks of `member-write-rechecks.test.ts` ran, on PGLite, with the injected bugs above. Each injected bug was reverted with `git checkout`.
- The Rust addon was not built. No test ran on the Rust arm.
- No Postgres ran. The Postgres arm and the keyword-goldens job were not checked.
- No paid providers were called.
- No Gemini model was used. The review ran on claude-opus-5-5.
- The injected-bug audit (F6) was not run again.
- `gstack-review-plan` was not run, so F7 comes from reading the policy and gstack's docs.
- A direct run of the `extract_entities` redaction path (P3) failed with a `js-yaml` import error in a worktree without `node_modules`, and was not retried. P3 comes from reading the code and the F2 tests.
- The managed D2 link row (see D2) was not checked.
