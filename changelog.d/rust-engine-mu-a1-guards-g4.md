**A remote caller on a served Rust brain can no longer read other members' folder rules, member rows or write attribution names, or the hits and facts of pages and facts it may not read, through the reads it names by id.**

### Fixed
- A remote folder access read now takes its readers from the member the caller's credential is bound to, not from the list the client sent, so a client can no longer ask for the rules of another member or group. Only the rules and coverage of sources the caller is granted are sent, and each rule shows only the readers the caller holds. A call with no member claim reads as nobody, with every folder covered.
- A remote member directory read answers one member by id and still refuses the list and email forms. It now sends a member's row only for the caller itself, or for a member that a page the caller may read names as a reader, and without that member's email. Every other id answers no row.
- A remote write attribution read now refuses, with `read_out_of_scope`, any request id that is not a request of a page the caller may read, and any client, token or writer id that is neither the caller's own credential nor the principal of such a request. Before, any id returned its operation, client name, token name or writer lane. Each list takes at most 1024 strings (`invalid_argument`, `too_many_ids`), and a call with no member claim and any id is refused.
- The brain owner's credential with a source grant is not cut by these three guards: it reads any readers' folder rules whole, any member by id with the email, and the names behind any request or principal id, as in process. A non-UUID request id and a call with no grant are still refused.
- A remote page title, referrer record, revision attribution, held-hit and segment region read now answers only pages the caller may read. A page id the caller may not read refuses the whole call with `read_out_of_scope` (held-hit and segment reads leave the page out instead), and the held-hit count no longer reflects the type or title of a page the caller cannot read.
- A remote fact pool read (uncomparable and nearest facts, call-off cues, entity pairs, unbacked keys) now reads the pool of the caller's own source grant and visibility, whatever scope the client sent. The typed claim read drops claims on pages or facts the caller may not read, and the holding-ref and source-page reads refuse a fact id the caller may not read. The brain owner's credential with a grant still reads its private facts.
- A remote fact read now reads only the caller's granted sources and visible facts in four more places: the pool's ranked-id read, the slot history read, the relevance arms and the saved fact match. The page titles, referrer records and revision attribution reads admit a page of a granted source only, and a typed claim read is no longer refused for claims on pages the caller may not read (it counts only the claims it may read, and refuses a scan of more than 16384 claims of the granted sources).
- A remote fact read is refused (`trust_policy_unreadable`) when the server cannot read its trust policy, where it used to read in label mode. A page-id guarded read of more than 16384 ids is refused before it looks anything up, and a cancelled call stops between batches.
- A guarded remote read on a multi-user Rust brain now takes its access check and its answer from the same snapshot, so a page hidden from the caller after the check is no longer read on that check. A read already in flight can still return the version its snapshot holds. The read runs in a read-only transaction that always rolls back: it commits nothing, moves no commit position, is never run again, holds no writer, and checks cancellation after the callback resolves, before rollback. A pending callback can hold its permit until it settles or reaches its deadline.

### Known losses (they fail closed)
- The usage stamp and the retrieval event a remote caller sends check access and then write in a newer snapshot, so a page hidden in between can still be stamped or recorded once.
- A guarded remote read now opens and rolls back one read-only transaction per call, which costs time on every such read. One loopback machine measured three alternating runs of 2000 calls: one id p50 0.352-0.358 to 0.721-0.743 ms and p99 0.607-0.673 to 1.119-1.140 ms; twenty ids p50 0.801-0.805 to 1.338-1.362 ms and p99 2.039-2.292 to 3.155-3.406 ms (a GUESS for other machines). When no local transaction deadline exists, `GBRAIN_RUST_TXN_DEADLINE_MS` (if set) supplies a time budget. This budget can shorten the wire deadline. A pending read ends `timeout` when this budget runs out.
- A guarded remote read now fails `write_conflict` (retry it) when it reads a page key that another transaction holds while it runs again after a lost commit. Before, such a read did not look at held keys.
- A page the caller may not read can keep a key out of the unbacked key list of the fact pool.
- The native typed-claim scan has no bound of its own; the new bound caps only the checks the server makes after it.
- 35 of the original 43 remote reads still have no server guard after g5 closes eight High readers. Each remaining read has an open hazard row. The 80 hand-read placements remain unplaced.
- A caller that reads on behalf of someone else, or as an attested actor, gets fewer folder rules through a served client, since the server cannot know the audience. A stdio process on the owner socket reads as bound to nobody, because its `--stdio-member` is not known to the server.
- A member named as a reader by more than 201 pages, most of them hidden or outside the caller's sources, may be answered with no row even when one readable page names it. A reader that is a group alone is not answered. The rows still carry that member's groups, kind and disabled mark.
- A write receipt with no request on record (a maintenance write, or a request compacted away) makes the whole remote write attribution read refuse. So does a request of a page the caller may not read or has deleted. An attribution is proved through requests only, since no read maps a principal to its page versions.
- A page id or fact id the caller may not read refuses the whole call. A soft-deleted page is refused by the page title, referrer record and revision attribution reads.
- The held-hit count of a remote caller covers only the holds of the readable pages the query names, so it understates how many held files could affect the read.
- A typed claim read of more than 1024 slugs in a list, or more than 4096 claims the caller may read, is refused. A pool scope that names no source the caller holds reads nothing.
- The server cannot know a connection's own trust floor or the proactive suppress-flagged flag: it applies the brain's floor and a stricter client floor.

### Schedule
- M11 slipped from 6 PM PST Sun Dec 6 to 6 PM PST Tue Dec 8 and was not reported on time.

### g5
- Member keys no longer receive commit positions or send read-position fences. Owner connections keep negotiated positions.
- Link origins, entity cards and title anchors now use the caller's page policy and source grant. Remote source checks send no host path or raw config.
- Core notices now exclude unreadable pages. The existing fifty-row candidate limit can still hide readable notices behind hidden candidates.
- Individual write receipts, receipt lists and memory proposals now require the caller's own credential. Receipt reads also enforce the source grant.
- Remaining losses dated 2026-12-07: hidden backing pages can exclude fact-pool keys; native typed-claim work remains unbounded; hidden claims still consume the 16384 scan budget.

### g6
- A member-only read retry no longer reuses a cached or attached RequestTable outcome: it reauthenticates and reapplies current page visibility and credential state. This leaves write idempotency unchanged.
- Member replication-timeout diagnostics no longer disclose commit positions; owner diagnostics retain their negotiated replication metadata.
- Served link-context and entity-card responses now project fence text before serialization, filtering fence-marked forgotten/private text and held rows. These responses also apply the canonical withdrawal/purge overlay. Canonical managed-body privacy remains an open pre-merge requirement. Entity-card timeline source filtering now has three-engine regression coverage.
- Receipt access now checks the current matching write grant and live member binding. This preserves existing caller-ownership and source-grant rules; it does not promise blanket receipt availability.
- Remote callers cannot take locking forms of source-membership, token write-grant or OAuth client write-grant reads. The request-index state read is now owner-only maintenance metadata.

### Follow-up fixes
- Private extraction sources no longer disclose their slug, title or copied context through a member's timeline read. Extraction by a member who cannot read the source stores plain attribution instead of a link to the hidden page. Canonical managed-body privacy remains an open pre-merge requirement. Entity-card timeline source filtering now has three-engine regression coverage.
- The owner's key works on both served-client HTTP surfaces again. Live member checks use the supported exact-id read and preserve preparation deadlines and cancellation.
- Skill catalog cursors bind to the public and observed grant revisions. An equivalent lazy token conversion preserves enumeration; a real grant change requires a full resync.

### Verification limits
- Large-reference documentation coverage is incomplete: the audit read relevant sections, not every line of every large reference.

### Final access-guard corrections
- Read dispatch checks the credential's current member binding. Reader admission checks that binding again before it validates a submitted reader list.
- Entity cards and proactive briefs exclude structured timeline entries from unreadable sources. Timeline source checks resolve historical aliases before access checks.
- Scalar-source retrieval attribution rejects pages and links outside its source. Approved proposal receipts remain discoverable under current receipt permissions, without restoring proposal-write permission.

### Open pre-merge requirements
- Canonical entity bodies can retain private extraction excerpts. The body-level fix needs coordinated projection work; the three-engine failing regression remains deferred for the next integration owner.
- Hidden source entries can consume a timeline limit before readable history. The fix must preserve bounded backend reads; the three-engine failing regression remains deferred for the next integration owner.
- Bounded served previews still load full page snapshots concurrently for withdrawal ledgers. Peak memory remains unmeasured.
- Canonical pregate stopped after an invalid database setup. Separate file-level continuation does not certify a completed canonical run. Full baseline counts are intentionally unavailable; baseline pairing covers changed paths and head failures or skips only.
- Rust does not implement the proposal persistence model used by the approved-proposal receipt regression. PGLite and Postgres cover that regression; Rust coverage remains unavailable.
