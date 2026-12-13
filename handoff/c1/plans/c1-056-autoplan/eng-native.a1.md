INPUT: eng 484f9ba961d3f6893cf79272fc7499056ee096846fad61996e152891bc4a4e71
DRAFT: none

## Review facts and scope challenge
Plan only. No draft code against 14e042b9becc2805645b8d56735c2d6373374c23. The implementation digest matches. The main gap is a late read that can still turn missing evidence into a clean result. Fix that boundary and the test oracle within the approved routes. No new owner decision.

REALITY: premise-table — src/commands/doctor/checks/git-convergence.ts:315 and src/commands/doctor/checks/rules-regression.ts:35 still need source reads. src/core/source-rows.ts:29 already supplies live records. Candidate parity remains unverified.
REALITY: already-done — src/commands/doctor/checks/unscoped-multi-user-token.ts:39 still drops the roster error at the pinned head. Local inspection only; no remote history check.
REALITY: surface-check — src/commands/doctor.ts:426 accepts --json; :265 makes complete optional.
REALITY: binding-decisions — plan-active.md:17 and :32 match the supplied authorization. No numbered owner's words, cut list or linked issue in the supplied plan. No separate decision search.
REALITY: numbers — 7+4+4+2 entries, two served and 15 warning routes [measured: plan-active.md:24–27]. Other 99 defined by /var/tmp/c1/055-other99.md:3. PGLite 314 [re-measure before gate: /var/tmp/c1/055-next-decision.md:145]. Not a Rust target.
REALITY: deferred-asks — plan-active.md:35 leaves full parity outside this work. No omitted owner request found.
REALITY: pr-count — plan-active.md:28 specifies no PR. Private worktrees are patch producers, not independent delivery branches.

## What already exists and dream state delta
The useful outcome is a report that distinguishes missing evidence from health. Finishing the registry does not prove complete coverage. Keep the explicit list of limits until a real read replaces each warning. No LLM step. Outside terms, licences or rights: none found. No UI. No provider, new authorization path, persistent state or new input format.

F4 (Low). The implementation opening gives catch policy and inventory paths but omits the problem and both served reads. Suggested thesis: “Doctor can stop early or call a missing result healthy. Checkout and rules can use reads the engine already supports. For the other checks, report only the missing evidence as unknown. One doctor formatter replaces repeated warning text and leaves successful checks alone.”

## Architecture, two shapes and red flags
A registry catch misses errors already converted to defaults and can discard siblings. Reject it. Use a pure doctor formatter instead of duplicated messages. Use per-call evidence flags instead of global rethrows because shared consumers rely on defaults. Keep the two projections local rather than rebuilding unused page counts. No new store, service or switch.

Diagram: entry → existing SQL or served projection → known result; typed refusal → affected diagnostic only → static warning; ordinary error → old fallback or throw. Shared catch → optional invocation flag → doctor only. No existing diagram in the plan to update.

F1 (High). The inventory recommends an outer token catch and no shared-exposure changes (/var/tmp/c1/055-next-decision.md:60). That cannot see every late refusal. After a successful roster and scans, shared-exposure.ts:94–96 substitutes default for missing federation evidence. Lines 128–129 can similarly narrow the local census. The doctor caller at unscoped-multi-user-token.ts:62,76 can receive a successful empty census on that subset. This is a conditional path, not a claim that fresh Rust passes the earlier scans today. Pass a doctor-only optional observation hook through those exact catches, with unchanged defaults and no grant-policy change. Alternatively observe the same reads at the doctor call boundary without changing engine identity. Test each late refusal independently with prior reads successful. Preserve real findings already collected at :64, not a replacement clean result or a repair inferred from incomplete data.

## Code quality, error and rescue registry
Use src/core/engine-capability-refusal.ts:15 for code and envelope only. Never expose caught text, rows, paths or identifiers in new warnings. Keep ordinary schema, permission, connection and deadline handling. Keep successful empty reads distinct from refusals. Preserve disabled branches that never need evidence. Keep existing check names, order and multiplicity. A warning for one check must not suppress an independent check or downgrade a known failure. Use the existing named limits section in rust/README.md; map entries to emitted names, not one warning per entry.

## Test plan and failure modes
F2 (Medium). plan-active.md:35 requires every changed test to turn red on baseline. Unchanged SQL bytes, other consumers and unrelated-error preservation must already pass there. A missing helper import or an earlier refusal is not evidence. Separate invariant controls (pass throughout) from regression tests (red, green, plain revert-red per named case on each pair). For late reads assert arrival at the specific site. Exercise through existing entry points. Give each injected refusal its own test so the first exception cannot mask later cases.

F3 (Medium). Exact checkout bytes include the absolute checkout path, upstream commit time and repair argv (git-writer.ts:75–82). Separate temporary roots per backend cause false mismatches. Use one immutable local checkout per comparison pair, identical paths and refs, fixed old commit dates and a clean index. Keep isolation between pairs. Compare all four checks without masking. Seed a failed confirmed rule and an owner-only page across live and archived sources. Check exact order and names.

For all pairs (PGLite, PG17, PG16 against Rust), assert SQL statements and binds, no refusal-as-pass, and concurrent observer-on/off calls with separate engines. Keep the other 99 inventory unchanged. Reject fallback placeholders and missing names even on exit zero. Record plain JSON field presence, score and exit. Check tier completeness separately; do not synthesize absent fields. Verify the member census and inherited exceptions separately from aggregate verification. Stop on the specified timeout, without retry.

## Performance and worktree strategy
At ten times the sources, rule scans, two owner-page reads per source and keyword searches dominate (rules-regression.ts:20–23,37; core/rules/check.ts:27). Retain existing scan limits and Git root bounds. Check call counts on multiple sources, including no extra page-count queries on Rust. Do not add unbounded parallelism. The inventory estimates 303–554 production lines [estimated: /var/tmp/c1/055-next-decision.md:93]. Nothing here forces more than 1,000. Count cumulative production changes including observer plumbing and stop above the cap.

Keep one owner for the formatter and shared test support. Give each private tree the same helper contract. Only the integrator owns shared manifests, documentation and any carry push. The coordinator contract applies to the integrator, not four independently pushing lanes. The sealed section exists at .gstack/pregate.json:204. No gate or push performed here.

## NOT in scope and scope expansion decisions
No Rust implementation, new member, admission change, registry policy, global usage change, scoring change, other-99 repair, PR or merge. No scope expansion. No additional approval. No report publication by this reviewer.

## Completion summary, review log and handoff
2026-12-13 | eng native | Capy closest profile | plan only | one High, two Medium, one Low. Unresolved owner decisions: none. Candidate runtime, cross-family coverage and aggregate verification unverified. Host spend unknown. No exact runtime model identifier available. No repository tests run. This file is the review record for the parent autoplan driver, not a gate receipt. Lesson: test the last swallowed read, not just the first thrown one.

```gstack-findings
{"id":"F1","severity":"High","title":"A late source lookup can still turn unknown coverage into a clean token census","file":"src/core/grants/shared-exposure.ts","line":94,"fix":"Observe typed refusals at the default and stdio source fallbacks only for doctor. Preserve default callers and known findings. Test each fallback after successful earlier reads."}
{"id":"F2","severity":"Medium","title":"Requiring baseline failure for unchanged controls contradicts preservation","file":"plan-active.md","line":35,"fix":"Require named red, green and plain revert-red for changed behavior on each pair. Require preservation controls to pass throughout. Assert each later read was reached."}
{"id":"F3","severity":"Medium","title":"Separate checkout paths make exact warning bytes differ","file":"src/commands/doctor/checks/git-writer.ts","line":81,"fix":"Use the same immutable absolute checkout path, fixed upstream history and clean index within each comparison pair. Compare all emitted checks without masks."}
{"id":"F4","severity":"Low","title":"The implementation opening omits the problem and the two working reads","file":"plan-active.md","line":20,"fix":"Open with the failure, the two served reads, the doctor-only unknown result and the duplicated warning text the formatter absorbs."}
```
