# A1 rotation handoff — 2026-12-08 07:22 PST

## Binding owner and scope
Parent Ember session c4b7c015-a748-406a-89a1-292a3dbc69b9. Ember rulings are not Garry rulings.
Read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full first; pass its standing paragraph to every agent.
Read /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md, git-pr-workflow skill, and real /code/garrytan/gstack/ship/DRIVER.md.
Inherited plan approved; no replan. No PR to master. No force-push/rebase/main push/auto-merge/Gemini/Slack/Minder.
Named commits/pushes authorized. True-merge current master before final runs. Do not rewrite history.
Garry chose Keep parallel; minimal A1 resources; parts5–9 have top CPU priority. Correctness over speed.
No unmanaged copyBack path edits. No format/migration bump; either requires DECISION and Garry ruling.
Cap about850 product lines for ALL A1 repairs, Ember cap not Garry. Ask DECISION with count before exceeding.
Source limit15K. Prior conservative added repair source since c274fb3740 ~613, not total full-PR additions.
Latest ruling [EMBER-managed-A1-batch-split] replaces earlier final-round cap: repair batch below, then ONLY outsideGPT+specialist final read-only round. Any new MUST => BLOCKED, no fixes.
Reply only READY/BLOCKED/DECISION/DONE, TL;DR + We learned X. You should do X. Last line full link.
READY PR-cut means branch pushed AND real SHIP_RECEIPT. No PR creation. Ember decides later after Garry confirm ask.
New target estimate: Friday December11 2026,6PM PST, subject to successor accepting scope and no new MUST.

## Rotation honesty
No host session cumulative token/ratio counter exists in available tools. Cannot assert near500M or250:1.
Conservative rotation chosen after eight preserved compactions and another14-MUST batch; no batch implementation started.
Outside runner only usage9,599,051input/19,575output, not host usage. Do not conflate.
Backup branch vorflux/managed-a1-rotation-20261208 pushed fc615fc5af; contains authorized1pass idempotency test only beyond current cut.
Worktree /var/tmp/m3/a1m currently on backup branch, clean. Main cut vorflux/managed-a1-master stays32a97bc127849a5a75fc4300ed36c6ecebdf2123.
Switch back master branch and cherry-pick backup test if preserving same worktree; verify refs first. Do not drop test.
Last master merge32a97bc127 parents9cd27497ff +2b3cfbb550eef9f89727fd2fef7b99636d973067. Parent verified no master changes dropped.

## Final gate pinned tree and complete 14-MUST table
Reviewed tree837889e0dfa3ff0f49653b513dbb37528e2b7e1f at32a97bc127, no product edits during gate.
|#|Boundary|Finding|Exact source|
|1|carry|Second identity rotation after failed FORMAT publish overwrites rotated_from and prevents reopen|carry.rs1021|
|2|carry/restore|FORMAT-before-writer inversion deadlocks bound seed import|carry.rs671–675;restore.rs776–778;seed.rs494|
|3|carry|rows/delete/clear invoke locked publisher without owning mutex|carry.rs525,557,589|
|4|restore + backup caller|Census lacks carried/notifier capability blockers, archive advertises restore|restore.rs709;src/core/backup/rust-snapshot.ts206|
|5|restore|Active draining/fenced/merged/syncing refresh survives owner epoch quarantine|restore.rs540;refresh_store.rs608|
|6|owner protocol|writeSharedSkillRevision changes catalog head without current owner registration|shared_skill_publication.rs596;shared_skill_catalog.rs387|
|7|carry/native journal|SQLMAXbigserial becomes writableu64 sequence; sync/redaction mishandle|carry.rs702;journal_redaction.rs105|
|8|carry|SQLNULL/JSONnull intent collapse loses LaterWrite/redaction selection|rows.rs343;refresh_store.rs423;intent-redaction.ts227|
|9|journal cache OUTSIDE narrow boundary|Old binary writes ignore derived max; re-upgrade trusts stale cache|journal.rs426|
|10|owner adapter|Number(bigint epoch) rounds stale epoch to current|src/core/rust-engine/store-members/persistence.ts45|
|11|owner protocol|UppercaseUUID normalized lookup but raw metadata key/host compare|shared_skill_publication.rs460|
|12|carry accounting|JSONB1.0 accepted lossless but nativebytes render1|rows.rs193;effects.rs92|
|13|carry|Invalid refreshstate passes finish and active uniqueness|rows.rs613;validate.rs66|
|14|carry|NULprincipal accepts capacity charge but read_request cannot retrieve|rows.rs334;journal.rs586|
All are reader source-confirmed, no runtime repro yet. Do not claim runtime reproduced.
Specialist2MUST+1note; adversarial2MUST(one duplicate)+8/10risk; redteam1MUST(duplicate); outside14MUST; targeted0.
Note: accounting_tests.rs228 does not claim after insert13; structural test does not prove maintenance.
Collector retains21entries including duplicates/notes, no drops/downgrades. VERIFY clean means provenance, NOT codepass.
Artifacts /var/tmp/m3/a1-cut/ship/final-readonly/{*-output.txt,merged.jsonl,judged.jsonl,verify.txt,review-ledger.jsonl,pass-manifest.json}.
Outside genuine codex-cli/gpt-6.2-astra vs nativeclaude-opus-4-6, metadata/events retained.
Current real start496d61e8-110a-4511-9677-3107ff1930c0; no finish recorded. Do not add retrospective finish records.

## Latest authorized batch — execute only after rotation handoff accepted
1 Restore moves OUT of A1: any carried managed authority/notifier/refresh/owner epoch refuses atomically with ONE named capability error. Census/rust-snapshot.ts must expose refusal as restore blocker. No other TS edits outside boundary. Native repro + PGLite reference, no writes on refusal. Covers4,5,restorehalf2.
2 Fix1,3,6,7,8,10,11,12,13,14, each failing test FIRST and push tests before product fix.
3 Carryhalf2+3 ONE commit: writer FIRST then PUBLISH_FORMAT everywhere; codecomment states order. Concurrent boundseed+unboundfinish test; timeout FAIL. Parent specifically mandates writerfirst, not mutexfirst.
4 confirmingread advice: registerSharedSkillOwnerProtocol existing nothing: idempotent-upsert class. No new read/member. Existing insertLocalWriterRow has readLocalWriterRow, which CANNOT confirm native registration. Parent explicitly chose nothingclass.
5 Idempotency test PASSED1/1, backupcommitfc615fc5af: sameworktree/host/epoch second succeeds exactmetadata bytes; changedhost or epoch refuses samebytes. Product advice not edited yet.
6 accounting cache test add claim after insertion13.
7 #9 newerbinary only: onopen/reupgrade recompute if derived cached max below stored max. Older writable binary cannot be fixed; named limit. Noformatbump.
8 Count all added product repair lines before exceeding850. Need clarify baseline if ambiguous; do not use3459 fullPR sourceadd as repaircount.
9 After batch outsideGPT+specialist ONLY read-only last round. NewMUST=>BLOCKEDtable nofix. Then fourparity118guardsrealreceipt. NoPR.

## Earlier rulings/implemented contract retained
Managed carry publicationenabled clean refusal before identity/FORMAT/fence; no format bump. This avoids oldwritablebinary publication guard gap.
Native managed publication uses fresh native owner protocol metadata, not copied SQL evidence. Currentowner/hostbinding/sourceincarnation validated.
HostID equality NOT authentication; NAPI trusted inprocess. Untrusted native authentication outside named limit.
Managed Rust sharedskill activation waits rawSQL port; TS activation returns engine_capability_missing reasonraw_sql BEFORE SQL. SQL engines unchanged.
No enabledTSmanagedswapcaller or abortcommand. CLI planonly. No claim featureendtoend available.
RecoveryJSONnull sharedvalidator rejects requests/effects/topology. Required requestSQLNULL fields refuse. IntentJSONnull still unfixed#8.
CheckpointFK streamedvalidator compactIDs, no fullpayloadVec; sourcepin not OOM measurement.
Legacy admission charge release afterclaim origin detection, lazyextantmax cache, checked effectallocator. Cache rollbackbug#9 remains.
Legacyacceptedmarker durableseal materialization; unrelatedlaterfence acceptance. Decoder error valuesredacted.
Restore currently refusescarrymarker/notifier records but incomplete census/nativeactive refresh; new split broadens refusal.
Current fullfinish globalFORMAT lock causes#2; blanket replace also caused#3. Do not repeat.
Owner trusttable WRITE_MEMBERS authorized copies insertLocalWriterRow. routes defaultforward UNCHANGED; unverified remote readallowlist refuses. Real sockettest9/9, register never dispatched.
Parityfamily persistence_journal, namedPGLite registration reference ONLY, not falsely allarmcoverage; coverage.tsv regenerated341/587.
Engine.ts ceiling3701 preserved no ratchetraise. Generateddigests/status ownrepo generators. Orphanallowance removed when reachable. PGarm added.

## Documentation history — NO further document-release audit
Initialaudit blocked6, authorizedfixes completed. Explore dispatch refusedprestart -> Ember ruledmisfire. Reviewreplacement installBun mismatch -> realhelper ATTEMPT:notcounted; pinnedresume admittedspawned.
Finalcontentaudit2 BLOCKED2 exact contradictions, result validated. Fivefactualdocs edits + exactlinefixes committed12f9350dcc, comments/docsonly7files. No further docs audit authorized.
PRbody MUST say finaldocs audit endedblocked on2items, fixedlinebyline12f9350dcc. Do not relabel auditpass.
Finalreaderkeptdocs review covers finaltext; no separate docsreader/additionalcontentaudit.
Boundary pairs684/sites8730 numericalfromchecker; pairidentity/importitemcellsunchanged. Do not manuallyinventcounts.
Docsresult /var/tmp/m3/a1-cut/ship/docs/a1-docs-2-result.json; fulloutputsameprefix-output.txt; attemptsstate preserved.

## Evidence and verification honesty
At32a97bc127 final4guards118/118pass, /var/tmp/m3/a1-cut/final4/guards-results.tsv.
Nativeworkspace prelatestmaster3535pass0fail24ignored274groups /var/tmp/m3/a1-cut/final2/cargo.txt,rc0. Rebuiltaddon then, SHAfile retained. LatermasterTSonly doesnot certifyfinalRusthead; finalbatch needs gates.
Final4parity job72b1b7a6 ongoing; bounded perfile900s,3lanesparallel thenPGparity. Paths final4/parity/*.tsv; collectexisting results, do not restart casually.
Earlierfinal3 job42b9d4be killedonheadchange, incompleteinvalidfinalevidence. Earlierfull lanes609/610native pass butSQLoneboundaryfailure each.
Focusedpreviousrepairs:241persistencepass,7nativeownerpass,4SQLrefs+Rustearlyrefusalpass,11unchangedSQLactivationpass.
Corrected effect failfirst pushed448c190ced, discriminatingred uncheckedbothpanic; checkedgreen2pass. EarlierredswrongrequestIDFK areINVALID; ledgercorrected.
Current idempotency test backup1pass log /var/tmp/m3/a1-cut/owner-registration-idempotent.txt.
No SHIP_RECEIPT ever exists. No PR opened, no draftstatechange, no release.

## Real gstack lifecycle and environment
Gstack1.109.1.0 checkout/code/garrytan/gstack revisiona244ab74b. Bun1.4.4 MUSTfirstPATH /home/ubuntu/.gstack/runtimes/bun/1.4.4.
Source /home/ubuntu/.gstack/install-verdicts/5bb13c37073316986f94e8cc2114694dae484bd5df8bd17c71762fc361d78bd1/8c507c18ddc7db99605c059a7f0708bcf7fedab52debe218687266bb53f350d6.env.
PATH also/home/ubuntu/.npm-global/bin forcodex; GSTACK_CODEX_NO_SANDBOX=1; TMPDIR=/var/tmp;CARGO_PROFILE_TEST_DEBUG=0;CARGO_TARGET_DIR=/var/tmp/m3/a1m/rust/target.
Actual addonbuild bun rust/scripts/build.ts (NOT bun run build:rust, nonexistent). Rusttoolchain1.100 cargo fmt inside rust succeeds.
Gbrainrecall/doctor brokenmissing@gskills/core infrastructure8487, don'trepair. Disk103GB/290~36%,keep<85%.
Neverprintenv/secrets. No new machines started. No UI/artifacts/videos.
Reviewround1/2 older actualoutputs retained, round2dirty abandonedrenderNOT_SENT never erased. No retrospective finishwrites perEmber.
Realplanner permits pass0,lastnone,priorrounds2,priorfull2 fullREADONLY final. lastfull incorrectly declaresunrunfinalfinished=>PR_ROUND_CAP; don'tuse tofakecompletion.
LatestEmber allows ONLY2readers next round; read realtool routingoverride instructions, cannot silently fabricate5orreceipt.
Real tools gstack-review-dispatch pass/stage/sent/mark/collect/judge/verify. collect alone does NOT advance manifeststates; mark intent,created,collected in order. All renderedbriefs must sentverbatim.
Latest five-readerledger VERIFIEDclean briefs5outputs5; outsideactualprovenancebound; no receiptbecauseMUSTs.
Need use handoff Step18-H noPR realgstack-ship-receipt, neverhandroll.
No staging/add-A, only namedfiles. No sourcefix until successor accepts latestbatchscope. No reviewagents rewritingcode.

## Other parallel deliverables inherited
A2 /var/tmp/m3/a2 pushedc473474e7f; testsinherited, per11MUST+notes evidencetable incomplete, dueMonDec14 6PMPST. Lowerpriority thanparts5–9.
x45 fixtures job394881e4 /var/tmp/m3/fx45/run-x45.sh stillrunning; script DELETESoutputs onlaunch,neverrestartcasually.
Lastfixture logs~147000/270000PGLite and114000/270000PG, retries0. OriginalDIAGcauseunknown. Finalswap/census/digestnotstarted. DueFriDec11 6PMPST.
Evidenceworktree /var/tmp/m3/evidence branchvorflux/managed-handoff-evidence lastknown60ff5de18e, refreshnotdone.
A1baseline fullround2 table /var/tmp/m3/a1-cut/final/round2-table.md; latest14table thisfile and final-readonly outsideoutput.

## Immediate successor steps
Readstandingrules, register repo, inspecttasks/jobs/branch/backupcommit. Receive Ember latest ruling verbatim.
Report ownership/accepteddate toEmber onlyifdecision/blocked/ready. Do notackroutine.
Switch to masterbranch without losingbackup; cherry-picktestfc615fc5af after verifyingref; productfixbatchnotstarted.
Plan reprotests for14batch then pushfailfirsttests, runtime red evidence; implement bounded repairs/split, nocovertformat.
Track capbefore exceeding, priorityCPUminimal. No secrets/liveDB/paidproviders foruntrustedtests.
Complete2readerfinalround+fourparity118guardsrealreceipt; anynewMUSTstoptable. NoPRtomaster.
