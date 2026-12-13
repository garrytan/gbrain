# RawValue regression check and test-first branch

Untouched baseline cb87613c3f, scratch worktree, addon p8-audit8.node: the boundary case FAILS on Rust, while SQL arms agree. At the accounted limit all return 22P05; one byte over SQL returns 22003 while Rust returns 22P05. The bug predates 61c3dabfd3. Scratch test removed.

New branch vorflux/part8-rawvalue starts at 61c3dabfd3. Test-only red commit 08255464b21d20193030eb4e81edb1dac3dee9f9 is pushed. Full segmented-body file: 67 pass / 2 fail. SQL arms pass; Rust fails the boundary/error-precedence case and object round-trip case. No fix is committed yet.

The raw_value Cargo feature is required by jsonb_exact.rs to preserve stored PostgreSQL numeric digits. serde_json::Value's generic Deserialize recognizes the reserved key in any map format; serializing and reparsing at the NAPI boundary does not avoid that interpretation. The central jsonb custom-field helpers cover some fields, not all generic Value arguments/fields. A global remedy requires a JSON-value representation or dependency-level change rather than a page-body-only patch.


## Scoped fix ready for independent review

Range: 61c3dabfd3..9ccf78468864b2678bdae86f875eb7014191027e. Red test-only commit 08255464b2 was pushed first; fix commit 9ccf784688 follows it. No code review ran here; owner starts Gemini carbon light.

Final exact-head gates: cargo library 1795/0 (5 ignored), page_body integration 18/0, segmented-body 69/0 (Rust 68 equal plus one existing typed refusal), PCE alone on fresh gbrain_test_p8rawpce2 20/0; clippy rc 0 with known jobs.rs:1981 warning; build, module-size, function-size, boundaries, targeted unit tests, regen-all, isolation, typecheck and full verify all rc 0.

Before: 67/2; green: 69/0; scoped wiring reverted: 67/2. Same two RawValue cases fail on Rust; SQL arms pass. The frozen baseline is not a regression. Final stored-read assertions also fail against the original addon (red-final-cases.log).

Earlier development failures are retained: the first optional-map visitor did not compile; an initial numeric-preservation case exposed RawValue's own rejection of a nested reserved key; an intermediate green-final run was 68/1. The final scoped decoder captures raw text without that validation, plain-decodes it and retains Exact numeric handling. The serializer keeps the old path for ordinary frontmatter and validates plain reserved-key text before raw-protocol output. Final gates pass after those fixes. The product worktree is clean.

The census lists 551 files, 2218 Value-bearing declaration candidates and 956 decode-call candidates, separated into production/test. This is a conservative static census, not full call-graph proof. Eleven page_body fields plus the shared PageRecord.frontmatter stored field are switched. Shared inline frontmatter reads benefit; VersionRecord and other Exact fields remain unchanged. No dependency feature, baseline, classification or check-script change.
