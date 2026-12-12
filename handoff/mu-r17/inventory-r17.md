# Round-17 `--as` inventory (revision 1)

Base 67077c9fcf (vorflux/mu-unitB at the start of round 17). Round-17 head: see HANDOFF.md. This file carries the round-16 table (handoff/mu-r16/inventory-r16.md) forward and gives every one of its 65 open rows (46 LEAK-OPEN, 19 PARTIAL) a round-17 verdict with the commit or the reason. Commit SHAs in the notes are the SHAs measured during the round on the work branch; handoff/mu-r17/sha-map.txt maps each one to the commit pushed to vorflux/mu-unitB.

## (a) Counts

| Verdict | Round 16 | Round 17 |
|---|---|---|
| CLOSED | 57 | 101 |
| PARTIAL | 19 | 0 |
| LEAK-OPEN | 46 | 0 |
| ALREADY-COVERED | 17 | 21 |
| NOT-READ-VISIBILITY | 64 | 81 |
| UNVERIFIED | 0 | 0 |
| **Total** | **203** | **203** |

The four GUESS/UNTRACED sites of round 16 are settled: row 1 (search.ts:203) NOT-READ-VISIBILITY, row 4 (entitySavedFacts argument) LEAK fixed, row 71 (referrers) ALREADY-COVERED, row 78 (store-members findTrajectory) ALREADY-COVERED. Each note gives the reason.

### The 65 round-16 open rows by root group and round-17 verdict

| Group | Rows | CLOSED | NOT-READ-VISIBILITY | ALREADY-COVERED | open |
|---|---|---|---|---|---|
| A operator fence | 5 | 5 | 0 | 0 | 0 |
| B think | 4 | 4 | 0 | 0 | 0 |
| C quote and render gates | 18 | 16 | 1 | 1 | 0 |
| D scope, takes, paging | 17 | 8 | 8 | 1 | 0 |
| E byte oracle and cap | 6 | 4 | 2 | 0 | 0 |
| F held rows | 3 | 1 | 0 | 2 | 0 |
| G other | 7 | 1 | 6 | 0 | 0 |
| no open site in r16 re-read | 5 | 5 | 0 | 0 | 0 |

Open sites with a reason: none. No row is LEAK-OPEN or PARTIAL after round 17.

## (b) Round-16 open rows, round-17 verdict

| # | Base file:line | r16 verdict | r17 verdict | group | evidence (red -> fix commits, or reason) |
|---|---|---|---|---|---|
| 1 | src/core/ops/search.ts:203 | LEAK-OPEN | NOT-READ-VISIBILITY | G | search.ts:203 passes remote to resolveEvidencePlan; evidence-delivery.ts:281 uses it only for the remote return-budget clamp (RETURN_BUDGET_MAX_REMOTE_KEY). Volume, not content: the rows are filtered upstream. |
| 4 | src/core/ops/search.ts:434 | PARTIAL | CLOSED | C | search.ts:~434 entitySavedFacts remote = appliesHiddenCitationPolicy(ctx) [S1 5cde374a20 -> 4c0000a67e] |
| 8 | src/core/ops/search.ts:1338, 1340 | PARTIAL | CLOSED | F | search.ts:~1340 assemble_evidence local branch stamps trust with worldOnlyFacts(ctx.remote) [F1 c792678d44 -> 2bcdb7c88a] |
| 9 | src/core/ops/facts.ts:148 | LEAK-OPEN | NOT-READ-VISIBILITY | G | facts.ts:146-149 extract_facts origin: a write path; as-preview.ts keeps ctx.remote false so write trust is unchanged. |
| 13 | src/core/ops/facts.ts:651 | LEAK-OPEN | CLOSED | C | facts.ts:~651 withDecideContested remote = appliesHiddenCitationPolicy(ctx) [S4 59953123a3 -> afe06d8ce6] |
| 14 | src/core/ops/facts.ts:698 | LEAK-OPEN | CLOSED | D | facts.ts:~698 factEntitySlugs excludePrivate under --as [S1 5cde374a20 -> 4c0000a67e] |
| 17 | src/core/ops/get-page-body.ts:366, 373 | PARTIAL | CLOSED | E | get-page-body.ts segmentedFullReadError tells --as the member projection size [E1 46c860749b -> ad94638c22] |
| 22 | src/core/ops/pages.ts:208, 254, 315, 318 | PARTIAL | CLOSED | A | pages.ts:315 fence strip under --as via readerVisibleBody [A1 6610e05016 -> 12814b2bdd]; pages.ts:254/318 caps: NOT-READ-VISIBILITY after A1 (they measure the stripped member body; volume only). |
| 23 | src/core/ops/pages.ts:207-208 | LEAK-OPEN | CLOSED | C | get-page-projection.ts:207 resolvePageQuoteFlags [C1 05fb81534f, e2949b470f -> ee01147861] |
| 24 | src/core/ops/get-page-projection.ts:44, 60 | LEAK-OPEN | CLOSED | C | get-page-projection.ts:44/60 quarantinedView remote flag [C1 05fb81534f, e2949b470f -> ee01147861] |
| 27 | src/core/ops/valid-time-read.ts:315-317 | LEAK-OPEN | CLOSED | E | valid-time-read.ts:317/318 own + quotes [C2 c3e0f84a5a -> 1800c4217f]; :319 window cap NOT-READ-VISIBILITY (volume of the already-quoted edition). |
| 28 | src/core/ops/valid-time-read.ts:325 | LEAK-OPEN | CLOSED | A | valid-time-read.ts:327 successor uses the same predicate as reason() [C2 c3e0f84a5a -> 1800c4217f] |
| 29 | src/core/ops/known-as-of.ts:55 | LEAK-OPEN | CLOSED | C | known-as-of.ts:56 source choice [C3 b75364313a -> 65b9a9776e] |
| 30 | src/core/ops/known-as-of.ts:102 | LEAK-OPEN | CLOSED | G | known-as-of.ts:103 readable() ledger visibility/quarantine/owner-lifetime gate [C3 b75364313a -> 65b9a9776e] |
| 31 | src/core/ops/known-as-of.ts:151 | LEAK-OPEN | CLOSED | C | known-as-of.ts:153 quotesInterval [C3 b75364313a -> 65b9a9776e] |
| 33 | src/core/ops/search-exact.ts:206-207 | LEAK-OPEN | CLOSED | C | search-exact.ts:206-207 operatorMeetings + quoted [C1 05fb81534f, e2949b470f -> ee01147861] |
| 34 | src/core/ops/chunks.ts:93 | LEAK-OPEN | CLOSED | C | ops/chunks.ts:93 page quote info [C1 05fb81534f, e2949b470f -> ee01147861] |
| 42 | src/core/ops/chronicle.ts:412, 415 | LEAK-OPEN | ALREADY-COVERED | C | chronicle.ts:416 already passes remote: appliesHiddenCitationPolicy(ctx); the loader filters key on it. |
| 43 | src/core/ops/verbs.ts:321 | LEAK-OPEN | CLOSED | C | verbs.ts:321 omitQuarantined [C1 05fb81534f, e2949b470f -> ee01147861] |
| 44 | src/core/ops/verbs.ts:407 | LEAK-OPEN | CLOSED | C | verbs.ts synthesize passes remote: appliesHiddenCitationPolicy(ctx) to runThink [T1 8c0bd4f2bb -> c66148ddd6] |
| 45 | src/core/verbs/entity-card.ts:527 | PARTIAL | CLOSED | C | Folded into row 46. |
| 46 | src/core/verbs/entity-card.ts:565 | LEAK-OPEN | CLOSED | C | entity-card.ts:723 open-loop threads skipped under readerRemote [S2 c247b26157 -> 0cad8c01e5]; entity-card.ts:565/705 keepVisibility: NOT-READ-VISIBILITY (no private facts-row text reaches the card; re-read this round). |
| 49 | src/core/search/facts-arm.ts:208 and 408/432 | PARTIAL | CLOSED | n/a | No open site (facts-arm.ts:208/408/432 ALREADY-COVERED; N2 closed). |
| 52 | src/core/ops/context.ts:687-745, 760-762, 812-862 | LEAK-OPEN | CLOSED | D | context.ts:~760 readHolders: a non-owner --as reads world takes only [D-takes b1479f93ec -> 3ac33fbf0c] |
| 53 | src/core/ops/claims.ts:45, 63 | PARTIAL | CLOSED | A | claims.ts:63 readerVisibleBody [A1 6610e05016 -> 12814b2bdd; test moved to test/claims-as-preview-fences.test.ts] |
| 54 | src/core/ops/known-names.ts:148, 209, 219, 250, 264 | LEAK-OPEN | NOT-READ-VISIBILITY | D | known-names.ts:209 a non-owner --as is refused by assertMayRead; :250 --as returns an empty list (less); :264 byte cap (volume). Classified by the family-D pass from an earlier read; not re-read this round. |
| 55 | src/core/ops/links.ts:322, 485, 569, 642, 670 | PARTIAL | CLOSED | D | links.ts:322 per-source split, context.ts:808 linkReadScopeOpts, links.ts:394 hint [D-links 6d29e611cb -> 20257c0ad7]; links.ts:569 NOT-READ-VISIBILITY (worldLinkContexts at :572 already keeps only contexts inside the sanitized readable body under --as via worldOnlyFacts; presentEdgeContext adds a length cut); links.ts:642 NOT-READ-VISIBILITY (--as keeps the outbound-only default: shows less); links.ts:670 ALREADY-COVERED (pinned, e1c21440f4). |
| 56 | src/core/ops/backlinks-paged.ts:159 | LEAK-OPEN | NOT-READ-VISIBILITY | D | backlinks-paged.ts:159 aliasScope: aliases only match rows already source-scoped. |
| 57 | src/core/ops/link-paging.ts:98, 133 | LEAK-OPEN | NOT-READ-VISIBILITY | D | link-paging.ts:98 all=true: volume only. |
| 58 | src/core/ops/read-paging.ts:42-107 | LEAK-OPEN | NOT-READ-VISIBILITY | D | read-paging.ts:42 remoteMax clamp: volume only. |
| 59 | src/core/ops/graph-rank.ts:110, 162, 206 | LEAK-OPEN | CLOSED | D | graph-rank.ts:110 readCoverage, :207 excludePrivate, :160 omitQuarantined [D-rank 0cf679a0a3, a7f8b8760b -> 62eea933f4] |
| 60 | src/core/ops/whois.ts:156 | LEAK-OPEN | CLOSED | D | whois.ts:156 [D-whois dfcd5dd6ce -> c1fc9a0eba] |
| 61 | src/core/ops/entity-identity.ts:60 | LEAK-OPEN | CLOSED | D | entity-identity.ts:60 [D-identity c29b78f38d -> d020d0e910] |
| 62 | src/core/ops/sources.ts:67, 190-191, 256, 346, 367 | LEAK-OPEN | CLOSED | D | sources.ts:256 uses federatedSearchScope under --as [D-sources 7d4b6d6561 -> 92c9b75a17] |
| 63 | src/core/ops/files.ts:87 | LEAK-OPEN | NOT-READ-VISIBILITY | G | files.ts:87 strict upload path: a write gate (validateUploadPath), not a read. |
| 64 | src/core/ops/orphans.ts:78 | LEAK-OPEN | CLOSED | D | orphans.ts:78 scopeInbound [D-orphans 6963d5cb01 -> 3164284907] |
| 65 | src/core/ops/tags.ts:20, 90 | LEAK-OPEN | CLOSED | C | tags.ts:90 tag quoting [C1 05fb81534f, e2949b470f -> ee01147861] |
| 66 | src/core/ops/takes.ts:42, 68, 78, 179, 363 | LEAK-OPEN | NOT-READ-VISIBILITY | D | takes.ts:42 notice only (--as shows less); :68 shape of rows already filtered by readHolders (row 52 fix); :78 write-param shape. |
| 68 | src/core/search/evidence-delivery.ts:1266, 1296, 1718 | PARTIAL | ALREADY-COVERED | F | evidence-delivery.ts:1296 worldOnlyFacts(...) reads currentCallerAccess, so it covers --as. |
| 69 | src/core/search/explain-target*.ts, explain-target-hidden.ts | PARTIAL | CLOSED | n/a | explain-target-hidden.ts:15: the returned-target early return is gone, and hiddenCutTrace drops arm observations [N6 1fdce4c519 -> 222462591b] (NOTE 6). |
| 71 | src/core/mentions/referrers.ts, src/core/mentions/siblings.ts | LEAK-OPEN | ALREADY-COVERED | D | referrers readerBody: the card path passes readerRemote (the --as policy); readTargetReferences is fail-closed; readPackReferences is gated by include_private. |
| 72 | src/core/learning/read.ts (5), learning/decide.ts (6) | PARTIAL | CLOSED | n/a | No open site (learning/read.ts:54 CLOSED-R1; decide.ts gates are a scope check). |
| 73 | src/core/questions/service.ts (8), questions/pages.ts (1) | PARTIAL | CLOSED | A | questions/service.ts:57 requireOwnerCapable under --as [D-questions 84bb20980e -> 5fb07a44d8] |
| 74 | src/core/think/index.ts (8), think/gather.ts (3), think/decide.ts (5), think/persist-take.ts (1) | PARTIAL | CLOSED | B | think sites via the callers (ops/takes.ts think, verbs.ts synthesize) [T1 8c0bd4f2bb -> c66148ddd6]; think/decide.ts:163 NOT-READ-VISIBILITY (routing/spend). |
| 75 | src/core/think/gather.ts:146, 148, 155, 158 | LEAK-OPEN | CLOSED | B | Folded into row 74. |
| 76 | src/core/think/index.ts:927, 1068 | LEAK-OPEN | CLOSED | B | Folded into row 74. |
| 77 | src/core/context/chronicle-context.ts, src/core/context/proactive-brief.ts, src/core/context/pack-brief.ts, src/core/context/retrieval-reflex.ts | PARTIAL | CLOSED | C | pack-brief.ts local = !appliesHiddenCitationPolicy(ctx) [S3 eb0d31b8d6 -> 38087f135f]; chronicle-context.ts:50-51 ALREADY-COVERED (chronicle.ts:416 passes the --as policy). |
| 78 | src/core/rust-engine/store-members/facts.ts:1, owner-ipc/whole-op.ts:1, served/remote-fact-readable.ts, served/remote-trust-floor.ts, served/remote-arg-scope.ts (4) | PARTIAL | ALREADY-COVERED | F | store-members/facts.ts:325 worldOnly = opts.remote !== false: every op caller passes worldOnlyFacts(ctx.remote) (insights.ts:366, think/index.ts:813), which covers --as; the CLI callers (eval-trajectory, founder-scorecard) are CLI-only, where --as is refused. |
| 79 | src/mcp/dispatch.ts:1478-1479 | LEAK-OPEN | NOT-READ-VISIBILITY | D | dispatch.ts:1478 budgetMcpRecallResult: a compaction cap over rows already filtered. |
| 80 | src/mcp/dispatch.ts:747, 796 | LEAK-OPEN | NOT-READ-VISIBILITY | G | dispatch.ts:747/796/847 notices only (--as shows less). |
| 84 | src/core/ops/get-page-projection.ts:90 | LEAK-OPEN | CLOSED | C | get-page-projection.ts:88-91 neutralizesBody [C1 05fb81534f, e2949b470f -> ee01147861] |
| 85 | src/core/ops/known-names.ts:250 | LEAK-OPEN | NOT-READ-VISIBILITY | D | Same site as row 54. |
| 86 | src/core/ops/known-names.ts:209 | LEAK-OPEN | NOT-READ-VISIBILITY | D | Same site as row 54. |
| 87 | src/core/ops/known-names.ts:264 | LEAK-OPEN | NOT-READ-VISIBILITY | E | Same site as row 54 (byte cap). |
| 88 | src/core/questions/service.ts, src/core/questions/pages.ts | PARTIAL | CLOSED | A | Same site as row 73. |
| 89 | src/core/config.ts:1, src/core/types.ts:2, src/core/engine-sql/facts.ts:2 | PARTIAL | CLOSED | n/a | No open site (engine-sql/facts.ts ALREADY-COVERED or CLOSED-R1). |
| 93 | src/core/ops/get-page-body.ts:268 | LEAK-OPEN | CLOSED | E | get-page-body.ts:~268 and known-as-of.ts readAsCaller throw under --as [E2 0f0b68c97e -> 78e7c8f7c6] |
| 94 | src/core/ops/valid-time-read.ts:225 | LEAK-OPEN | NOT-READ-VISIBILITY | E | valid-time-read.ts:224-226 inline cap: after A1 it measures the stripped member body; volume only. |
| 95 | src/core/ops/valid-time-read.ts:320-321 | LEAK-OPEN | CLOSED | C | valid-time-read.ts:322 reason() [C2 c3e0f84a5a -> 1800c4217f] |
| 96 | src/core/ops/admin.ts:361 | LEAK-OPEN | NOT-READ-VISIBILITY | G | admin.ts:368-371 writers: --as shows less than the member (preview gap). |
| 97 | src/core/ops/admin.ts:379, 382 | LEAK-OPEN | CLOSED | E | admin.ts:386-389 get_versions --as reads the member projection [A2 aa2bd04e52 -> c2aacfcf1c] |
| 100 | src/core/think/hidden-citations.ts:31, 37 | LEAK-OPEN | CLOSED | B | think/hidden-citations.ts:31/37 via the callers [T1 8c0bd4f2bb -> c66148ddd6] |
| 103 | src/core/ops/facts.ts:877, 894, 914 | LEAK-OPEN | NOT-READ-VISIBILITY | C | facts.ts:875/892/912 render untrusted: quoting of a title the member can already read; cards are built under the --as policy. |
| 123 | src/core/context/turn-context.ts:296, 300, 453, 660, 707, 738, 741, 758, 768, 889 | PARTIAL | CLOSED | n/a | No open site (turn-context.ts CLOSED-N1; others NOT-READ-VISIBILITY or ALREADY-COVERED). |
| 124 | src/core/facts/meta-hook.ts (4 gates) | PARTIAL | NOT-READ-VISIBILITY | G | meta-hook.ts:591 untrusted: quoting only; hideHiddenCitations on the next line already uses appliesHiddenCitationPolicy. |

## (c) Sites found this round that were not inventory rows

| site | evidence |
|---|---|
| src/core/ops/pages.ts:232 (file: source_uri redaction in projectGetPage) | C1 05fb81534f, e2949b470f -> ee01147861 |
| src/core/ops/context.ts:808 linkReadScopeOpts and src/core/ops/links.ts:394 hintScopedLinkMiss | D-links 6d29e611cb -> 20257c0ad7 |
| src/core/ops/search.ts:~1220 query CRAG think escalation ran think as the operator under --as | T2 5c94c55faa -> 1037de1622 |
| src/core/verbs/entity-card.ts:723 open-loop threads; src/core/context/pack-brief.ts open loops | S2 c247b26157 -> 0cad8c01e5; S3 eb0d31b8d6 -> 38087f135f |
| src/core/ops/qm-memory.ts:156 memory_recall ranked private facts and skipped the secret redactor; src/core/ops/facts.ts:943 and :1271 context_pack/delta returned unredacted fact text | G1 b0e675657d -> 3e55c0949a |
| src/core/search/explain-target-hidden.ts:15 and explain-target.ts hiddenCutTrace (NOTE 6, a returned target kept arm observations) | N6 1fdce4c519 -> 222462591b |
| src/core/ops/get-page-body.ts:455 aroundChunk held rows (already covered by worldOnlyFacts; pinned, test fails when the gate is narrowed to ctx.remote) | pin only |

## (d) Full 203-row table (round-16 table with the round-17 verdict)

| # | Base file:line | Original class | r16 verdict | r17 verdict |
|---|---|---|---|---|
| 1 | src/core/ops/search.ts:203 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 2 | src/core/ops/search.ts:221 | LEAK | CLOSED | CLOSED |
| 3 | src/core/ops/search.ts:429 | LEAK | CLOSED | CLOSED |
| 4 | src/core/ops/search.ts:434 | ALREADY-COVERED | PARTIAL | CLOSED |
| 5 | src/core/ops/search.ts:469 | LEAK | CLOSED | CLOSED |
| 6 | src/core/ops/search.ts:623, 629, 782, 839, 861, 865, 890, 892, 1030, 1094, 1175 | LEAK | CLOSED | CLOSED |
| 7 | src/core/ops/search.ts:1045 | LEAK | CLOSED | CLOSED |
| 8 | src/core/ops/search.ts:1338, 1340 | ALREADY-COVERED | PARTIAL | CLOSED |
| 9 | src/core/ops/facts.ts:148 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 10 | src/core/ops/facts.ts:377 | LEAK | CLOSED | CLOSED |
| 11 | src/core/ops/facts.ts:570 | LEAK | CLOSED | CLOSED |
| 12 | src/core/ops/facts.ts:573 | LEAK | CLOSED | CLOSED |
| 13 | src/core/ops/facts.ts:651 | LEAK | LEAK-OPEN | CLOSED |
| 14 | src/core/ops/facts.ts:698 | LEAK | LEAK-OPEN | CLOSED |
| 15 | src/core/ops/facts.ts:1263 | LEAK | CLOSED | CLOSED |
| 16 | src/core/ops/facts.ts:1486 | LEAK | CLOSED | CLOSED |
| 17 | src/core/ops/get-page-body.ts:366, 373 | LEAK | PARTIAL | CLOSED |
| 18 | src/core/ops/get-page-body.ts:455 | LEAK | CLOSED | CLOSED |
| 19 | src/core/ops/get-page-body.ts:544 | LEAK | CLOSED | CLOSED |
| 20 | src/core/ops/get-page-body.ts:545 | LEAK | CLOSED | CLOSED |
| 21 | src/core/ops/get-page-body.ts:763 | LEAK | CLOSED | CLOSED |
| 22 | src/core/ops/pages.ts:208, 254, 315, 318 | LEAK | PARTIAL | CLOSED |
| 23 | src/core/ops/pages.ts:207-208 | LEAK | LEAK-OPEN | CLOSED |
| 24 | src/core/ops/get-page-projection.ts:44, 60 | LEAK | LEAK-OPEN | CLOSED |
| 25 | src/core/ops/valid-time-read.ts:213-214 | LEAK | CLOSED | CLOSED |
| 26 | src/core/ops/valid-time-read.ts:231 | LEAK | CLOSED | CLOSED |
| 27 | src/core/ops/valid-time-read.ts:315-317 | LEAK | LEAK-OPEN | CLOSED |
| 28 | src/core/ops/valid-time-read.ts:325 | LEAK | LEAK-OPEN | CLOSED |
| 29 | src/core/ops/known-as-of.ts:55 | LEAK | LEAK-OPEN | CLOSED |
| 30 | src/core/ops/known-as-of.ts:102 | LEAK | LEAK-OPEN | CLOSED |
| 31 | src/core/ops/known-as-of.ts:151 | LEAK | LEAK-OPEN | CLOSED |
| 32 | src/core/ops/search-exact.ts:193 | LEAK | CLOSED | CLOSED |
| 33 | src/core/ops/search-exact.ts:206-207 | LEAK | LEAK-OPEN | CLOSED |
| 34 | src/core/ops/chunks.ts:93 | LEAK | LEAK-OPEN | CLOSED |
| 35 | src/core/ops/insights.ts:255-257 | LEAK | CLOSED | CLOSED |
| 36 | src/core/ops/chronicle.ts:34 | LEAK | CLOSED | CLOSED |
| 37 | src/core/ops/chronicle.ts:170 | LEAK | CLOSED | CLOSED |
| 38 | src/core/ops/chronicle.ts:211-212 | LEAK | CLOSED | CLOSED |
| 39 | src/core/ops/chronicle.ts:219 | LEAK | CLOSED | CLOSED |
| 40 | src/core/ops/chronicle.ts:373-374 | LEAK | CLOSED | CLOSED |
| 41 | src/core/ops/chronicle.ts:377 | LEAK | CLOSED | CLOSED |
| 42 | src/core/ops/chronicle.ts:412, 415 | LEAK | LEAK-OPEN | ALREADY-COVERED |
| 43 | src/core/ops/verbs.ts:321 | LEAK | LEAK-OPEN | CLOSED |
| 44 | src/core/ops/verbs.ts:407 | LEAK | LEAK-OPEN | CLOSED |
| 45 | src/core/verbs/entity-card.ts:527 | LEAK | PARTIAL | CLOSED |
| 46 | src/core/verbs/entity-card.ts:565 | LEAK | LEAK-OPEN | CLOSED |
| 47 | src/core/profile/read.ts:77-78 | LEAK | CLOSED | CLOSED |
| 48 | src/core/profile/read.ts:90, 121-122 | LEAK | CLOSED | CLOSED |
| 49 | src/core/search/facts-arm.ts:208 and 408/432 | ALREADY-COVERED | PARTIAL | CLOSED |
| 50 | src/core/search/saved-facts-match.ts:134, 148, 151, 156 | LEAK | CLOSED | CLOSED |
| 51 | src/core/ops/context.ts:770-775 | LEAK | CLOSED | CLOSED |
| 52 | src/core/ops/context.ts:687-745, 760-762, 812-862 | LEAK | LEAK-OPEN | CLOSED |
| 53 | src/core/ops/claims.ts:45, 63 | ALREADY-COVERED | PARTIAL | CLOSED |
| 54 | src/core/ops/known-names.ts:148, 209, 219, 250, 264 | ALREADY-COVERED | LEAK-OPEN | NOT-READ-VISIBILITY |
| 55 | src/core/ops/links.ts:322, 485, 569, 642, 670 | ALREADY-COVERED | PARTIAL | CLOSED |
| 56 | src/core/ops/backlinks-paged.ts:159 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 57 | src/core/ops/link-paging.ts:98, 133 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 58 | src/core/ops/read-paging.ts:42-107 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 59 | src/core/ops/graph-rank.ts:110, 162, 206 | LEAK | LEAK-OPEN | CLOSED |
| 60 | src/core/ops/whois.ts:156 | LEAK | LEAK-OPEN | CLOSED |
| 61 | src/core/ops/entity-identity.ts:60 | LEAK | LEAK-OPEN | CLOSED |
| 62 | src/core/ops/sources.ts:67, 190-191, 256, 346, 367 | LEAK | LEAK-OPEN | CLOSED |
| 63 | src/core/ops/files.ts:87 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 64 | src/core/ops/orphans.ts:78 | LEAK | LEAK-OPEN | CLOSED |
| 65 | src/core/ops/tags.ts:20, 90 | LEAK | LEAK-OPEN | CLOSED |
| 66 | src/core/ops/takes.ts:42, 68, 78, 179, 363 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 67 | src/core/persistence/memory-mutations.ts:564-565 | LEAK | CLOSED | CLOSED |
| 68 | src/core/search/evidence-delivery.ts:1266, 1296, 1718 | LEAK | PARTIAL | ALREADY-COVERED |
| 69 | src/core/search/explain-target*.ts, explain-target-hidden.ts | LEAK | PARTIAL | CLOSED |
| 70 | src/core/eligibility/fence-overlay.ts:284 | LEAK | CLOSED | CLOSED |
| 71 | src/core/mentions/referrers.ts, src/core/mentions/siblings.ts | LEAK | LEAK-OPEN | ALREADY-COVERED |
| 72 | src/core/learning/read.ts (5), learning/decide.ts (6) | LEAK | PARTIAL | CLOSED |
| 73 | src/core/questions/service.ts (8), questions/pages.ts (1) | LEAK | PARTIAL | CLOSED |
| 74 | src/core/think/index.ts (8), think/gather.ts (3), think/decide.ts (5), think/persist-take.ts (1) | LEAK | PARTIAL | CLOSED |
| 75 | src/core/think/gather.ts:146, 148, 155, 158 | LEAK | LEAK-OPEN | CLOSED |
| 76 | src/core/think/index.ts:927, 1068 | LEAK | LEAK-OPEN | CLOSED |
| 77 | src/core/context/chronicle-context.ts, src/core/context/proactive-brief.ts, src/core/context/pack-brief.ts, src/core/context/retrieval-reflex.ts | LEAK | PARTIAL | CLOSED |
| 78 | src/core/rust-engine/store-members/facts.ts:1, owner-ipc/whole-op.ts:1, served/remote-fact-readable.ts, served/remote-trust-floor.ts, served/remote-arg-scope.ts (4) | LEAK | PARTIAL | ALREADY-COVERED |
| 79 | src/mcp/dispatch.ts:1478-1479 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 80 | src/mcp/dispatch.ts:747, 796 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 81 | src/mcp/hidden-tool-hint.ts, src/mcp/skill-resources.ts, src/mcp/server.ts, src/mcp/validate-params.ts, src/mcp/engine-access-refusal.ts, src/mcp/recall-inline-budget.ts, src/mcp/saved-facts-notice.ts, src/mcp/surface.ts, src/mcp/http-transport.ts, src/mcp/instructions.ts, src/mcp/context-pack-handler.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 82 | src/core/ops/views.ts:20-46 | ALREADY-COVERED | CLOSED | CLOSED |
| 83 | src/core/ops/recall-collapse.ts:44 | LEAK | CLOSED | CLOSED |
| 84 | src/core/ops/get-page-projection.ts:90 | LEAK | LEAK-OPEN | CLOSED |
| 85 | src/core/ops/known-names.ts:250 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 86 | src/core/ops/known-names.ts:209 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 87 | src/core/ops/known-names.ts:264 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 88 | src/core/questions/service.ts, src/core/questions/pages.ts | LEAK | PARTIAL | CLOSED |
| 89 | src/core/config.ts:1, src/core/types.ts:2, src/core/engine-sql/facts.ts:2 | LEAK | PARTIAL | CLOSED |
| 90 | src/core/search/saved-facts-match.ts:126-156 | LEAK | CLOSED | CLOSED |
| 91 | src/core/search/entity-facts.ts:52-59 | LEAK | CLOSED | CLOSED |
| 92 | src/core/search/entity-facts.ts:52-59 | LEAK | CLOSED | CLOSED |
| 93 | src/core/ops/get-page-body.ts:268 | LEAK | LEAK-OPEN | CLOSED |
| 94 | src/core/ops/valid-time-read.ts:225 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 95 | src/core/ops/valid-time-read.ts:320-321 | LEAK | LEAK-OPEN | CLOSED |
| 96 | src/core/ops/admin.ts:361 | LEAK | LEAK-OPEN | NOT-READ-VISIBILITY |
| 97 | src/core/ops/admin.ts:379, 382 | LEAK | LEAK-OPEN | CLOSED |
| 98 | src/core/ops/chronicle.ts:47 | LEAK | CLOSED | CLOSED |
| 99 | src/core/ops/chronicle.ts:60 | LEAK | CLOSED | CLOSED |
| 100 | src/core/think/hidden-citations.ts:31, 37 | LEAK | LEAK-OPEN | CLOSED |
| 101 | src/core/ops/facts.ts:816 | KNOWN | CLOSED | CLOSED |
| 102 | src/core/ops/facts.ts:822 | KNOWN | CLOSED | CLOSED |
| 103 | src/core/ops/facts.ts:877, 894, 914 | KNOWN | LEAK-OPEN | NOT-READ-VISIBILITY |
| 104 | src/core/ops/facts.ts:1133 | KNOWN | CLOSED | CLOSED |
| 105 | src/core/ops/get-page-body.ts:556-557 | KNOWN | CLOSED | CLOSED |
| 106 | src/core/ops/get-page-body.ts:577 | KNOWN | CLOSED | CLOSED |
| 107 | src/core/ops/get-page-body.ts:768-769 | KNOWN | CLOSED | CLOSED |
| 108 | src/core/ops/known-as-of.ts:135-136 | KNOWN | CLOSED | CLOSED |
| 109 | src/core/ops/known-as-of.ts:200-203 | KNOWN | CLOSED | CLOSED |
| 110 | src/core/ops/search-exact.ts:39 | KNOWN | CLOSED | CLOSED |
| 111 | src/core/ops/search-exact.ts:182-184 | KNOWN | CLOSED | CLOSED |
| 112 | src/core/ops/chunks.ts:80 | KNOWN | CLOSED | CLOSED |
| 113 | src/core/ops/chunks.ts:87 | KNOWN | CLOSED | CLOSED |
| 114 | src/core/ops/insights.ts:205 | KNOWN | CLOSED | CLOSED |
| 115 | src/core/ops/insights.ts:364-365 | KNOWN | CLOSED | CLOSED |
| 116 | src/core/ops/admin.ts:322 | KNOWN | CLOSED | CLOSED |
| 117 | src/core/ops/timeline-quote.ts:14, 28 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 118 | src/core/ops/verbs.ts:300, 320 | KNOWN | CLOSED | CLOSED |
| 119 | src/core/verbs/entity-card.ts:523 | KNOWN | CLOSED | CLOSED |
| 120 | src/core/verbs/entity-card.ts:604 | KNOWN | CLOSED | CLOSED |
| 121 | src/core/verbs/entity-card.ts:682, 685 | KNOWN | CLOSED | CLOSED |
| 122 | src/core/verbs/entity-card.ts:692 | KNOWN | CLOSED | CLOSED |
| 123 | src/core/context/turn-context.ts:296, 300, 453, 660, 707, 738, 741, 758, 768, 889 | KNOWN | PARTIAL | CLOSED |
| 124 | src/core/facts/meta-hook.ts (4 gates) | KNOWN | PARTIAL | NOT-READ-VISIBILITY |
| 125 | src/core/facts/write-single.ts, src/core/facts/meta-hook.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 126 | src/core/ops/facts.ts:235 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 127 | src/core/ops/facts.ts:943 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 128 | src/core/ops/facts.ts:1271 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 129 | src/core/ops/pages.ts:180 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 130 | src/core/ops/admin.ts:50 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 131 | src/core/ops/admin.ts:74-75 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 132 | src/core/search/hidden-citation-chunks.ts:87 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 133 | src/core/search/hidden-citation-chunks.ts:108 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 134 | src/core/search/private-visibility.ts:1488 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 135 | src/core/ops/find-pages.ts:79 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 136 | src/core/persistence/page-visibility.ts:311-324 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 137 | src/mcp/dispatch.ts:1039 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 138 | src/mcp/dispatch.ts:1028-1029, 1045 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 139 | src/core/persistence/page-visibility.ts:311-324 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 140 | src/core/ops/known-as-of.ts:41 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 141 | src/core/ops/admin.ts:284 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 142 | src/core/ops/chronicle.ts:310, 330 | ALREADY-COVERED | ALREADY-COVERED | ALREADY-COVERED |
| 143 | src/core/ops/search.ts:498 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 144 | src/core/ops/search.ts:848 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 145 | src/core/ops/search.ts:1057 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 146 | src/core/ops/search.ts:1220 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 147 | src/core/ops/search.ts:1274 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 148 | src/core/ops/search.ts:1419 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 149 | src/core/ops/facts.ts:789, 796, 1057 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 150 | src/core/ops/facts.ts:977 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 151 | src/core/ops/get-page-body.ts:339 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 152 | src/core/ops/get-page-body.ts:402 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 153 | src/core/ops/get-page-body.ts:884 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 154 | src/core/ops/pages.ts:250 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 155 | src/core/ops/pages.ts:287-290 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 156 | src/core/ops/valid-time-read.ts:173, 178 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 157 | src/core/ops/admin.ts:219-220 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 158 | src/core/ops/admin.ts:302, 306 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 159 | src/core/ops/chronicle.ts:253 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 160 | src/core/ops/chronicle.ts:265 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 161 | src/core/ops/chronicle.ts:291 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 162 | src/core/ops/timeline.ts:71 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 163 | src/core/ops/verbs.ts:138, 220 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 164 | src/core/ops/verbs.ts:253 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 165 | src/core/ops/context.ts:1054 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 166 | src/core/ops/context.ts:1221, 1287, 1325 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 167 | src/core/ops/jobs.ts:24, 31, 101, 192, 221, 234, 239, 263, 285, 415, 924, 953 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 168 | src/core/ops/salience.ts:54, 97 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 169 | src/core/ops/loops.ts, src/core/ops/qm-memory.ts, src/core/ops/memory-settings.ts, src/core/ops/policy.ts, src/core/ops/contract.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 170 | src/core/ops/image.ts, src/core/ops/code-intel.ts, src/core/ops/request-tools.ts, src/core/ops/household.ts, src/core/ops/takes.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 171 | src/core/ops/extraction.ts, src/core/ops/attribution.ts, src/core/ops/onboarding.ts, src/core/ops/notices.ts, src/core/ops/wakeshift.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 172 | src/core/ops/persistence.ts, src/core/persistence/*.ts (page-mutations, memory-mutations, page-append, page-upload, page-batch, page-input, page-visibility, page-advisories, authority, write-secrets, takes-prepare, purge-params, reconcile-prepare, drift-conflicts, forget-prepare, effect-facts, facts-maintenance, unsourced-put-fork, database-write, fast-import-head, service) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 173 | src/core/persistence/memory-mutations.ts:425-467 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 174 | src/core/persistence/memory-mutations.ts:103, 139, 147, 221, 237, 255-314 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 175 | src/core/persistence/held-reads.ts:215, 240 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 176 | src/core/persistence/page-advisories.ts (6 gates) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 177 | src/core/persistence/authority.ts (7 gates) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 178 | src/core/persistence/page-mutations.ts (29 gates) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 179 | src/core/persistence/loop-fact-retirement.ts, src/core/persistence/effect-facts.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 180 | src/core/access/owner.ts:1 (and access/members.ts, lineage.ts, labelled-only.ts, implicit-placement.ts, policy-notice.ts, attest-sources.ts) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 181 | src/core/search/decide-stage.ts (7), decide-retrieval.ts (4) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 182 | src/core/search/remote-page-cap.ts, lean-rows.ts, output-redaction.ts, keyword-paging.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 183 | src/core/facts/purge.ts (4 gates) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 184 | src/core/ledger/store.ts, src/core/belief/ledger.ts, src/core/belief/append.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 185 | src/core/cycle/phases/consolidate.ts (2), cycle/synthesize-postprocess.ts (1), cycle/calibration-profile.ts (2) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 186 | src/core/search/modes-report.ts (redactReadinessForRemote) | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 187 | src/mcp/dispatch.ts:1388, 1418 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 188 | src/mcp/dispatch.ts:1487 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 189 | src/mcp/dispatch.ts:1349 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 190 | src/mcp/dispatch.ts:140-150 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 191 | src/mcp/dispatch.ts:662, 699 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 192 | src/mcp/dispatch.ts:1268, 1298, 1304 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 193 | src/core/ops/policy.ts, src/core/policy/check.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 194 | src/core/ops/ingest-log.ts, src/core/ops/secrets.ts, src/core/ops/storage-manifest.ts, src/core/ops/schema-packs.ts, src/core/ops/skills-catalog.ts, src/core/ops/skillopt.ts, src/core/ops/learned.ts, src/core/ops/op-fix.ts, src/core/ops/where-param.ts, src/core/ops/tags.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 195 | src/core/ops/raw-data.ts:34 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 196 | src/core/ops/known-names.ts:148 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 197 | src/core/ops/search-source-scope.ts:1 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 198 | src/core/ops/timeline.ts:71 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 199 | src/core/ops/get-page-slice.ts:152 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 200 | src/core/ops/op-fix.ts, src/core/ops/wakeshift.ts, src/core/ops/notices.ts | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 201 | src/core/owner-holder.ts:1 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 202 | src/core/ops/valid-time-read.ts:173, 178 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
| 203 | src/core/persistence/memory-mutations.ts:534 | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY | NOT-READ-VISIBILITY |
