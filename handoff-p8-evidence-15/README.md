# Part 8 batch 3 checkpoint evidence

TL;DR: At 5cdd03f586, all 10 gates pass, including verify. Census returns the five previously known failures (2808 pass / 5 fail). Byte-count integration remains blocked pending the merge owner's ruling.

We learned that independent batch commits now match SQL in direct-member tests. The merge owner should rule on the byte-count blocker and repair-busy output ordering before integration.

## Branches

- part8-batch3: 5cdd03f5867b638d582d30d79e4eaf2ab53fef79.
- part8 and part8-links: 7cae05f87a4a159dcd12f7a3408c2016dc77c5a2, unchanged.
- part8-bytecount: 61c3dabfd3ec5bca74f61a8a309a529b24baf157, unchanged and unmerged.
- No master merge and no PR.

## Exact-head checks

| Check at 5cdd03f586 | Result |
|---|---|
| master-preserved, module-size, function-size, raw-sql-ratchet | all rc 0 |
| rust-ci-evidence, store-boundary, store-boundary-tests, postgres-lanes | all rc 0 |
| tsc, full verify | both rc 0 |
| census (after verify) | 2808 pass / 5 fail, rc 123 |
| segmented-body parity | 27 pass / 0 fail; Rust 25 equal and 2 typed refusals |
| PCE, alone on fresh gbrain_test_p8pce16 | 20 pass / 0 fail |
| Rust library tests | 1791 pass / 0 fail / 5 ignored |
| clippy | rc 0; known jobs.rs warning remains |
| key_registry | 1 pass / 1 fail: scan found no declaration of keys::FACT 0x12 |

Census failures: remediation-command-resolution, no-valid-until-write, refresh-barrier-state-audit, schema-error-write-paths, write-attribution-legacy. At cb87613c3f the census had a sixth failure: destructive-SQL guard coverage. b072c5c3d8 removed destructive reset statements without changing assertions; the census now returns to the same five known failures.

## Batch 3 evidence

| Item | Red | Green | Revert-red |
|---|---|---|---|
| facts-arm refusal/deadline catches | recorded in logs/batch3/a-*.log | recorded in logs/batch3/a-*.log | recorded in logs/batch3/a-*.log |
| decided_at NUL per-arm pin | existing difference pinned | 7/0 | not a fix |
| collate-1 | five new cases fail | 10/0 | same five fail |
| NUL error semantics (c), round 2 | 34/4 | 38/0 | 35/3 |
| byte counting, separate unmerged branch | 52/15 | 67/0 | 52/15 |
| manifest batch commits (C) | 26/1, Rust unbound keeps 0 instead of 500 | 27/0 | 26/1, same unbound failure |

Outer-transaction C cases are preservation pins, not fail-first cases. Publication and rewrite are green before and after. Coordinated-write runs on the SQL arms only: Rust stops at the managed_persistence capability refusal. These cases copy caller transaction shapes; they do not run complete import/edit flows. Current Rust callers refuse earlier at stageBatchBytes. Bound catch-and-commit remains a documented Rust/SQL difference; no current caller catches the refusal.

The native page_body integration test passes 20/0 after tightening the caught-refusal assertion. Coverage freshness was regenerated and tested after the first C review found the stale artifact.

## Reviews

- C: independent Codex CLI, `model: gpt-6.3-astra`, `reasoning effort: none`. Count this as one default-effort round, not high effort. Verdict: no blockers, risk 3/10. The same review round's in-family reviewer found stale coverage and transaction documentation findings; both were fixed in 5cdd03f586. C still needs the merge owner's careful read when a PR opens.
- Byte count: independent Codex CLI, gpt-6.3-astra, effort high. Brief records rounds 1 and 2 without resetting the count. It reads all seven changed files (six-file fix plus preceding test commit). Verdict BLOCKER, risk 4/10. No later fix or review starts.
- Blocker: `outline: [{"$serde_json::private::RawValue":"0"}]` shrinks during Rust decoding. At one byte past the accounted limit SQL returns row 0's 22003; Rust returns row 1's 22P05. Scratch probe confirms this against the existing fixed addon. Scratch test removed; no branch edits.
- Both counters include one extra comma byte. The current fixture tests accounted bytes, not actual emitted JSON length. The number-formatting cases and their expected error precedence passed the read.

Seven-row Map/Set check: reviews/d-order-check.md. One finding remains: repair-busy cursor order chooses the run id in missing-manifest text. Master had no stable ordering. Six other rows have no current order-sensitive product output. The mention-state doc was clarified in 15922486ce.

## PR body draft

The draft includes accepted named limits, outer-transaction coverage limits, review effort, byte-count hold, pending repair-busy finding, and separate follow-up items. Its opening three lines remain:

```
# Part 8 PR body draft (named limits section)

This PR was opened through the sandbox's GitHub login; GitHub shows the repository owner's account as author.
```

This is required draft text, not a claim that a PR exists. No PR exists for batch 3.

https://github.com/garrytan/gbrain/tree/vorflux/part8-batch3


## Accepted checkpoint follow-up: 74dff7ed4c

Batch 3 is accepted in principle at 5cdd03f586. A linear test-only follow-up at 74dff7ed4c pins the run id in the missing-manifest repair message. Both sync runs lack a manifest; fingerprints a-1 and a0 select run-byte-first under C order and the other run under en_US. PGLite, Postgres and Rust all select run-byte-first. Full c2 file: 6 pass / 0 fail; Rust 6 equal, no typed refusals. This is a preservation pin, not red-first.

Changed-file checks: coverage freshness plus repair-busy unit tests 14/0; module-size, function-size, test-isolation and typecheck all rc 0. PCE ran alone on fresh gbrain_test_p8dpce: 20/0. Full gates and census remain the recorded 5cdd03f586 results; no product code changed. The new test and generated coverage counts were written on the GPT harness, so a Gemini read is pending through the owner. No additional C review ran.

The draft removes private agent names, states C round 1 was different-family/default effort, and leaves high-effort round 2 for PR time. Named limits now separate eval-harness exception ordering and repair-busy's unspecified master run selection. General caught-refusal behavior follows Transaction::statement for all ordinary bound writes; it is not stageManifestRows-specific. Panics and failed rollback/merge can still abort the transaction.

1793 vs 1791 library tests: the byte-count branch adds js_number::tests::prints_every_number_as_javascript_does and js_number::tests::counts_json_strings_and_containers_as_stringify_does. The two-test difference is confirmed in source. No cargo rerun was needed.

part8 and part8-links stay at 7cae05f87a. part8-bytecount stays unchanged at 61c3dabfd3. No master merge or PR.

https://github.com/garrytan/gbrain/tree/vorflux/part8-batch3


## RawValue scoped fix

Ready for the owner's separate Gemini check: vorflux/part8-rawvalue at 9ccf78468864b2678bdae86f875eb7014191027e, based on unchanged 61c3dabfd3. The preceding pushed red commit is 08255464b2. See logs/rawvalue/STATUS.md for red/green/revert-red and final exact-head results, and rawvalue-census.md/json for the read-only global census. All required final gates pass; no review ran here. Earlier development failures remain recorded. No branch was merged and no PR opened.


## Ordinary frontmatter preservation pin

Test-only follow-up e0ada0ae0c892aac866b6deba9ef0c603a203f59 adds ordinary-frontmatter three-arm parity and native seeded exact-digit evidence. See logs/rawvalue/frontmatter/STATUS.md for baseline/fixed/mutation counts, the production text-import path and development losses. No product source changed.
