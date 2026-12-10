## ELI5
Master already performs these 33 jobs, but its callers send raw SQL. Rust refuses raw SQL. Part 7 now owns moving those jobs into typed methods. The SQL and caller outputs stay exactly as master defines them. All three engines implement the same typed contract. Tests prove each missing typed behavior fails before implementation and passes after implementation. The work stays local on the approved Part 6 base. No prerequisite module is copied from the stand-in.

## Before → after
Before: the 33 master callers use executeRaw, and isolated Part 7 facades reference absent donor modules. After: master-derived typed SQL leaves serve PGLite/Postgres; native Store adapters serve Rust; the same callers use typed methods without output changes. The extracted Part 7 candidate receives only the new owned conversion, not stand-in prerequisite code.

## Why it matters
Track 2 and D18 require typed subsystem methods so Rust never accepts SQL. Real parts 5 and 6 do not provide these 33 typed definitions.

## What caused this work
EMBER-part7-own-33 explicitly assigns all33 to Part7 and supersedes the prerequisite hold only for these members. Authority: latest user message in session5ff07ffa-648f-4c3d-a318-4905ef6b6526, December9 2026 14:41PST.

## Big decisions
- Explicitly approved: implement all33 locally on25db6a93d986527be4c39eacc4ca916dbe6eb8ba, master9fa8fa5ee338326501ac967f37d95958f05bf05e is reference. No new error code, MCP operation or config key. No push, PR, merge or Minder.
- Use master caller statements, binds, sequencing and output shaping, never donor SQL as oracle. Existing29 native functions can be reused only after semantic verification against master. Implement missing4 native behaviors from master; engine lifecycle must preserve transactions and source isolation.
- Scope accounting: extraction; accepted471 repair(additions ceiling894); Track 2 conversion of 33 caller behaviors. Total production source additions across graph union must remain below approximately15000, tests excluded. Stop and propose facts/conversation versus purge/repair split before exceeding it.
- Preserve all master differences: conversation privacy narrowing includes active+expired; timeline exact master4binds unless fresh pinned source proves otherwise; replay keeps purged_at; PG/PGLite unfenced scan has no Ccollation, Rust byte ordering is a named tested difference.

## Implementation plan
1. Freeze candidate receipts; start isolated local conversion worktrees at approvedactual25db. Keep current heads and old mixed candidate unchanged. Divide into facts/conversation21 and purge/repair12 independent modules/tests/callers. Main integrates contracts/descriptor wiring and Rust registration only after disjoint patches.
2. For each of33 write a discriminating typed parity test in existing harness across requiredPGLite/Postgres/nativeRust. Capture red before source changes; no skippednativearmcounts. Write independent master caller SQL/output capture test first; preserve emitted CLI/JSON/MCP/markdown bytes. Do not use executeRaw in new assertions where typedreaderexists; controlled fixture setup may use established harness setup.
3. Add focused contract and SQL methods from mastercallers, exactSQL+bind captures; implement3engineadapters. Movecaller totypedmethodin same local commit/change unit; no strandedmemberonlycommit. Reuse descriptorinstallationpattern. No runtimeSQLinRust/noSQLescape.
4. Integrate into local actualbasecandidate with allPart7ownershipandshrinkonlyrawSQLguard. Avoid broadextract/standinmodulecopy. Preserve graphsplit7.3vs7.4. Re-run after actualPart6baseflip later, do notchase midrun.
5. Capturegreen+isolatedmethodrevertredfor eachmember andcallerbytesagainstmaster. Run targetedaffectedcargo and localCI-CARRY(registry/discovery,pins,typecheck,regen,no-undo,reverthandcheck) bounded notfulltestmatrix. PluginprojectrebuildunderBun1.4.4 atmeasurement; no copiedbundle.
6. Reportpermembermastercallerfile:line,newtypedmethod,red→greenproof,sourcelines;3scope linesandtotal. Keepall33Rule409negativecheckwithpositivefixturecounter. No assertions weakened or budgets changed. Stoponrealaccess/productdecisiononly.

## Review record
Pending real gstack engineering review. Explicit Ember ownership approval covers the full 33-member scope; no repeated approval request for unchanged direction.

## Verification
Required three engines and native addon required; synthetic postgresen_US.utf8 only. Preserve raw masterChronicle and8.7lossoutsidePart7. Record blockedchecks explicitly. Existing TestReport title stays Part7 local verification. No fabricatedreadyclaim if anymember lacksproof.
