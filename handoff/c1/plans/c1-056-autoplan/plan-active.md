<!-- /autoplan restore point: "/code/.plans/c1-056-autoplan/restore.md" -->
# Honest doctor evidence on Rust

## ELI5
Doctor currently stops after maintenance counters, or says a refused diagnostic is healthy. The owner approved 17 routes in EMBER-c1-056. Two diagnostics will use existing reads. The other 15 will report that evidence is unknown, not zero. Checks that use files or successful configuration reads will keep their results. SQL engines will keep their exact statements and results. This does not add native storage or promise full diagnostic parity.

## Before → after
Before: an unsupported SQL read aborts the registry, or a catch hides missing evidence behind ok/empty results. After: all registry entries run; the 17 named entries preserve known evidence and explicitly warn on capability refusal only. Checkout/rules use already-classified reads with exact output parity.

## Why it matters
A fresh Rust brain must run doctor without falling back to filesystem-only checks. An unavailable diagnostic must not pretend that the brain has no problems.

## What caused this work
The baseline inventory found 11 remaining propagated entries and six false-ok entries after the approved checkpoint counter repair. Owner explicitly accepted head14e042b9be and approved all 17 routes.

## Big decisions
No new engine member, native code, member-access change, PR, merge, Slack, or branch integration. rust/README.md documentation is the explicit exception to no rust/ edits. Preserve the other99 caught entries. Preserve ordinary-error behavior, SQL text, independent findings, source isolation, and score/exit rules. About303–554 production lines; stop for DECISION above1000. One review round, at most two if necessary. Clean aggregate verify111/0/1 required; no retry around a repeated runner timeout.

## Implementation plan
Doctor can stop early or call a missing result healthy. Checkout and rules can use reads the engine already supports. For the other checks, report only missing evidence as unknown. One doctor formatter replaces repeated warning text and leaves successful checks alone.

Observe late token exposure refusals at shared-exposure default/federation and stdio source catches only through a doctor-opted-in observer, with unchanged defaults. Tests must reach each late read after prior successes and preserve known findings. Use one immutable absolute checkout per backend comparison pair with fixed upstream commit dates and clean index so exact JSON bytes match without masks. Separate regression cases (must RED/GREEN/plainREVERTRED) from invariant controls (must pass throughout); missing helper imports are not valid RED evidence.

Use narrow doctor-only capability warnings with static messages, health/count unknown, reason engine_capability_missing and literal unknown, not zero. Do not install a general registry catch or Rust-wide skip. Existing nested catches in false-ok helpers need opt-in per-invocation evidence observation; default callers must retain their behavior. Exact mapping and boundaries: /var/tmp/c1/055-next-decision.md. Unchanged99: /var/tmp/c1/055-other99.md.

Split independent implementation into private worktrees; main is the only committer/pusher on carry. Each builder writes tests first, proves RED on PGLite+Rust/PG17+Rust/PG16+Rust with strict no-refusal-as-pass, writes its bounded fix, proves GREEN, restores baseline production files for plain REVERT-RED, restores green and provides patch and evidence. Shared warning helper lives only in doctor and shared helper defaults remain unchanged. Builders own disjoint files.

1. Group crashers: legacy_job_authority,legacy_token_grant_shape,unscoped_multi_user_token,memory_proposals_pending,auto_chronicle,wakeshift,write_gate_hold_ambiguous. Routeb with narrow warnings and preservation tests.
2. Group served/Git: checkout_lagging and rules_regression routea, git_convergence and foreign_writers routeb. Real behind-upstream and real failed-rule fixtures, exact bytes across engines no masks; shared source-root routing originalSQL retained.
3. Group false-ok: skill_conformance,cross_modal_modality_backfill,image_assets,local_edit_adoptions routeb. Independent filesystem/config results and ordinary fallbacks unchanged.
4. Group false-ok shared consumers: memorable_relay_health(memory_writeback) and unattended_maintenance routeb. Doctor-only evidence observation; do not globally change readClientOpUsage or shared default error behavior.
5. Integrate patches without merges. Register tests sorted; regenerate coverage metadata only if needed. Add17README named-limit rows for15bentries and output differences; retain99list as eventualPRbody notes, noPR. Check cumulativeproductionlinecount before continuing.
6. Commit/push final basic implementation, one review round and testing in parallel. Final tests bynameeveryarm. Fresh isolated initRust→normaldoctorJSON fullregistry nofallback, freshPGlite control checkcount314, exactRustwarnlist, actualexit andscore/completeness. No provider/ownerbrain access. Full verify+census finalhead with conservative concurrency and no competingheavyjobs. If120secondcaptripsagain reportwithoutretry. Update ONE existing TestReport title C1 scratch stack stop map.

## Review record
Pending real autoplan review. Owner consent already covers exact17routes and specified reporting. Do not ask for duplicate approval.

## Test plan
Everybroute: capabilitycode/envelope produceswarnreasonandunknownnotzerotext; ordinaryerrorretainspriorfailure/fallback; independentresultsunchanged; SQLliteralbytespreserved. Include later-readrefusalsnotjustfirstbarrier. Botharoutes: compareJSONbytesnomasks onseededstateincludingrealfailedruleandbehindupstream, sourcefilterorder, rawSQLforSQLtypedforRust. Tests must not pass merely byclassifyingRustrefusal. RED/GREEN/plainREVERTRED eachchangedtestbynameall3pairs. Preserve5inheritedcensusfailures andbaselineempty-methodguard. Verify111/0/1mandatory. Fullparity10–25KoutofC1followupalreadyrecordednotnewask.
