# Remote read sweep: classes for the 43 unguarded members

Source: the 43 members that `bun scripts/remote-read-guard-sweep.ts` listed on the g4 branch (head 8d12c3c905, before review round 2 changed the sweep; the fixed sweep lists the same 43). The original inventory put each member in `test/fixtures/served-member-lists/a1-arg-guards.tsv` as an open hazard. Slice g5 closes eight rows with server guards and per-member tests; 35 remain open. A row leaves that file only with a server guard and its test.

Evidence keys: `routes.ts` = src/core/rust-engine/owner-ipc/routes.ts (allowlist line). `pglite-engine.ts` and `postgres-engine.ts` = the store method line. `remote-arg-scope.ts` = src/core/rust-engine/served/remote-arg-scope.ts (ARG_SCOPES starts at line 719; remoteArgScope lookup at line 1095). Other paths are repo-relative under src/core.

| member | class | evidence (file:line) | one-line reason |
|---|---|---|---|
| countLivePagesInSource | OPEN | routes.ts:129; pglite-engine.ts:2942 | Client picks sourceId; returns a live-page count for any source (count only, low severity). |
| countReferrerRows | OPEN | routes.ts:129; pglite-engine.ts:3879 | Client picks target sources and referrerSources; the referrers() wrapper (remote-arg-scope.ts:370) is keyed on other names, so this one is unguarded. |
| filterPageIdsByFrontmatter | OPEN | routes.ts:113; pglite-engine.ts:1788; remote-arg-scope.ts:173 (server-internal use only) | Client picks ids and a frontmatter filter; a per-id yes/no oracle over pages of any source. |
| findExactSlug | OPEN | routes.ts:113; pglite-engine.ts:2989 | Client picks sourceId and slugs; unscoped executor; reveals which slugs (private page names included) exist in any source. |
| listContestedProposalPairs | OPEN | routes.ts:114; facts-trust.ts:722, 744 | ids and ContestedReadPolicy (remote, excludePrivate) both come from the client, so the client can send remote:false; returns proposal pairs of facts in any source. |
| listFactProvenance | OPEN | routes.ts:127; postgres-engine.ts:1745; facts-trust.ts:750 | Client picks sourceId and fact ids; returns each fact's stored provenance from any source. |
| listFactRowsByIds | OPEN | routes.ts:114; postgres-engine.ts:2167; remote-fact-readable.ts:49 | The server calls it with the grant (remote-fact-readable.ts:49), but the member is callable directly with any sourceIds; SELECT * returns full fact rows of any source. |
| listFactsFromQuotedPages | OPEN | routes.ts:114; pglite-engine.ts:2334; facts-trust.ts:475 | Client picks ids and pageTypes; returns which given fact ids are quoted from pages of those types, with no source or privacy check (oracle). |
| listFenceHoldRows | OPEN | routes.ts:115; pglite-engine.ts:2471 | Client picks sourceIds, kinds and ownerKey; returns hold rows of fence pages in other sources. |
| listFenceRowTrust | OPEN | routes.ts:115; postgres-engine.ts:1496; cli-reads-ops.ts:201 | Client picks (source, slug, row) keys; returns trust tier, flagged and contested state of any source's fence row. |
| listHeldFenceCells | OPEN | routes.ts:115; pglite-engine.ts:1753; cli-reads-ops.ts:143 | Client picks keys in any source; returns which cells are held (oracle that echoes the client's claim text). |
| listOwnerTierFacts | OPEN | routes.ts:115; postgres-engine.ts:2077; facts-trust.ts:500 | Client picks ids and floor; returns which fact ids of any source have a stored tier at or above the floor (oracle). |
| listPageQuoteTiers | OPEN | routes.ts:104; engine-sql/trust-tier-reads.ts:312 | Spec by id, or by (slug, sourceIds), both client-chosen; returns type and trust tier of any page; no grant check. |
| listPageRefsByIds | OPEN | routes.ts:115; remote-arg-scope.ts:331, 888, 899 (grant filter applied only in those server callers) | Client picks page ids; returns source_id and slug of any page, private pages of other sources included; ids are sequential, so they are enumerable. |
| listPageStatusByRef | OPEN | routes.ts:116; pglite-engine.ts:3872 | Client picks refs and scope (excludePrivate, includeQuarantined); status of pages in any source. |
| listPagesTitledIn | GUARDED (g5) | routes.ts:116; postgres-engine.ts:3759; types.ts:415-418 | queryLower and PageReadScope are both client-chosen and sourceIds is not forced to the grant; returns titles of matching pages in any source, including private page titles. |
| listPendingCoreEditNotices | GUARDED (g5) | routes.ts:216; engine-sql/trust-tier-reads.ts:89-93 | A null sourceIds means every source; returns up to 50 pending notices (slug, actor, revision) across all sources. |
| listVisibleBeliefLifetimes | OPEN | routes.ts:196; engine-sql/trust-tier-reads.ts:253-260 | Client picks lifetime uuids; filtered only by the remote read floor, not the grant; a liveness check on uuids the client already knows (low severity). |
| listVisibleNameVariantCandidates | OPEN | routes.ts:134; pglite-engine.ts:3003; remote-arg-scope.ts:1065-1066 | The grant-scoped twin is listNameVariantCandidates (remote-arg-scope.ts:1065), which calls this member on the server. The raw member is still allowlisted and callable with any sourceId and excludePrivate:false, returning name variants and titles of any source. |
| listWriteRequestRows | GUARDED (g5) | routes.ts:106; pglite-engine.ts:2569; engine-sql/persistence-journal.ts:248 | Client picks principal and sourceId; no principal check on the arguments (remote-claim.ts checks only the claim); returns write receipts of any principal. S5 whole-op work does not cover it (remote-whole-ops.ts has no reference). |
| pageAwaitsRederive | OPEN | routes.ts:117; remote-arg-scope.ts:898 (server use after grant filter only) | Client picks an integer page id; a yes/no per page id for any page (low severity, enumerable). |
| readAdmittedPageRefs | OPEN | routes.ts:117; pglite-engine.ts:5342; types.ts:428 | Client picks refs and PageReadPolicy; no grant; returns which refs of any source the client's policy admits. |
| readEntityAliasRows | OPEN | routes.ts:134; pglite-engine.ts:3948 | Client picks sourceId and slugs; returns aliases of pages in any source. |
| readEntityCardRows | GUARDED (g5) | routes.ts:133; pglite-engine.ts:3000; engine-sql/entity-reads.ts:312 | Client picks sourceId, match and excludePrivate; returns title, type, frontmatter and body prefix of pages in any source, private ones too when the client sends excludePrivate:false. High severity. |
| readFenceOverlayRows | OPEN | routes.ts:118; pglite-engine.ts:1754; cli-reads-ops.ts:166 | Client picks the page and incoming rows; returns row visibility and trust for any page in any source. |
| readHeldPageRows | OPEN | routes.ts:118; postgres-engine.ts:2210; engine-sql/persistence-journal.ts:160 | Client picks pageIds; returns held-write records and revision for any page, no grant. |
| readIdentitySiblingCandidates | OPEN | routes.ts:118; pglite-engine.ts:2987; remote-arg-scope.ts:44 (comment) | Client picks sourceId and query; no served code applies a grant under this name. The slice g2 comment at remote-arg-scope.ts:44 says identity candidates are read in granted sources, so either the comment is stale or the scope is missing. |
| readLinkContextMatches | OPEN | routes.ts:119; pglite-engine.ts:3859; engine-sql/link-reads.ts:313 | Client picks asks with fromSourceId and toSourceId; returns link rows and origin page ids for links in any source. |
| readLinkContextOriginPages | GUARDED (g5) | routes.ts:119; pglite-engine.ts:3860; engine-sql/link-reads.ts:327-328 | Client picks page ids; returns compiled_truth and timeline (full text) of any non-segmented page by id, with no source or privacy check. High severity. |
| readMemoryProposal | GUARDED (g5) | routes.ts:106; pglite-engine.ts:3419; engine-sql/write-misc.ts:361 | Client picks principal and request uuid; returns a memory proposal row of any principal. S5 whole-op work does not cover it. |
| readMentionIndexStatus | OPEN | routes.ts:129; pglite-engine.ts:2941 | Client picks sourceIds; returns mention-index status for any source (aggregate, low severity). |
| readPageTrustRows | OPEN | routes.ts:120; pglite-engine.ts:3218; engine-sql/cli-reads-import.ts:187 | Client picks ids or keys; returns source_id, slug, trust tier and write_origin of any page, deleted ones included. |
| readRankCoverage | OPEN | routes.ts:134; pglite-engine.ts:1750 | Client picks sourceId and excludePrivate; returns coverage aggregates for any source (low severity). |
| readReferrerPageDetails | OPEN | routes.ts:130; pglite-engine.ts:3875 | Client picks page ids; returns slug and title details of referring pages in any source. |
| readReferrerRows | OPEN | routes.ts:130; pglite-engine.ts:3880; remote-arg-scope.ts:370-376 | Client picks target sources, slugs and referrerSources; returns referring rows of any source. The referrers() wrapper covers readReferrerGroupRows, readReferrerRecordCandidates and readReferrerTypes, not this name. |
| readReferrerTargetCounts | OPEN | routes.ts:134; pglite-engine.ts:3877 | Same shape as readReferrerRows; returns referrer counts per target index of any source. |
| readRetirementHop | OPEN | routes.ts:134; pglite-engine.ts:2999; engine-sql/entity-reads.ts:287 | Client picks sourceId, slug and privacy (the client can choose 'none'); returns the successor slug of a retired page in any source. |
| readRowTrustRows | OPEN | routes.ts:120; pglite-engine.ts:3219; engine-sql/cli-reads-import.ts:158 | Client picks table (facts, takes or timeline) and ids; returns trust tier, write_origin and contested ref of rows in any source. |
| readSourceRow | GUARDED (g5) | routes.ts:120; pglite-engine.ts:2807; engine-sql/sources.ts:108 | Client picks sourceId; returns local_path and the full config of any source. The owner-only and membership guards (remote-arg-scope.ts:44 comment) do not cover this name. High severity. |
| readStoredSlugSpellings | OPEN | routes.ts:121; pglite-engine.ts:3029 | Client picks scope and the after cursor; pages through stored slugs of any source (enumeration). |
| readVisibleVariantPages | OPEN | routes.ts:133; pglite-engine.ts:3004; engine-sql/entity-reads.ts:457 | Client picks sourceId, slugs and excludePrivate; returns title, type and frontmatter of named pages in any source. |
| readWriteRequest | GUARDED (g5) | routes.ts:106; pglite-engine.ts:2564; engine-sql/persistence-journal.ts:206 | Client picks principal and request uuid; returns the full write request row of any principal. S5 whole-op work does not cover it. |
| rankEntities | OPEN | routes.ts:133; postgres-engine.ts:1490; engine-sql/graph-rank.ts:55-60 | Client picks opts including sourceIds; omitting sourceIds is brain-wide (per the type comment); returns ranked entity rows across sources. |

## Counts

- GUARDED-UNNAMED: 0
- OPEN: 35
- GUARDED (g5): 8
- HARMLESS: 0
- UNSURE: 0

## Notes

- None of the 43 had a row in test/fixtures/served-member-lists/a1-arg-guards.tsv or a1-hand-reads.tsv when the classes were written (grep, both files); the inventory commit that follows adds all 43 to the first.
- The served guard tables cover 13 of the 43 only under other names or only for internal server callers (for example listVisibleNameVariantCandidates, listPageRefsByIds, listFactRowsByIds). The raw allowlisted member is still callable, so these are OPEN, not GUARDED-UNNAMED.
- Some store files also read the ambient remote mark (for example engine-sql/link-temporal.ts:338 and page-visibility.ts). That can hide private pages from a remote caller, but it does not limit the source. The OPEN reasons above rest on the missing source grant, not on privacy alone. I did not check each member's privacy behaviour one by one.
- Severity order, highest first: readLinkContextOriginPages (full page text by id), readEntityCardRows (titles and bodies, with excludePrivate client-set), readSourceRow (local_path and config), listPagesTitledIn (private titles), listPendingCoreEditNotices (null means all sources), readReferrerRows, readVisibleVariantPages, listVisibleNameVariantCandidates. The rest return ids, booleans, counts or aggregates.
- S5 whole-op work (remote-whole-ops.ts) covers writes and run_doctor only. It has no reference to readWriteRequest, listWriteRequestRows or readMemoryProposal. The attribution guard in remote-identity-scope.ts (readWriteAttributionNames) covers only the attribution form of those principals.
- Stale or missing scope: the slice g2 comment at remote-arg-scope.ts:44 says identity candidates are read in granted sources, but no served code applies that under readIdentitySiblingCandidates.

## Severity used in the pin rows

- high: readLinkContextOriginPages, readEntityCardRows, readSourceRow, listPagesTitledIn, listPendingCoreEditNotices, readWriteRequest, listWriteRequestRows, readMemoryProposal.
- medium: readReferrerRows, readVisibleVariantPages, listVisibleNameVariantCandidates.
- low: the other 32 (ids, booleans, counts or aggregates).
- The coordinator ruling (EMBER-L3-g4sweep-A) set the high rows: it raised listPagesTitledIn and listPendingCoreEditNotices from medium, and the three receipt readers (readWriteRequest, listWriteRequestRows, readMemoryProposal) from low. The severity order paragraph under Notes is the earlier static reading; this list is the ruled one.

## Caveats

- Static reading only. No test or request was run against the server, so the OPEN calls are from code and not from a live probe.
- The sweep checks names only. The classes above check each member's code path as well.

## g5 closure evidence (2026-12-07)

`test/rust-served-a1-g4-rules.serial.test.ts` has one `g5` privacy proof per closed row, on the environment and config routes and on ordinary and held-transaction frames. The tests fail on the accepted M11 source at `4c9ed9701b6acc56f580c200d9c141cea0145fe8`.

- `readLinkContextOriginPages` keeps only readable page ids of granted sources.
- `readEntityCardRows` narrows the source and forces the caller's private-page policy.
- `readSourceRow` returns only a granted source's id, archive mark, null host path and owner-only config mark. Local reads keep the full row.
- `listPagesTitledIn` applies the caller's page policy and source grant before the fifty-row limit.
- `listPendingCoreEditNotices` narrows sources and removes notices of unreadable pages in the admission snapshot. Its fixed fifty-row limit precedes page filtering: hidden notices can displace readable notices. The native store has no notice writer; the Rust proof injects candidate rows, not policy results.
- `readWriteRequest` binds the principal to the caller credential and removes receipts outside the source grant.
- `listWriteRequestRows` binds the principal and source, preserving the caller's narrower list filters.
- `readMemoryProposal` binds the principal to the caller credential. The native store has no proposal writer; the Rust proof injects a stored proposal row while real admission remains active.

The 80 unplaced hand-read placements remain unplaced. The hand-read class file and the structural admit-path test do not prove those placements safe.
