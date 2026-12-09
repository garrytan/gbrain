# Parts8/9 rotation handoff
TL;DR: approved continuation remains incomplete. We learned the flag needs one owner. You should resume at the 8.2 test copy.
DONE-for-rotation checkpoint; no PR/review/CI/ship/merge-to-master claim. Date:2026-12-09 00:27 PST.

## Binding constraints and rulings
- Read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full; pass standing paragraph to workers. Existing plan approved; do not re-plan.
- Repository-only: no configured GBrain DB/lock or gbrain CLI. No PR, reviews, GitHub comments, CI dispatch, Minder/Capy/other-session contact.
- No stash/amend/rebase/reset/force-push. Plain --no-ff merges only. Hooks enabled; backup push only after no-undo PASS.
- EMBER-parts89-master-guards-A: existing typed SQL/native preservation only; no new members/refactors/check/ceiling/threshold changes; populated fail-first PGLite/Postgres/Rust per guard.
- EMBER-parts89-owned-content-B: proven-empty only; potentially populated listOwnedContentRows must refuse engine_capability_missing. No partial count-only patch or held recovery-storage edits.
- EMBER-parts89-init-rust-owner: initial flag-removal ruling exposed dependencies;8.1 flag-only subtraction accepted; nonflag env/vector prerequisites stay.
- EMBER-parts89-rust-flag-single-owner SUPERSEDES flag ownership:8.2 alone owns --rust;8.3–9.4 carry identical hunks. No second implementation.
- Member hasStoredVectors stays5.1h; exported assertion5.1i; env helper5.1h, enriched tests9.4.
- EMBER-rotate-parts689: rotate NOW, permitted before8.2 test copy; that test is NEXT, not done.
- Part5 accepted head remains HELD.47d3b268b6 and51fe4d369b are trial-only; neither appears in these heads' ancestry.
- Local Part5 trial240/244 conflicts, unpushed; do not repeat actual integration without accepted post-review/Part6 relay.

## Authoritative numeric successor branches → verified origin heads
- `vorflux/parts89-successor-81` → `36218a1bef9c08d735bb4c24c9f489e047544c9f`
- `vorflux/parts89-successor-82` → `28afaa0b447913b6948d52f335bca71fed20a0e0`
- `vorflux/parts89-successor-83` → `35e4c90e993151ad202fef9b0e6b1732c1bf6e4b`
- `vorflux/parts89-successor-84` → `ca006a01f051fa9ea4392028a1276e1bfa1176cd`
- `vorflux/parts89-successor-85` → `f243c023728c3e4ef877626a7e806adf6a542585`
- `vorflux/parts89-successor-86` → `f1cb8543e7df2522bbc6de15a7f9a8b79b3d0bca`
- `vorflux/parts89-successor-87` → `54de37423b59b4f084c11c4aab5e96605c207581`
- `vorflux/parts89-successor-91` → `2acf6fe8602fdef2c2d4b8a659d9b6e65e7b1da0`
- `vorflux/parts89-successor-92` → `e6f53bd91e2188f6dbd961c7c50edda44ffedca4`
- `vorflux/parts89-successor-93` → `a287631b076ebe5649767482cd841754baef426f`
- `vorflux/parts89-successor-94` → `533205d232c24a4ef1fb5bc4f146369a3b1fbce1`
Use numeric names above. Old part8-master-cut-*/part9-master-cut-* are stale. Oracle/scope aliases also exist but use83/86 names.
83localdir=gbrain-parts89-oracle;86localdir=gbrain-parts89-scope. Others=gbrain-parts89-<cut>, under/code/garrytan.
All11 contain8c0b5c12a9f811c8eca1035b396b59d9e6ef72b2; plain merges at clean boundaries; no-undo PASS and origin verified.
Earlier claim used oracle/scope remote aliases; numeric83/86 now explicitly pushed and origin verified after fresh no-undo gates.

## Init blobs, exact hunks and NEXT step
- 81: init.ts `c0462ee8c13a51e3b4c70e641f29a9dfd6223631`
- 82: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 83: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 84: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 85: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 86: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 87: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 91: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 92: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 93: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
- 94: init.ts `08e2de03a0d64cb72fd3b579a13d4a5940d5c396`
Ten82–94 blobs identical: flag hunks match8.2 byte-for-byte, no drift.81 has no rust text, nonflag only.
Original common-blob flag hunk context ranges:1–6,58–64,125–139,193–199,215–225,272–278,1099–1111,1116–1122,1156–1174,1196–1202,1223–1229,1236–1242,1305–1316,1333–1339,1832–1838,1847–1853.
Nonflag retained:25–32/603–608 env move;1076–1088 exported typed vector check. Introducing commit848ca507b74da2bb106c1192fb7b9bfbf1f76152.
NEXT: copy ONLY test/init-rust.test.ts blobae51ed2d956ade0fd3edabe246634e328d51ef1e fromb078e3b8553c3eabf2123c5572e482a4a8825e84 (fetchedverified,vorflux/fresh-init-recut-wip) into82.
Do NOT copy fresh-init init.ts/init-rust.ts. Test covers real store/config/no managed storage/unknown-flag error bytes. Preserve test bytes; failures require8.2 flag fix with line count, then plain merge latercuts.
Test hardcodes rust/target/addon/gbrain_engine.linux-x64-glibc.node: provision source-matching addon there, setGBRAIN_TEST_RUST_ADDON_REQUIRED=1; never allow skip as pass.
Add/keep proof other init flags/error bytes equal pinnedmaster.81nonflag vector/env tests29pass0fail41expects; fulltscPASS after subtraction.

## Guard preservation and verification
Origin for all Aguards:f7922a38a14b4dffc3c6700f0daf8b724eca1fef.19bef0adaf is release-only aggregate.
Latest target8c0b5c12a9 includes1fe246f7e6 skill changes; release-only1fe..8c is17files but19bef..8c total121files. NoRust/nativeadapter/init bytes changed in newmastermerge.
- Facts:4selectedruntimefiles+153/-55; existing adapter type-only repair+5/-2 on8servedcuts, emittedJSidentical.5.1f:search/fact-relevance.ts,engine-sql/facts-recall.ts;8.2existingunslottedadapter;nativefacts/recall.rs dependency. Source before dispatch/entity-first/policy before rank/limit.
- Chronicle:9existingproviderfiles+92/-31; full11caller/provider+198/-71.5.10:advisor/collect-chronicle.ts,chronicle/backfill.ts,persistence interface,PGLite/Postgres forwarding,Rustchronicle-events adapter.5.9:engine-sql/chronicle-events.ts,chronicle-reads.ts. NativeNAPIchronicle_events.rs,Storegenerations/chronicle_events.rs,chronicle_reads.rs. Source/privacy/archive/rederive/quarantine beforeLIMIT500 under one read.
- Git-gap:7existingproviderfiles final+72/-23,callerresolutionseparate.5.9SQLgit-gap-census.ts;8.4caller/sources-git-gap.ts plusinterfaceledgers.ts,PGLite/Postgres,Rustadapter,NAPI/Storegit_gap_census.rs dependencies. ExistingcountoptionaloverloadONLY; no newpublicStoremethod. Pairedvisible/hidden fromlivepages andprelimiteligibility.
- Preserve incoming persistence/git-conversion.ts,git-gap.ts,rows-behind.ts andmasterregressiontest. NoPart6/7implementationexpansion forA.
- Fail-first actual3engines allfamilies; fixedfacts+chronicle48/0eachcut;83and86–94withB57/0;84B9/0separate. Git-gap sevenservedcuts2/0perengine, PG committed-writer repeatable snapshot and native/PGLitewriter blocking.
- Fulltsc11/11PASS beforelaternonengine mastermerge;81againPASS afterflag subtraction. No fullunit/fullacceptance/READY claim.
- Four masterguard/goldenfiles byte-identical; expected38vs37 remains Part6five-edit hold. Neveradd506fixturecases.
- Keep Part6COLLATE C inactualread-enrichment.ts/files.ts/takes.ts/field-usage.ts; countnotreduced vsownpremerge. Keep93RustTransactionScope.statements.
-94serve-http951ceiling retained(oneblanklineremoved);upgrade1509retained.Noceiling/checkchanges.
- UnchangedPG-laneguardRED(82:62findings,includingnewrootregressions). DirectoryguardREDatinheritedbelief-state-rederive PGrow. No list/workflow/checkedits; PG/nativeproofmanualonly,notpersistentCIcoverage.
- serde1.0.229yanked causes master fmt/clippy/unit/cargo-deny RED; externalowner fixes. DoNOTchange dependency in cuts.

## B and other holds/pins
B applied83/84/86/87/91–94:owned-content.ts+11/-27+targetdigest;9direct3enginetestspercutPASS.85unservedexcluded.
B populatedpositiveparity remainsunsupported. Namedloss:exactrecoverypresence/coherentsource-receipt-owner-work snapshot;engine_capability_missing,notemptyoverdata.
Owner main8.3integration withheldPart5recovery-storageowner:SQLNULLversusJSONnullpresencefollowup. No datedpositive-loss pinverified; landing/dateUNKNOWN, do not invent expiry.
94people(a)64changedsourcelinesincluding3digests;canonical7positiveUNMET. Held5.8visibility.ts+8/-29scratch, next7.5repairRequestId scopedstate-only16-IDbatchneedsseparateauthority. Neither caller edited.
Existing test/rust-stop-pins/sync23-master-doctor.tsv expired2026-12-07; unmodified/notcleared/notrenewed. DoNOTacceptstopsaspositiveparity.
Finalown-source~15K/group dependslandedParts5–7 base; prerequisitesseparate,tests/fixtures/generatedexcluded. No capclearance yet.

# Rotation: exact21 scope residuals
485/506 master-equivalent;21 remain (17 Part5,3 Part6,1 Part8). No promotions or scope clearance.
Canonical owner uses exact store-member unit, else method declaration; case/IPC/file owners do not override it. Parts5/6 →5b triage; sole other owner8.6.
Sources: `/code/.plans/successor-scope/{scope-evidence-ledger.json,final-residual-decision-evidence.json}`; `/code/.plans/rust-cut-plan-source.json`.
|Exact key|Canonical owner → receiver|Recorded residual / named loss|Dated loss pin / expiry|
|---|---|---|---|
|`claimSegmentedProjection#default`|5.2 → 5b triage|Clock-state unequal; named loss not recorded|NO PIN verified; expiry UNKNOWN|
|`countPagesDueForMentionsAt#sourceId+aliases`|6.1 → 5b triage|Default-mode clock oracle incomplete; named loss not recorded|NO PIN verified; expiry UNKNOWN|
|`insertSource#default`|5.1a → 5b triage|Named loss: independent random sources.incarnation|NO PIN verified; expiry UNKNOWN|
|`insertTopologyChange#default`|5.1a → 5b triage|Named loss: independent random topology_changes.id|NO PIN verified; expiry UNKNOWN|
|`insertWriteRequest#default`|5.1a → 5b triage|Named loss: independent random persistence_requests.id|NO PIN verified; expiry UNKNOWN|
|`insertWriteRequestGroup#default`|5.1a → 5b triage|Named loss: independent random persistence_requests.id|NO PIN verified; expiry UNKNOWN|
|`listPendingSegmentedProjections#default`|5.1g → 5b triage|Locale ordering unequal; named loss not recorded|NO PIN verified; expiry UNKNOWN|
|`listTakeNudges#default`|8.6 → 8.6 single owner|Unpaired new API; absent-source SQL/native discrepancy; no recorded namedLoss|NO PIN verified; expiry UNKNOWN|
|`readAccessCredentials#member`|5.1g → 5b triage|Credential order unequal; source pin†; no recorded namedLoss|NO PIN verified; expiry UNKNOWN|
|`readAccessTokenAttest#default`|5.1h → 5b triage|token-1 cannot match UUID text; no positive discriminator|NO PIN verified; expiry UNKNOWN|
|`readAccessTokenMemberGrant#default`|5.1e → 5b triage|Original token-1 UUID22P02; no positive original row|NO PIN verified; expiry UNKNOWN|
|`readAccessTokenReceiptGrant#default`|5.1g → 5b triage|Original token-1 UUID22P02; no positive original row|NO PIN verified; expiry UNKNOWN|
|`readAccessTokenReceiptGrant#lock`|5.1g → 5b triage|Original token-1 UUID22P02; no positive original row|NO PIN verified; expiry UNKNOWN|
|`readCredentialBindingForUpdate#token`|5.1g → 5b triage|token-1 cannot match UUID text; no positive discriminator|NO PIN verified; expiry UNKNOWN|
|`readLocalWriterRow#update`|5.1a → 5b triage|Named loss: writer-1 cannot address UUID row/update lock|NO PIN verified; expiry UNKNOWN|
|`releaseSegmentedProjectionClaim#default`|5.2 → 5b triage|Clock-state unequal; named loss not recorded|NO PIN verified; expiry UNKNOWN|
|`renewSegmentedProjectionClaim#default`|5.2 → 5b triage|Clock-state unequal; named loss not recorded|NO PIN verified; expiry UNKNOWN|
|`selectProjectionWindowJobs#default`|5.1h → 5b triage|Order/ord unequal; internal global boundary, not privacy clearance|NO PIN verified; expiry UNKNOWN|
|`storeSegmentDerivationsIfLive#default`|6.2 → 5b triage|Original 00 hashes violate32-byte CHECK; source pin‡; no namedLoss|NO PIN verified; expiry UNKNOWN|
|`upsertGuestSource#default`|5.8 → 5b triage|Guest writer array order unequal; no recorded namedLoss|NO PIN verified; expiry UNKNOWN|
|`writeMentionIndexStatus#default`|6.1 → 5b triage|Deliberate5s timestamp difference; no recorded namedLoss|NO PIN verified; expiry UNKNOWN|
† Source-code provenance only: `src/core/access/members.ts:305/307 boundCredentials`; not a dated loss waiver.
‡ Source-code provenance only: `src/core/page-body/segment-derive.ts:220 storeRuns (at 0af1a6ecf0)`; not a dated loss waiver.
No residual has a verified dated loss-pin path/expiry in these inputs; namedLoss text ≠ accepted waiver. Preserve all21 incomplete/unpaired statuses.
`ownedContentBlocker` is separately recorded (listOwnedContentRows / held broader repair), NOT a22nd key; do not fold it into21.
NEW RULING `EMBER-parts89-rust-flag-single-owner`:8.2 owns flags8.2 onward, blob08e2de03a0; fresh-init test copy PENDING NEXT SESSION. Supersedes prior flag-owner recommendation, not canonical residual ownership.
Read-only inputs; only this scratch handoff written. No repo/app CLI/DB/contact/test actions.0 VMs left.

## Commands, evidence and environment
Read git-pr-workflow skill beforegitwrite/PR; userforbidsPR/reviews/CI. /shiprequiredonlyifshippingauthorizedlater; noneperformed/claimed.
Runner /code/.plans/parts89-run-isolated.py stripsproductioncreds; isolatedHOME/GBRAIN_HOME; usebun--no-env-file; --postgres --addonPATH enablesactualRustarm.
PG17.10en_US.utf8 at127.0.0.1:55489 userubuntu DBparts89_enus_test; serializeDBtests; data/var/tmp/parts89-successor/pg/data. Stopwhenrotationends; nextsessionstartscratchPGifneeded.
python3 /code/.plans/parts89-run-isolated.py --repo REPO --label LABEL -- bun --no-env-file scripts/check-master-preserved.ts --no-fetch --head HEAD
flock /var/tmp/parts89-typecheck.lock node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile /var/tmp/CUT.tsbuildinfo
Freshaddonreceipts:/var/tmp/parts89-successor/native<CUT>-master19-guards/provenance.json; engineBuildmustexactRustsourcedigest. CrosscutCargoartifactsstaleoncecaught/rejected; cleanONLYgbrain-store/gbrain-napibetweenchangedtrees.
Native81/82/83/84/85/86/87/91/92/93/94receiptssaved;86/87/91/92exactRustdigest8bf45fa4...,93/94exact60612feb...; donottrustfilenamesalone.
Allcutguardlogs/receipts:/var/tmp/parts89-master19-allcuts; ledger/code/.plans/successor-scope/scope-evidence-ledger.json (506exactkeys),final-residual-decision-evidence.json.
Otherartifacts:/var/tmp/parts89-fact-guards-A,/var/tmp/parts89-master-guards-A83,/var/tmp/parts89-master19-gitgap-84,/var/tmp/parts89-94-people-receipts-applied.
These scratchpaths maynotexistafterrotation; reconstructfrompushedcode/handoff. No productionDB/locktouched; onlyscratchPGserviceownedbythissession.
https://github.com/garrytan/gbrain/tree/vorflux/parts89-rotation-handoff
