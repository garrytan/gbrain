# Part 5 re-cut rotation
Base master: 235b12cc36c6378eb80ef980d76ede2634759c79; fetched current master: 2b3cfbb550eef9f89727fd2fef7b99636d973067.
Top cut161: 30c0a21c6670414c22b8df902ee09a5607614802; no new slice after EMBER-part5-rotate.
EMBER-part5-recut-A: fresh-master re-cut, part5 only; plain commits/merges and new branch pushes allowed. No PR, CI, comments, bots, force-push or rebase.
EMBER-part5-gemini-batch: Ember owns one carbon/neon review batch per part PR; no per-slice READY. PR-cut at ~15K source lines or end5.1g.
Master merge remains OPEN: only plain-merge current origin/master at PR-cut top; not merged during rotation. Current four-check script against fetched master PASSED.
5.1a/d/e/f inventory empty; a-c inherited finished earlier; g remains in part5-remaining.json (exact member/module inventory). No strict credit added.
Next content input: 06f9d7dd34110604330ad05a362389099c8eb298 (vorflux/part5-catalog-write-gate); a-c reference dd8c6495a9ca090ecb613612551ad7b0e9cacf09.
AP triple completed together in157: readSharedSkillCatalogIdentity/deleteOriginHoldRows/deletePurgedPageHolds. Native page-ID-bound deletion explicitly refuses.
5.1i HELD. The V22 cutter driver lived only on the old machine and was lost at rotation; V22 cut results stay recorded in .handoff/state/p16.4-v22/ but cannot be reproduced.
V22 base, member, hub, owner and stub guards NOT reproduced. Strict counts remain 63/132 c and 72/172 d.
Recovery backup origin/vorflux/p16-4-handoff=8d78028c5f2d85f8c3638d392daee31393bb5b9a; 1248 blobs restored; 1080 active override objects verified.
Working state /var/tmp/p164-recovery; approved plan /code/.plans/subplans/orphan-placement-r2.md. Preserve old branches/backups.
Check1: TMPDIR=/var/tmp bun scripts/check-master-preserved.ts --head HEAD --master origin/master --json > master-preserved.json
Checks2+3: python3 /var/tmp/p164-recovery/check-slice.py <n> (scope/no deletes; old cutter candidate blob/bounds b1637505eeefa772c3fe3347c6f3df20b0529338; NOT V22).
Manual deletion audit: git diff --numstat BASE HEAD -- src rust; inspect every deletion; only approved part5 modules outside rust. Script has exact allowlist.
Check4 SQL: TMPDIR=/var/tmp GBRAIN_TEST_ALLOW_DATABASE_URL=1 DATABASE_URL=postgresql://postgres:postgres@127.0.0.1:5441/gbrain_test bun test test/engine-parity/<family>.test.ts > sql.log 2>&1
Check4 Rust: TMPDIR=/var/tmp GBRAIN_TEST_RUST_ARM=1 bun test test/engine-parity/<family>.test.ts > rust.log 2>&1 (require equal tallies, not hidden refusals).
Postgres restart: for i in 1 2 3; do docker run -d --name fu-pg$i --label vorflux.session=1346669d-9acd-4643-bdf9-f11d3b3374f3 -e POSTGRES_USER=postgres -e POSTGRES_PASSWORD=postgres -e POSTGRES_DB=gbrain_test -p 127.0.0.1:$((5440+i)):5432 pgvector/pgvector:pg16; done
Postgres readiness: for i in 1 2 3; do timeout 120 bash -c "until docker exec fu-pg$i pg_isready -U postgres -d gbrain_test; do sleep 2; done"; done
Guards: TMPDIR=/var/tmp bun test test/rust-engine-member-access.test.ts test/rust-owner-ipc-confirming-reads.test.ts test/engine-parity/coverage.test.ts > guards.log 2>&1
Typecheck SERIAL ONLY: TMPDIR=/var/tmp node --max-old-space-size=10000 node_modules/typescript/bin/tsc --noEmit --incremental --tsBuildInfoFile /var/tmp/cutN.tsbuildinfo > typecheck.log 2>&1
Top161 typecheck PASS; own SQL2/Rust2equal/guards18 PASS. 113-114 published typecheck PASS; 115-154 and156-160 individual typechecks pending (155 top PASS). Publication job stopped for rotation; branches preserved.
Frozen install trap: bun install --frozen-lockfile in cut1 fixed @gskills/core; later node_modules symlink cut1. Main checkout CLI still lacks package. Do not modify lock.
Coverage: methods arrays must use literal strings; helpers exported from spread native modules become served members. Regenerate bun test/engine-parity/coverage.ts --write.
Disk before: /dev/root 290G 250G 41G 87%; /code 98G 16G 78G 17%. After: /dev/root 290G 167G 124G 58%; /code unchanged.
Cleanup: cargo clean -p gbrain-store and -p gbrain-sim completed;82 clean published worktrees removed; addon/all commits retained. Use CARGO_PROFILE_TEST_DEBUG=0 and one absolute CARGO_TARGET_DIR per worktree.
Addon: /code/.generated_artifacts/p164-retained-addon/gbrain_engine.linux-x64-glibc.node SHA256 bf897b73735dd107cbc93ee00aebf72c9cbd923c32dc48daf4bebd428194cb44; Rust tree f77728f81fb71058819a9d247e9a0fe8dbb74c08 unchanged.
Known limits: empty controls are not populated parity. 154 unembedded vectors only;158 inline/missing only;159 missing manifests/vectors;160 client bindings only;161 selected projections only. All earlier limitations remain in session history.
Branch24 remote overlaps25 initial cbd5b0cdc0630f2dc5d94cdfee96552db87f6cbd; intended24 da3d62882c853acbcc049a3bb0c9394e9e8a555b. Do not force-push.
Uncommitted cut121 whitespace-only EOF removal preserved in .handoff/cut121-whitespace.patch; not a lost code change. No other uncommitted work except backup files.
Slice map: n | full head | member additions from classification diff (merge corrections included) | source +/-. All refs use vorflux/part5-master-cut-<n>.
1 | ed016495be55c22ac84e8345b902a937cd45c990 | readOpCheckpointRecords,writeOpCheckpointRecords,readOpCheckpointRecord | +92/-3
2 | 9057feee7d264b2625b7008acf6105ccd9bad456 | writeOpCheckpointKeys,appendOpCheckpointPaths,deleteOpCheckpointPaths | +93/-0
3 | 7705b76333c1c2bc09b6ad53018c71de12b6df0c | claimHousekeepingTurn,completeHousekeepingTurn | +60/-3
4 | 9b908ce1cdac0e1be66ac04e41e9cf2c7b5c4274 | inherited/correction; see commit diff | +0/-0
5 | 90410e28c301c5a20a1c7bd1efa113fccd98ebef | listSourceCheckpointRecords,insertOpCheckpointIfAbsent,upsertFenceTrendRunRecord | +97/-1
6 | 1a0cbebe21b0b9149f2e83fa5e41f5a00f2beabd | readWorktreeAdmission,hasDeferralRoom,readRefreshTiming,countHeldBehindImport,completeSyncedRefresh | +55/-1
7 | 24754d895ce52d7456dd1a34af0a3a4e591af33e | gitDurabilityStore | +215/-1
8 | 7e3d708ddfec5396b92d2a4021af8e971cb4dabd | topologyStore | +658/-12
9 | 27612e129b8af21a5930bc3ad4970cc232b85a48 | runSyncStatement | +743/-1
10 | 242dc413e808aeede31754e6e6877a376bf61ab7 | inherited/correction; see commit diff | +0/-0
11 | a799dbd2f4a2fbd59efe129c853a650d22951748 | listLocalWriters,revokeLocalWriterRow,readWriteRequestProgress,countOutstandingBySource,readTopologyChange,listTopologyRecoveries | +149/-1
12 | 08b3deecd2ac2093e3f3e891deaa8fd46af25fd7 | planFactPurgeIds,lockPurgeSource,deletePurgedTakes,deletePurgeTrustProposals,deletePurgeOpenLoops,deletePurgeWriteGateHolds,deletePurgeWriteGateReceipts,blankPurgeCoreEditNotices,deletePurgedFacts,deletePurgedChunks,listPagesForPurgeRewrite,updatePageBodyForPurge | +12/-12
13 | d0f749f4ce1e42b8c27d70cfd7b6da71b75b24a2 | listDerivedStreamSlugs,listMissingPreimages,redactPurgedBeliefKeys,listBeliefCarrierEvents,readBeliefEventValue,rewriteBeliefEventFields,rechainBeliefPriorHash,listBeliefQuotingRows,listPageBeliefLifetimes,listPagePurgeLiveClaims,listPageVersionFenceBodies,listLifetimeClaimEvents,listPurgeCarrierVersions,listKnownBeliefSubjectKeys | +310/-1
14 | d30c9fb76902c96260807f0548f680f0e7228691 | persistenceUpkeepStore | +258/-1
15 | eccc222c5d66815da0cd7ad50a72cf8c8866eb6c | listWriteRequestsByRequestIds,listWriteRequestRows,insertWriteRequestGroup,cancelWriteRow | +83/-0
16 | ec0fe500b538a12290531acf4f5f957a3d8d519d | groupPublishStore | +277/-1
17 | a9cfff381ea2e927e461f4f6c0a1eae6b5c892f6 | writerReleaseStore | +270/-1
18 | b67a3f9f7288eba7d79cb85123b19deadcef5a80 | listRequestsCarryingClaim,listStagingPartEdges,listStagingsHoldingClaim,purgeSubjectPageLive,listPurgePagesById,listPurgeMatchCandidates | +51/-1
19 | 4dbda44e09e412c0111f35e6c573b241015e5dcd | listRequestsForSlugs,readJournalCeiling,sweepJournalChunk,readEffectBytes,redactWriteRequestRow,releaseTerminalBytes | +191/-1
20 | ac67750d47b2b986700a6fd7e0e54c05fbbef324 | inherited/correction; see commit diff | +1/-0
21 | 2be1b481e5e4058e377e5a74ece363e5175cd131 | listOverdueHeldWrites,listOwnerRecoveryHeads,listSourceLastCommits | +87/-1
22 | 8ffb99e18bd6a56433f961af233a0655639793d0 | inherited/correction; see commit diff | +74/-0
23 | dd72ac941e2392ac48c52e5827a89132a56a1cfc | readLiveGenerationRow,readGenerationRestored,clearTieHeldGenerationRows,listHeldGenerationRows | +148/-1
24 | da3d62882c853acbcc049a3bb0c9394e9e8a555b | readIncompleteSyncReceipt,readOpenPassWork,readIncompleteSyncReceiptRows | +155/-1
25 | a49032d1e4f1c1838c308410b1d7c0e9d12296ae | inherited/correction; see commit diff | +1/-0
26 | cf2ef55ed07dcbcc2052025b4abf7bf8441ce332 | listLivePageTitles,computeFactFingerprints | +24/-1
27 | 27bb35df1132691d2882716d27dbf30003c6d2a4 | inherited/correction; see commit diff | +0/-0
28 | 10e1be678d3f1ba20ba60b4660c77cde4944c8ed | inherited/correction; see commit diff | +0/-0
29 | cce8bbb9d8d267d026e1b76ac4dbc05134c8241f | expireStaleWriteClaims,hasClaimableWrite,selectClaimableWrite,listHostConsumerRows,stampWorktreeHeartbeats | +86/-0
30 | 0ebc909c50dfcb0255ff4228abc0ed0270350ce8 | readWriteWatermarkRow,readSourceCheckoutRoot,readUnembeddedPageSummary | +90/-0
31 | 1b603511562c07c1bfb0ce1fd3841658a9c50908 | selectClaimableLaneHead,stampLaneHeadClaim,reclaimReleasedWrite,chargeTransientInterruption | +153/-0
32 | ae420e5e0b30d79d77451da2f2a430672542672e | inherited/correction; see commit diff | +1/-0
33 | 4151efc76f5b2f62269122a9b692ee92e94b0b0b | readBeliefTombstones,readLegacyClaimFingerprints | +40/-0
34 | 28ae08b3980b77d65dc28112e6f537decb319819 | readTopologyChangeDigest,insertTopologyChange | +43/-0
35 | e05e30f1bcb3b279663f769092d302bdd682a8fe | insertWithdrawalEffects,insertRemirrorEffects,readRemirrorEffects | +77/-0
36 | b2fffd9b933368664ed3b3f9ff7e7c89fb29789f | expireFactSuperseded,expireFactAtDate | +19/-0
37 | 640315119dd0f6816f36ae0565c5590a3d9316f5 | readFactPreimages,restoreFactPreimage,listFactIdsBySourcePrefix,expireFactRows | +112/-0
38 | bc13d38275e1bb397a7ce30a7f528a6eafe04bdd | listFenceHoldRows,lockGenerationKey | +53/-1
39 | 9b4e26c51a1a6e3141606a86e16da57b14320ae5 | listActiveFactsForEntity,readFactSubject | +40/-1
40 | c10800237396fc069cb1f5268aa6cac994bb462a | advanceSyncCheckpoint | +57/-0
41 | 6eced49535c1ba7a6f520a255a5601ac5b38e919 | readSyncAdmissionSettingRow | +18/-0
42 | 27e31c1f2349997ff9dfb6424390041e33b8d83f | hasSegmentStorage,listRevivalPages | +28/-1
43 | f561231371174a36d6226f324788b04fe56ec8a9 | inherited/correction; see commit diff | +2/-2
44 | 9eb29672e1b4a55461166f7a471a8efd200b0fe7 | inherited/correction; see commit diff | +2/-2
45 | 3b8ca4e6db665010b601e0520b98247b17a580b2 | inherited/correction; see commit diff | +2/-2
46 | 26231e9561181719649bbbd18e8bba7913ed7bfc | readFactActivity | +19/-1
47 | 3a992fa1e4a8cb6863c990bc74703be002dab151 | readCurrentWriteTrust | +22/-1
48 | 3a2be69f6deafff6a6e509347e1e70ee9a36252f | listLiveSlugSourceIds | +23/-2
49 | 927802de29263a527b218d5f0dc667ff68497e13 | listDerivationClaimForms | +23/-0
50 | 04fd4c42251e41854e8e7d88412336413d168140 | listFenceRetireCandidates | +31/-0
51 | 95e05dc1e6afea1e4da356a59a4dd5976b2bfc31 | listUnattributedFacts | +38/-0
52 | f1cd2f313a8ec17e8f5dbaa431cb6ab91d1a82fb | readSourceWriteRow | +24/-1
53 | 645d06b29b4ca846d06e0efea0c6951c6ae2ba51 | hasCoveringFactWithdrawal | +20/-1
54 | ca0828d1b09266737fcb0304a82193c5074d2199 | readRequestIndexStates | +22/-0
55 | 518c7e2284e2bc39773cb5b69f79e920f8656354 | resolveChainAnchorRows | +45/-0
56 | af92cb31f635a0d2c81c81fd0bf78f735e59c794 | hasSharedSkillPack | +20/-1
57 | 52814d5db575034aae6296748ec3b12db4d7db37 | inherited/correction; see commit diff | +0/-18
58 | 303daf3e70de1ed1342fc564a838402f493bb826 | inherited/correction; see commit diff | +0/-18
59 | af483b74d0a167a9ee52966030897b56becb1135 | inherited/correction; see commit diff | +2/-0
60 | 53eadc39d13486048ffa9ab582c8741085579ee2 | inherited/correction; see commit diff | +0/-0
61 | 73ead78de069242f879153e10326247bd072c4d0 | inherited/correction; see commit diff | +0/-0
62 | 18247dfabac2f8b5813cb0cc3138b26aefef415f | inherited/correction; see commit diff | +0/-0
63 | 933dc336984616b62a3ee167e1f632f2a9eb5138 | listWantedPages | +81/-0
64 | 72b4569754601cd892eb300d2e8da3df14db874c | continueDerivationSweep | +43/-9
65 | b86d7c2a6d790fb7ed65e82b787387f9e8bdc939 | readPrivateOnlySlugs | +40/-0
66 | 4a1ac7fb2ad7fd9a3955865d027970f81c752679 | isFactWithdrawn | +18/-0
67 | db443375459bae43a9a5b71081e8984c9a75f9b9 | readPageWorldVisible,readCallerPageAccess,readPageHiddenFromCaller | +87/-1
68 | 5a9de51059aa90870999075608e34961b2f91658 | moveFactWithdrawalSubject | +14/-0
69 | e2c56b5aeafcdfcfb876c86836150b98608fe86e | readFactWithdrawalClaim | +31/-2
70 | d75d384e729fe65458dd88267927110f23ba0270 | countOauthAccessTokens | +19/-0
71 | 6df320f0cad3aa308dbbb0e17290b072667a87b6 | applyRetrievalRatings,readRetrievalEvent,insertRetrievalEvents | +199/-1
72 | ae59e35dc162f77ae6b2d35f34c80f714ced0009 | recordSearchTelemetry,readSearchStats | +98/-1
73 | 8954b88d0dd4ea0b0d58c51b43cea97333615cae | readFeedbackStatus,listAccessMemberRows,isAccessStateUnreadable | +113/-1
74 | 4c776b50861920a3372be9ec8497b75c92e924ac | readSiblingGroupRows,readIdentitySiblingCandidates,findExactSlug | +85/-0
75 | 30cf6ab241d29a1809a516a277d96de4e090603f | deleteRekeyLosers,repointSupersededToKept,clearOntologySlots | +62/-1
76 | 5c2b70e638396b2edef5afc50157779039cb146d | listRekeyLosers | +104/-0
77 | cb1e6fea7cfd43b1f3aa2c851b602b60f7ffca64 | readAccessStoreConfig | +21/-0
78 | 71e94b7ede432c3563bf02e51245c964bc8de6df | readGraduationGateRow | +10/-0
79 | f813d9b259dcdcb6fbd503f582ce0e8d005435ba | recordRenameAlias | +60/-0
80 | df8372570774cdb74f078e3a91bd18d41016a634 | inherited/correction; see commit diff | +0/-2
81 | 8d43b0d99a78a74ec7c4971be396723484aebbfa | inherited/correction; see commit diff | +0/-2
82 | 02c597e02f9d84f3cb3de73e8c31f621a9e5ddbd | inherited/correction; see commit diff | +0/-2
83 | 2a45d6a343394f7e52c0a1b3913c95a1c9ef9826 | inherited/correction; see commit diff | +0/-2
84 | 318d8c83e47eeacc69da2aafdccd302b06fb65b0 | inherited/correction; see commit diff | +0/-2
85 | 7a734fe2a570dc50f276c64fe0d319a9cd0d86e0 | inherited/correction; see commit diff | +0/-7
86 | 07a2e558c6ea639350b28246cd021a9fdc4b872e | inherited/correction; see commit diff | +0/-7
87 | 271d3fa0b6fb6cbe5bacf1062a0ffe233fe47489 | inherited/correction; see commit diff | +0/-7
88 | 9d71d1615e7a1a4da1717b404911841644ec47dc | inherited/correction; see commit diff | +0/-7
89 | 20334ac366e57542f2e5d2b3cf7b9acdb7e86cfa | inherited/correction; see commit diff | +0/-7
90 | acd9c06730f81595721f824616d10b2c79d36f38 | inherited/correction; see commit diff | +0/-7
91 | cba3d5f0b480917539727efdb88f3b7726606c19 | inherited/correction; see commit diff | +0/-0
92 | 8c3331709ff60b2b8051bb819896309c4123af9a | inherited/correction; see commit diff | +0/-0
93 | 47e39f1dfa2bb9e9313431fa250018f1e832e425 | inherited/correction; see commit diff | +0/-0
94 | 214d98cc709cfc4a2cc4425e8f467286dd0f2858 | inherited/correction; see commit diff | +0/-0
95 | 8045529ef5c32372750fa2e979d47824ffe9038a | inherited/correction; see commit diff | +0/-0
96 | f9a9bab4d0ab2408c2dee35595cf206ee1769389 | inherited/correction; see commit diff | +0/-0
97 | 1f803805b4432828dcd0bedd256dd871187b5c03 | inherited/correction; see commit diff | +0/-0
98 | 862cc381de712a732b2b5b0b39ef2474da365cec | inherited/correction; see commit diff | +0/-0
99 | 08ef1c5389a7b641d92287a103b9d0f3e178482b | inherited/correction; see commit diff | +0/-0
100 | 62ce70a6346f63c5b20b5a865e8c1f75aeb02912 | inherited/correction; see commit diff | +0/-0
101 | 945768fb71c85f34509060fbc12f3e98e15ce896 | inherited/correction; see commit diff | +0/-0
102 | a17b39188f05c25127e1c54c9df11824bae0fdb8 | inherited/correction; see commit diff | +0/-0
103 | 911e8559667a7e37155a0ce30d19424b9f388829 | inherited/correction; see commit diff | +0/-0
104 | a10b82df1230b00459aae8c29d644c5ecf08491f | inherited/correction; see commit diff | +0/-0
105 | b3b3cf0542b507641ba57bbc6381ea748b836347 | inherited/correction; see commit diff | +0/-0
106 | ce23081d2d41c413810acf61859441149e817bc9 | inherited/correction; see commit diff | +0/-0
107 | ce5f8348c11a0af0b199f61693209ea41bc4b26e | inherited/correction; see commit diff | +0/-0
108 | be4f754c331059318901f983cc667833d79b6aa9 | inherited/correction; see commit diff | +0/-0
109 | 8cba5da12477461725a14a6fe571a3cc4688bb1c | inherited/correction; see commit diff | +0/-0
110 | bbe3039cf50e780f123901a4e05ca99c825d19df | inherited/correction; see commit diff | +0/-0
111 | dd84d11054e546c4a986a970ac9c2b85b0d9d633 | inherited/correction; see commit diff | +0/-0
112 | 8b8efcc0786c88ac94c97636b0302cff706c0047 | inherited/correction; see commit diff | +0/-0
113 | 8ca338284854e0909e0325a139480eeb09aade62 | issueOauthTokens | +49/-0
114 | c1584880a6a94c1f55c9fe281cfb1f5b48120bc3 | deleteOauthTokenByHash,deleteOauthClientTokens,deleteOauthClientCodes | +43/-1
115 | 49626d8d3d058c1781c8c33b0499ff04fc9ef677 | listAccessTokenRows | +19/-1
116 | 73cf0ee06e9e95aaeaf9c273ae417e29f0fcd5ba | readLatestCatalogProvenanceAudit,persistOauthClientGrant | +124/-1
117 | ecb0b96ca0e2b642b3ce96c1114e21218efde012 | deleteSourceRecord | +47/-0
118 | 369f9fe6c94cf7a6c88615c6c3857c4ce8a2c5a1 | deletePurgedSlugHolds,listPageSecretOccurrences,deletePurgedSlugStoreRows | +92/-1
119 | fb8e79f6eca35799a24f5cc4f1c762f56575ba81 | readTimelineVersionBody,listTimelineVersionWitnesses | +44/-0
120 | 70e1384020752def9a98e0e5a278857874c3a324 | countPeopleFolderPages,filterUnarchivedSourceIds | +62/-1
121 | 9e7042efaeb7885be046e95bf9e358603f39daf8 | pageHasFrontmatterKey,readPageTierRows,readPageTierRef | +44/-0
122 | d984f636c7ded8e21d644c7bf1c7ae712588baee | readInlinePageRegions,readPageChunkerVersion | +37/-0
123 | f84ad7bde60b34fb459aed9b2ce3b68b8314248b | deleteTakesByIds,listTakeIdsLeavingFence | +30/-0
124 | 15fd42ffa68267199f759efec3bfc8307f4f248c | readAccessPolicyMarks,hasAccessPolicyState,readAccessStateUnreadable,listAccessCoverage,readAccessPolicyRevisions,listAccessRules | +136/-1
125 | a9ed1221365e7f37143a68514e2ed3a85830a1c3 | lockAccessPolicy,ensureAccessPolicyState,writeAccessStoreConfig | +53/-1
126 | 5769ec8e44d95565e0524b972f91a8f5cc233339 | approveAccessPolicyRevision,markAccessRevisionsApplied,insertAccessPolicyRevision | +71/-1
127 | e76327de27b9848aa0fa9f003dfdaf6fd16d9643 | replaceAccessInvalidCoverage,finishAccessRestamp,restampAccessWindow,applyAccessRuleChanges | +99/-1
128 | fabcd2f13bf3345590dff3fe8f2834f57089b4da | readTokenLifetimeClampedClients,setOauthClientTokenTtl,oauthClientLive | +39/-0
129 | 5fdfb0fa9b2e8eae9cbabb312721ead17fecdee5 | setAccessTokenReadSharedRevision,readActiveAccessTokenGrant,accessTokenLive | +54/-1
130 | d40d03fd2efd266e302cc8af2076085e1abb50d5 | touchAccessTokenLastUsed,lockLegacyAccessTokens,lockActiveAccessTokens | +71/-1
131 | 514105825dd2faaaa1ec8a3c0bfd3ba9f01cd28c | writeAccessTokenPrivateGrant,writeAccessTokenGrant,convertLegacyAccessTokenGrant | +99/-1
132 | 6113db361f1e9adac72c06aec09db9cf87156712 | readSourceAttestState,readLiveOauthClients | +30/-1
133 | 5243ef97317fbb05ebd4c1df8f880dc9b72e1cd4 | hasPositionedPageFacts,listPageFenceFactCells,listPageTakeRowNums,hasFenceAbsentHold | +68/-0
134 | ba36e6a5fdf881392d38ff6416e577d2f5dc2bcb | listFactsAboveWriter,readLiveFenceFactAt,listTrustedPrivateCopies,listOccupiedFenceRowNums | +83/-0
135 | 8a059bcb6c0677a020ef0475debc3f8ae8cde74b | refreshFenceFactFields,expireFenceFacts | +49/-0
136 | b1b720eae081dffd5d71f440985ef4f5ce77beea | moveGuardedFenceRows,detachFenceFactRows | +35/-0
137 | 2693dd5de610d0c8555ba0f7d898839c174d05c0 | writeFenceTakeResolutions,clearChangedTakeResolutions | +42/-0
138 | dbbe7786e1837281c4ae493101ba67484839dd43 | listHeldRows,listGuardedTakeRows | +95/-0
139 | 52d6dfbf8725c0b746dd53baf3f063ddf9a74652 | insertCanonicalTimelineRows,listStoredTimelineRows | +42/-0
140 | e382fcac7b47f11a91881fe81dbe1fa5d914440e | readOpCheckpointDoc,listSourceIds | +35/-0
141 | 3d216f6abba4005368b158a2d78de724f6a8f3b7 | settleWakeForget,claimWakeForgets,queueWakeForget | +67/-0
142 | b85d43f88d265bf14c9ec786640152549b2388c1 | settleWakeWatch,claimWakeWatch,endWakeWatches | +82/-0
143 | 1c9aab607a02424b594debdffb6914c080ccb108 | logMcpRequest | +36/-0
144 | f89d7454ab67c1b029fb342d1407e6843c138b30 | inherited/correction; see commit diff | +1/-1
145 | ab8a0f35c389ccf7b74376571eef0322d35cb98d | inherited/correction; see commit diff | +1/-1
146 | a842b1aa851e478f049405927f37d235c3dac919 | inherited/correction; see commit diff | +1/-1
147 | 431f5315a4dc63bc0392df023893818edb564ce2 | inherited/correction; see commit diff | +1/-1
148 | 9affaae7fc91f7fe021ddb313b2f3e90a2397796 | inherited/correction; see commit diff | +1/-1
149 | 8116b511e04e9a2fccf0aaa793f7a1eb5649f0fc | inherited/correction; see commit diff | +1/-1
150 | 3999a2e036c357a2b09d4a9a6572a87225c179fe | inherited/correction; see commit diff | +1/-1
151 | e6f6b8528952d49a940915948ebc618d967e1d00 | inherited/correction; see commit diff | +1/-1
152 | 597e461b466018fa4b96fc1d366eeeb4f1db28c4 | inherited/correction; see commit diff | +2/-0
153 | 53ff9006fb8639ec836c1adf8bbf6d363616bf1a | inherited/correction; see commit diff | +2/-1
154 | 8d9b0e46ef0ff7aef21eb2aeae6cd9ea15b01276 | inherited/correction; see commit diff | +2/-1
155 | d9e231e6e2a9f82d3d459e6b893a1f1dccca47f0 | inherited/correction; see commit diff | +2/-1
156 | 22d23b5fb830b230d7912f48b833a72b65d26c15 | inherited/correction; see commit diff | +2/-1
157 | 9de3d9c4ed028354b92d93a3f5e3746264e49681 | deletePurgedPageHolds,deleteOriginHoldRows,readSharedSkillCatalogIdentity | +77/-0
158 | ed25d60f12e4a570fb227ba2a97d38579e057a24 | listSegmentChunkRows,listLiveEmbedSegments,readSegmentChunkInputHashes,listSegmentedStaleRows,countSegmentedEmbedRows,hasLiveSegmentedPage,readSegmentedRewritePage,readSegmentedRechunkPage,readSegmentedLivePage | +210/-0
159 | 41ae114870a5e72b5a1883ac51b592ab03f0c6fb | installSegmentedVectors,setMaterializingRevision,setSegmentedVersionHash,splitManifestGeneration,restorePageDeletedAt,restorePageUpdatedAt | +127/-0
160 | 4ac69cd98aaeed7e879f961cbe2c5beff331803a | writeCredentialReadsUnscoped,writeCredentialBinding,readCredentialBindingForUpdate,listAudienceAccessMembers,listAccessMemberLinks | +106/-0
161 | 30c0a21c6670414c22b8df902ee09a5607614802 | deleteOAuthClient,readOauthClientColumns,patchOauthClient,insertOauthClient | +225/-1
Resume tools: copy .handoff/rotation-tools/* to /var/tmp/p164-recovery/; recreate cut-161 worktree there from remote161. Old-cutter dependencies and inventories are included.
Every local cut commit is reachable from origin; some cut refs are behind remote descendants (not unpushed). Do not force-update them.
