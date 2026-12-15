# HANDOFF: EMBER-journal-14, Rust journal write lane 14 (step 9 readiness record and steps 10a to 10g', 10c, 10e, 10h/10i, 10j, 10l; 10k k1-k4, -77 a-c, -78 A and k5 pushed; -80 B check and the -80 E merged-tree run PARTIAL at rotation -81)

-80 / -81 rotation update: k5 ACCEPTED (-80 A) at `eb618840dd` (tree e3d4336dc4), gate gk5, HANDOFF 73ff79e68d.
`vorflux/c1-journal` is unchanged at eb618840dd. The lane rotated at -81 (500M input tokens), during the -80 E1
merged-tree run. No merged tree was pushed and no merged commit is on any remote. The -80 B condition is answered by
static reading only (no C1 case reaches a stop; case 12 is the one "remote" case); the dynamic confirmation on the
merged tree is OPEN. Merged-tree M1 (journal eb618840dd + part 8 3014436d18) was committed locally (a18e3c8125, tree
edfd751556, typecheck rc 0); M2 (+ carry a38fef30b0) was about 90% resolved and NOT committed. The successor redoes the
run from pushed code with the notes in "Step -80" and "Merge rules". Next report: CHECKPOINT after the merged-tree run.

k5 update (rulings -77 d/e, -78 B, -79): `vorflux/c1-journal` is now at `eb618840dd` (tree e3d4336dc4), two FF commits on
2fee37ea18, one push, no force. -78 A ACCEPTED (-79). fb4774098c (k5): a remote forget on Rust now commits for a world
agent_written fact. guardRemoteForget reads `engine.readRemoteForgetTier({ factId, sourceId, remoteFloor:
input.excludePrivate === true })` (supersede-handlers.ts = trunk 31dafce26a blob 01688d63d7), and the new
store-members/remote-floor.ts storeRemoteFloor serves the floor to readRemoteForgetTier, readForgetTarget,
readLinkedFactCopies, hasHiddenFactCopy and readFactWithdrawalClaim. Zero rust/; addon not rebuilt. eb618840dd adds the
new test to test/postgres-unit-arms.txt (gate run 1 was red on that; see "Losses"). Red 39 / 16 (all 16 Rust), green
55 / 0, mutants 17 / 17 KILLED. Gate gk5 on eb618840dd clean (run 1 on fb4774098c red on the Postgres lane list, fixed). See "Step k5".

-78 update (ruling -78 A + addendum): `vorflux/c1-journal` is now at `2fee37ea18` (tree 2caf6f7688), one FF commit on
d8a31de481, no force. -77 a-c ACCEPTED (-78). 2fee37ea18 moves `#[cfg(test)] mod single_snapshot_tests;` from facts.rs:115-116
to the end-of-file test mods (alphabetical, after replacement_target_snapshot_tests, before
withdrawal_reader_locale_tests, above `mod tests {`); rust/ +2 / -2. The new facts.rs blob 1f6240fe31 equals part 8's fix
722d4446f3 and 3014436d18. key_registry red (:200) then green 2 / 0; full store cargo test 3597 / 0. Addon not rebuilt: the
line moves only under #[cfg(test)]. Gate gkr clean. k5 is next (-78 B; -77 d/e unchanged). See "Step -78 A".

-77 update (ruling -77 a, b, c): `vorflux/c1-journal` is now at `d8a31de481` (tree 8d9f70a263), three FF commits on
c3ea888b54, one push, no force. dc8a18d041 (a, Variant A) fixes the store-boundaries JOURNAL FINDING: the NUL check moves
into core (pg_input.rs) and the journal-limits reader moves into pages (page_body.rs); config.rs, links.rs and
write_misc.rs call them there; RUST_STORE_CRATE_BOUNDARIES.md counts regenerated with --edges (8,938 -> 8,941). Red on
c3ea888b54 278 / 3, green 281 / 0, checker "ok: 556 files, 8941 cross-domain imports, all on the allowlist".
3df156da5f (b) is formatting only (`cargo fmt -p gbrain-store`, 3 files). d8a31de481 (c) is test only:
test/persistence-reconcile.test.ts byte-equal to trunk 31dafce26a (cmp), 51 / 0. Addon rebuilt from d8a31de481:
/var/tmp/addons/gbrain_engine.d8a31de4.node. Gate gsb on d8a31de481 is clean (see "Gate"). k5 starts only after the
CHECKPOINT is acknowledged (-77 d). See "Step -77 a-c".

10k CLOSED (ruling -76 a): k1-k4 accepted at `c3ea888b54`. Next, in order: the store-boundaries DECISION, then the k5
DECISION (both sent; no code before the lead rules). Ruling -76 b: the segmented-page stop is Named limit 20.

10k update (k4, ruling -75 b): `vorflux/c1-journal` is now at `c3ea888b54` (tree be8ba2455e), one FF commit on
a0b3f66058, no force. k4 moves the last three statements a local forget sent itself to typed members:
hasLiveFileBackedPage (memory-mutations.ts:546), appendFactForgetReason (forget-prepare.ts:196) and
listSimilarActiveFacts (facts/similar-active.ts, byte-identical to trunk); people/purge.ts skips the label sweep on Rust,
byte-equal to trunk. Gate gk4 on c3ea888b54 is clean. On Rust, CLI forget and a direct withdrawal now commit for
database-only and inline pages; a segmented page stops at page-body/segment-rewrite.ts:174; a remote forget stops at
trust/supersede-handlers.ts:142 (guardRemoteForget tier read), before the remote floor. See "Step 10k (k4)".

10k update (ruling -74 A, k1-k3 + guard fix): `vorflux/c1-journal` is now at `a0b3f66058` (tree bd123d9849), five FF
commits on 4b279d122f, no force. k1 801bdd6f19 moves the fact-withdrawal plan and writer to the typed members (claim
read, covering check, source lock, locked claim read, withdrawal insert, review queue, effects). k2 8de0fda592 moves
withdrawal discovery to readWithdrawalDiscovery (3 new kinds) and a new listWithdrawalChunks member. 45aad7a8ab (test
only) fixes a unit stub that gk1 caught. k3 e623b892d6 moves the page block to listSegmentedPages,
invalidateWithdrawnPages, a new deleteChunksForPages member and readWithdrawalDiscovery target_pages. a0b3f66058 adds the
two new members to the owner-socket guard registries after gk2 failed (see "Losses"). Gate gk3 on a0b3f66058 is clean.
On Rust, CLI forget now gets past the claim read, discovery and the page block, and stops at the file-backed page read
(memory-mutations.ts:546) or the label table probe (people/purge.ts:39); k4 moves those. See "Step 10k (k1-k3)".
Stops (STOPS FIX wording): journal head: CLI remember stops at withdrawal.ts:222 (carry R7), MCP remember at
page-body/projection.ts:235 (carry), MCP search and recall at readPageTrustRows (stamp.ts:47/:81, ops/search.ts:236);
access/members.ts:124 getMember is a NAMED GAP (widened callers are built at engine level through withCallerAccess).
Merged tree (r15, carry b254b26508 + journal eb0547be88): remember, search, recall and get exit 0, V2/V3 silent, the
only refusals left are carry V1a/V1b. The end-to-end proof comes in the merged-tree run after carry lands those reads.

10l update (ruling -74 H): `vorflux/c1-journal` is now at `4b279d122f` (tree d70f1ab9d6), one FF commit on 882832852e,
no force. canonical-projections.ts:791 now calls `tx.writeFenceTakeResolutions`, byte-equal to trunk 31dafce26a:756, so
on Rust a page whose takes fence carries resolution cells stores each row's grade through the typed write. Raw baseline
for that file 8 -> 7. New case in test/engine-parity/c1-timeline-forget-source-reads.test.ts: red 14 pass / 3 fail
(all 3 arms), green 17 / 0; mutants m791a (`Promise.resolve()`) and m791b (`writeFenceTakeResolutions(id, '[]')`) KILLED
on 3 arms (`evidence/s10l/`). Gate in "Gate" (10l). 10k (k1-k4, -74 A) is next; k1 is committed locally, not pushed.
Stops: unchanged.

-74 update (research only, no journal code): -73 ACCEPTED 882832852e. Steps renumbered: 10k = CLI forget (DECISION -74
first), 10l = canonical-projections.ts:794 resolveTakes -> tx.writeFenceTakeResolutions (trunk :756). Today CLI
`gbrain forget` on a fresh Rust brain refuses at facts/withdrawal.ts:78 planFactWithdrawal. A scratch prototype (removed)
shows that the in-ruling swaps alone move the stop to withdrawal-discovery.ts:95, and that CLI forget matches PGLite on
Rust only after 6 more pieces. See "Step 10k research (DECISION -74)". `vorflux/c1-journal` is unchanged at 882832852e.
Stops: unchanged.

-73 update: `vorflux/c1-journal` is now at `882832852e` (tree c6c32fdede), one FF commit on 9fa17d0198. Step 10j swaps
canonical-projections.ts:785 (was :785-788) to trunk 31dafce26a:750 byte for byte, so the grade clear in publication goes
through the typed member clearChangedTakeResolutions. On Rust a page with a takes fence now publishes instead of stopping
there. The claim-edit clear is proven on PGLite and Postgres; on Rust the edit stops earlier, at createVersion preimage
(carry). #11727 (`gbrain tag`) on Rust now stops at write-gate-store.ts:85, which carry c4b823a2d5 serves. See "Step 10j".
Stops: unchanged.

-72 update: `vorflux/c1-journal` is now at `9fa17d0198` (tree 288811fb3b), two FF commits on 98bb1091ce. 7cda7f327f moves
four raw reads behind existing typed engine reads (semantic-pages.ts:84 and memory-mutations.ts:521 to readSourceWriteRow,
canonical-projections.ts:694 to hasFenceAbsentHold, :708 to matchTakeRows), so on Rust a timeline entry and a forget run
as on SQL, and a takes collision refuses with the same take_row_collision as PGLite. 9fa17d0198 (test only) updates a
stale source pin. The Rust takes keep edit still stops, now at createVersion (option preimage), which carry serves. See
"Steps 10h / 10i" below. Stops: unchanged (see the 10b B update); one new observation is recorded there.

-70 update: `vorflux/c1-journal` is now at `98bb1091ce` (tree e911c7dfbf), one FF commit on 0da47c6fd2, test only: the
facts backstop refuses an OAuth client later bound to an empty slug prefix list (-69 condition 1). Step 10e (-70 A) adds
no journal code; it names Rust stop 17, records facts 1-4, one named difference and a strict merged-tree check. See
"Step 10e" below.

Step 10c update: `vorflux/c1-journal` is now at `0da47c6fd2` (tree c2b76f571c), two FF commits on cfb351690d.
f04005574e (test only) makes the links test header name the true reasons for its two Rust pins. 0da47c6fd2 moves the
facts backstop's two extraction reads and its OAuth-client slug fence behind typed engine reads, so a Rust brain
queues the backstop on a metadata-only rewrite as SQL does. See "Step 10c" below.

Step 10g' update: `vorflux/c1-journal` was at `cfb351690d` (tree 44515fe699), two FF commits on b648600762.
50097a0d68 (test only) pins that linked-page boosts give no entry for an input page the caller cannot read (the -66
input-end condition). cfb351690d serves readHeldCoverageRows to remote owner-IPC callers, so search on a Rust owner
client shows held-file coverage as SQL does; the could-affect held-file count stays unknown. See "Step 10f input-end
case" and "Step 10g'" below.

Step 10f update: `vorflux/c1-journal` was at `b648600762` (tree 6833ada84d). On a Rust brain, search for a remote
caller now keeps the linked-page (adjacency) boost, as PGLite and Postgres do; a lineage reader refuses by name instead
of losing the boost silently. Named limit 14 (b) is FIXED. See "Step 10f" below.

Step 10b B conditions update: `vorflux/c1-journal` was at `543c096846`. It adds the empty-source-list pin to
c1-world-fact-reads (a pin, not a regression) and corrects the test header; see "Step 10b B conditions" below.

Step 10b B update: `vorflux/c1-journal` was at `0b5f8f3dcb` (tree 7b9a758653). Step B lets Rust recall read the
relevance facts, the uncomparable-fact count and an entity's newest facts for a remote caller under the world-only rule,
with the same rows as SQL; a caller widened by a private-facts grant still refuses by name. See "Step 10b B" below.
Stops: journal head: CLI remember stops at withdrawal.ts:222 (carry R7), MCP remember at page-body/projection.ts:235
(carry), MCP search and recall at readPageTrustRows (stamp.ts:47/:81, ops/search.ts:236); merged tree (carry r15, carry
b254b26508 + journal eb0547be88): remember, search, recall and get exit 0 with V2/V3 silent, and the only refusals left
are carry V1a/V1b. access/members.ts:124 getMember is a NAMED GAP (widened callers are built at engine level through
withCallerAccess). The end-to-end proof comes in the merged-tree run after carry lands those reads.

Step 10b A' update: `vorflux/c1-journal` was at `feeeade66c` (tree b84bffcdeb). Step A' makes the two search stamps
(content flag, unverified mark) let a capability refusal through, so on Rust a search for a caller widened by folder
rules or lineage refuses by name instead of dropping the marks; see "Step 10b A'" below. The end-to-end proof comes in
the merged-tree run after carry lands those reads.

Step 10b A update: `vorflux/c1-journal` was at `eb0547be88cdbb1552521da9d66f40b6e3b5a932` (tree 2c0f87f3b6). Step A
lets Rust serve the world-only fact pools (unbacked keys, unslotted transition rows, entity pairs, pooled rows, call-off
cues) to an anonymous remote caller; see "Step 10b A" below. The end-to-end proof comes in the merged-tree run after
carry lands those reads.

Step 10b C update: `vorflux/c1-journal` is now at `594afce6255dfa54479787cd8ac9a54d49c353cb` (tree e4ba3a7772). Step C
lets Rust remote search read the page marks (content flag, status, unverified mark, recency date) under the same caller
policy as SQL; see "Step 10b C" below. The end-to-end proof comes in the merged-tree run after carry lands those reads.

Step 10d update: `vorflux/c1-journal` is now at `b819a1cf5c013c73ebb7ba863e24f23d9c2f7de8` (tree d54f9047fc). Step 10d
adds the held-read pair to rust/README.md "Named limits" (docs only, the branch's one rust/ change) and fixes the gate
runner's exit code; see "Step 10d" below. The step 10b probe record is in "Step 10b probes".

Step 10a' update: `vorflux/c1-journal` is now at `0b5be4633c65aa95f54e53d6b9764d7ca828ef14` (tree beee952525). Step 10a'
pins byte order for two holds on one page on Rust and PGLite, checks the database collation on Postgres, and names the
held-read pair in the swap report; see "Step 10a'" below.

Step 10a update: `vorflux/c1-journal` is now at `2b12ee3fc5acb2758b3aa47275d5ac87ba1d42d0` (tree 89061486d6). Step 10a
built the held-read pair (readHeldPageRows, readHeldHitRows) on all three engines; see "Step 10a" below. The step 9 text
that follows is kept as written at ef8e1f9fa3 unless a line says "10a".

TL;DR (step 9): `vorflux/c1-journal` was at `ef8e1f9fa370ca8a09f35bacb6663ab5b3058768` (tree 1692a41567). The brief's step list is
done (steps 4-8 accepted, -42 to -55). Step 9 changed no source. This file is the merge-readiness record: the part 8 and
carry merge-tree results with a resolution per conflict, the B1 line count, the Rust stops still on the C1 path, and every
named limit, owed item, merge rule and mutant record of the lane.

We learned that journal merges with part 8 (15 conflicts) and carry (21 conflicts) with no semantic clash: every conflict is
a union, a one-side take or a regenerated file, plus 3 hidden auto-merged hunks that must be fixed by hand. We also learned
that one journal-family read pair (readHeldPageRows, readHeldHitRows) is still raw SQL on every line. You should apply the
resolutions below at combine time, and build the held-read pair only if the lead approves the step 9 DECISION.

## Rules (unchanged)

- Lead: parent session `c4b7c015-a748-406a-89a1-292a3dbc69b9`. Report only READY, BLOCKED, DECISION or CHECKPOINT; open
  with a TL;DR and "We learned X. You should do X."; the last line is the branch link.
- Brief: `/code/.uploaded_artifacts/14344.md`. Standing rules: `/memory/knowledge/garry-tan/when-working-for-garry-tan.md`.
- No PR, merge, Slack, force-push, rebase, squash, amend, hook bypass or git stash. Push fast-forward only, after
  `git ls-remote` shows the expected head.
- This clone has no pre-push hook and the repo has no hook setup script. Run by hand before each push and list them:
  typecheck, check:silent-read-catches, check:regen-all, check:engine-raw-sql-ratchet, check:module-size,
  check:function-size, check:engine-sql-ratchet, verify, `bash scripts/check-jsonb-pattern.sh`,
  `node scripts/check-jsonb-params.mjs`, the guards.
- Do not edit test/migrate-embeddings-status-identity.test.ts:62-63, chronicle/ledger.ts:197, or the 3 init-race files
  (init-rust.ts, init-rust-race-child.ts, rust-init-concurrent.test.ts).
- No change under rust/, no SQL text change, no write-map change, no carry-side work. Do not touch PR 11589,
  vorflux/reservation-sweep-order or fix/typed-read-lock-timeout.
- Bun 1.4.4 only. Name every generated file and its generator in each CHECKPOINT.

## Commits in this lane (fast-forward on vorflux/c1-journal, no force)

| Commit | What | Ruling |
|---|---|---|
| e64cdced14 | Page embedding lease (take, renew, release) on Rust | accepted -42 |
| 2215ef5835, c24f5e7967 | Step 4a: backup/coverage page+fact count, session-state reads | accepted -44 |
| 70eaae81bc | Step 4b: session-state writes, ageOut and cap | accepted -45 |
| c39253433c | Step 5: effect path (renewEffectClaim, 6 upkeep exemptions, recordFailure, recordSkippedTarget) | accepted -48 |
| 3ba168943e | Step 6: readOwnerOnlySourcesPresent (trunk body plus fail-closed held clause) | accepted -51 |
| 0aec56e600 | Step 7: ownerActivity call site through the topology store (option A) | accepted -53 |
| ef8e1f9fa3 | Step 8: doctor owner_host_stale trunk shape | accepted -55 |
| 2b12ee3fc5 | Step 10a: held-read pair readHeldPageRows, readHeldHitRows on all three engines | accepted -57 |
| 0b5be4633c | Step 10a': two-hold collation case, swap report line, engine-swap.md bullet | accepted -58 |
| b819a1cf5c | Step 10d: rust/README.md "Named limits" bullet for the held-read pair, OWED text | accepted -60 |
| 594afce625 | Step 10b C: page read scope passes callerReaders, so remote search keeps the page marks on Rust | accepted -61 |
| eb0547be88 | Step 10b A: world-only fact pools served on Rust for a plain-world caller; widened callers refuse by name | accepted -62 |
| feeeade66c | Step 10b A': search stamps let a capability refusal through, so a widened Rust caller's search refuses by name | accepted -63 |
| 0b5f8f3dcb | Step 10b B: Rust recall reads world facts (relevance, uncomparable count, entity newest) for a remote caller; poolArgs moves to fact-pool.ts | accepted -64 (2 conditions) |
| 543c096846 | Step 10b B conditions: empty source list pin (MB6 killed, MB7 named survivor); header names the raw-SQL callers | reported (CHECKPOINT after 10f) |
| b648600762 | Step 10f: getAdjacencyBoosts serves caller records (CALLER_RECORD); graph signals let a capability refusal through | accepted -66 (1 test-only condition) |
| 50097a0d68 | Step 10f condition: input-end case (unreadable input page gets no entry), test only | reported (CHECKPOINT -67) |
| cfb351690d | Step 10g' B: readHeldCoverageRows served to remote owner-IPC callers; readHeldHitRows stays owner-local | reported (CHECKPOINT -67) |
| f04005574e | Step 10c commit 1 (-68 A1+A2 order): links test header names the coalesce fallback and the fetchSourceRow stop, test only | reported (CHECKPOINT -69) |
| 0da47c6fd2 | Step 10c: facts backstop reads hasPendingFactsExtraction / hasCompletedFactsExtraction / readOAuthClientReceiptGrant | accepted -69 (2 conditions) |
| 98bb1091ce | -69 condition 1: a client later bound to an empty prefix list gets permission_denied from authorizeFactsBackstop, test only | accepted -71 |
| 7cda7f327f | -72: A + :694 typed reads (readSourceWriteRow x2, hasFenceAbsentHold, matchTakeRows); Rust keep-edit stop pinned | accepted -72 |
| 9fa17d0198 | -72: take-match pin expects the collision pre-check through matchTakeRows, test only | accepted -72 |
| 882832852e | 10j: canonical-projections.ts:785 grade clear through clearChangedTakeResolutions (trunk :750); graded take claim-edit test | accepted -73 |
| 4b279d122f | 10l: canonical-projections.ts:791 fence grades through tx.writeFenceTakeResolutions (trunk :756); resolved fence create test | accepted -75 |
| 801bdd6f19 | 10k k1: withdrawal plan + writer through readFactWithdrawalClaim, hasCoveringFactWithdrawal, lockSourceRow, insertFactWithdrawal, applyDecideReviewQueue, insertWithdrawalEffects | accepted -75 |
| 8de0fda592 | 10k k2: discovery through readWithdrawalDiscovery (provenance_pages, inline_fence_pages, segment_fence_rows) + new listWithdrawalChunks | accepted -75 |
| 45aad7a8ab | 10k: withdrawal unit stub answers the typed members (gk1 part7-exact21 fix), test only | accepted -75 |
| e623b892d6 | 10k k3: page block through listSegmentedPages, invalidateWithdrawnPages, new deleteChunksForPages, readWithdrawalDiscovery target_pages | accepted -75 |
| a0b3f66058 | 10k k3 guard fix: listWithdrawalChunks local-only read, deleteChunksForPages confirming read, rule409 list | accepted -75 |
| c3ea888b54 | 10k k4: forget through hasLiveFileBackedPage, appendFactForgetReason, listSimilarActiveFacts; purge label skip on Rust | accepted -76 |
| dc8a18d041 | -77 a (Variant A): NUL check into core (pg_input.rs), journal-limits reader into pages (page_body.rs); doc counts regenerated with --edges | accepted -78 |
| 3df156da5f | -77 b: formatting only, `cargo fmt -p gbrain-store` on 3 journal-only files | accepted -78 |
| d8a31de481 | -77 c: persistence-reconcile test pauses readWriteRequest, byte-equal to trunk 31dafce26a, test only | accepted -78 |
| 2fee37ea18 | -78 A: facts.rs single_snapshot_tests declared with the end-of-file test mods (blob equal to part 8 722d4446f3), key_registry passes | accepted -79 |
| fb4774098c | k5: remote forget reads under the remote provenance floor through typed members (remote-floor.ts, 5 members, the :142 swap); ratchet row 11 -> 10; adapter digests | reported (CHECKPOINT k5) |
| eb618840dd | k5: c1-forget-k5 added to the Postgres lane list (test list only) | reported (CHECKPOINT k5) |

## Gate

206 files at ef8e1f9fa3 (gate.sh 14 inline + gate-files.json 150 + guard extras + extras.txt 37 lines). Both
part5-rule409 tests are in the extras. Step 8 receipt: 3048 pass / 0 fail / 10 skip / 1 todo, every file rc 0, tree
start = end 1692a41567. List: `evidence/gate-files-206.txt`. 10a: 207 files (extras.txt 38 lines, adds
test/engine-parity/c1-held-pages.test.ts), 3051 pass / 0 fail / 10 skip / 1 todo, every file rc 0, tree start = end
5aa28beca3; the commit tree 89061486d6 adds only the changelog fragment (verify re-run green on it). 10a': 209 files
(extras.txt 40 lines, adds test/swap-report-known-order-lines.test.ts and test/part7-unfenced-facts-collation-report.test.ts),
3054 pass / 0 fail / 10 skip / 1 todo, guards 624 / 0, every check rc 0, tree start = end = commit tree beee952525
(`evidence/s10a2/`). 10d: the same 209 files, 3054 pass / 0 fail / 10 skip / 1 todo, guards 624 / 0, every check rc 0,
overall rc=0, "receipt: clean", tree start = end = commit tree d54f9047fc (`evidence/s10d/`). 10b C: 210 files
(extras.txt 41 lines, adds test/engine-parity/c1-caller-marker-reads.test.ts), 3061 pass / 0 fail / 10 skip / 1 todo,
NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = commit tree e4ba3a7772
(`evidence/s10b-c/gate/`); targeted 89 files, the same 5 known failures, no new ones. 10b A: 211 files (extras.txt 42
lines, adds test/engine-parity/c1-world-pool-reads.test.ts), 3064 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards
624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = commit tree 2c0f87f3b6
(`evidence/s10b-a/gate/`); targeted 90 files, 1636 pass / 5 fail, the same 5 known failures, no new ones. 10b A': the same 211 files, 3069 pass / 0 fail / 10 skip / 1 todo, NONZERO [],
guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = commit tree b84bffcdeb
(`evidence/s10b-a2/gate/`); jsonb-pattern and jsonb-params rc 0; targeted 90 files, 1641 pass / 5 fail, the same 5 known
failures, no new ones. 10b B: 212 files (extras.txt 43 lines, adds test/engine-parity/c1-world-fact-reads.test.ts),
3071 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean",
tree start = end = commit tree 7b9a758653 (`evidence/s10b-b/gate/`); jsonb-pattern and jsonb-params rc 0; targeted 91
files, 1643 pass / 5 fail, the same 5 known failures, no new ones. 10b B conditions: the same 212 files, 3072 pass / 0
fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end
b1fb383ca7 (`evidence/s10b-bc/gate/`); jsonb-pattern and jsonb-params rc 0; targeted 91 files, 1644 pass / 5 fail, the
same 5 known failures, no new ones. 10f: 213 files (extras.txt 44 lines, adds
test/engine-parity/c1-caller-adjacency-boosts.test.ts), 3077 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 /
0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = commit tree 6833ada84d (`evidence/s10f/gate/`);
jsonb-pattern and jsonb-params rc 0; targeted 92 files, 1649 pass / 5 fail, the same 5 known failures, no new ones
(`evidence/s10f/targeted-fails.txt`). 10f input-end + 10g' (one gate on the final tree): 214 files (extras.txt 45
lines, adds test/rust-owner-ipc-held-coverage.test.ts), 3081 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 /
0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = 44515fe699 = commit tree of cfb351690d
(`evidence/s10g/gate/`); jsonb-pattern and jsonb-params rc 0; targeted 93 files, 1653 pass / 5 fail, the same 5 known
failures, no new ones (`evidence/s10g/targeted-fails.txt`). Commit 50097a0d68 (test only) was not gated alone: its test
file ran alone at that commit, 6 pass / 0 fail on the three arms (`evidence/s10f2/at-commit1.txt`). 10c (one gate on the final tree): 215 files (extras.txt 46 lines, adds
test/engine-parity/c1-facts-backstop-reads.test.ts), 3093 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0,
every check rc 0, overall rc=0, "receipt: clean", tree start = end = c2b76f571c = commit tree of 0da47c6fd2
(`evidence/s10c/gate/`); jsonb-pattern and jsonb-params rc 0; targeted 93 files, 1652 pass / 6 fail: the same 5 known
failures plus test/managed-sync-drain.test.ts (the cluster-xmin case, flaky since 10b B), which passed 4 / 0 alone on the
same tree (`evidence/s10c/drain-rerun.txt`, `evidence/s10c/targeted-fails.txt`). Commit f04005574e (comment only) was not
gated alone. 98bb1091ce (test only, -69 said no separate gate): its file alone on the three arms, 15 pass / 0 fail, Rust
tally 3 compared / 0 refused (`evidence/s70/arms2.txt`); typecheck, check:test-names, check:test-fragment-reads,
check:test-isolation, check:test-placeholders, check:silent-read-catches, check-jsonb-pattern.sh and
check-jsonb-params.mjs rc 0; both generators (`bun scripts/build-adapter-digests.ts`, `bun test/engine-parity/coverage.ts
--write`) left the tree unchanged. -72 (one gate on the final tree 9fa17d0198): 217 files (extras.txt 48 lines, adds
test/engine-parity/c1-timeline-forget-source-reads.test.ts and test/engine-parity/source-write-row-direct.test.ts), 3110
pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree
start = end = 288811fb3b = commit tree of 9fa17d0198 (`evidence/g72/`); jsonb-pattern and jsonb-params rc 0; targeted 93
files, 1653 pass / 5 fail, the same 5 known failures, no new ones; related list (18 takes, fence, timeline, forget and
source-write files, `evidence/runners/related-s72.txt`) 305 pass / 0 fail. Run 1 on 7cda7f327f was red (see Losses).
10j (one gate on the pushed head 882832852e): the same 217 files, 3113 pass / 0 fail / 10 skip / 1 todo, NONZERO [],
guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = c6c32fdede = commit tree of
882832852e (`evidence/g73/`); jsonb-pattern and jsonb-params rc 0; targeted 93 files, 1653 pass / 5 fail, the same 5
known failures (diff against g72 empty); related list (20 files: related-s72 plus take-resolution-survives-publish and
engine-parity/take-resolution-writes-direct, `evidence/runners/related-s73.txt`) 315 pass / 0 fail; adapter digest
0bb0a13aa548 unchanged.
10l (one gate on the head 4b279d122f): the same 217 files, 3116 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards
624 / 0, every check rc 0, verify 111 pass / 0 fail / 1 skip (self-skip), overall rc=0, "receipt: clean", tree start =
end = d70f1ab9d6 = commit tree of 4b279d122f (`evidence/g10l/`); jsonb-pattern and jsonb-params rc 0; targeted 93
files, 1653 pass / 5 fail, the same 5 known failures (diff against g72 empty); related list (28 files,
`evidence/runners/related-s10l.txt`) 936 pass / 0 fail; adapter digest 0bb0a13aa548 unchanged (no member file touched).
10k gates (full = the same runner, now 218/219 files with the new c1 tests; related lists in `evidence/runners/`):
gk1 on 801bdd6f19 (tree 649261e87b): full 218 files 3119 pass / 0 fail / 10 skip / 1 todo, receipt clean, tree start =
end; targeted 1653 / 5 (the same 5); related (80 files) 1630 pass / 1 fail: part7-exact21 `TypeError:
engine.readFactWithdrawalClaim is not a function` (withdrawal.ts:67, a unit stub), fixed by 45aad7a8ab (16 / 0,
`evidence/s10k-k2/exact21.txt`); jsonb rc 0 (`evidence/g10k-1/`). gk2 on 45aad7a8ab (tree 4b6504f5ab): FAILED. Full 219
files 3122 pass / 3 fail, guards fail=1: test/part5-rule409-surface-absence.test.ts and
test/rust-owner-ipc-confirming-reads.test.ts (listWithdrawalChunks in neither owner-socket read set; deleteChunksForPages
without a confirming read); targeted 1651 / 7 (the 5, the managed-sync-drain flake, the confirming-reads failure);
related (119 files) 2523 / 0; jsonb rc 0 (`evidence/g10k-2/`). Fixed by a0b3f66058 (`evidence/s10k-k3g/` pre 17 / 2,
post 19 / 0). gk3 on a0b3f66058 (tree bd123d9849): full 219 files 3125 pass / 0 fail / 10 skip / 1 todo, NONZERO [],
guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start = end = commit tree; targeted 93 files 1653
pass / 5 fail, the same 5 known failures (diff against g72 empty); related (122 files, `related-k3.txt`) 2549 pass / 0
fail; jsonb-pattern and jsonb-params rc 0 (`evidence/g10k-3/`). gk4 on c3ea888b54 (tree be8ba2455e): full 219 files
3125 pass / 0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean",
tree start = end = commit tree; targeted 93 files 1653 pass / 5 fail, the same 5 (diff against g72 empty); related
(`related-k4.txt`, 148 test files: related-k3 plus c1-forget-k4 and the forget caller tests) 3220 pass / 0 fail;
jsonb-pattern and jsonb-params rc 0 (`evidence/g10k-4/`). The full runner's file list is fixed, so c1-forget-k4 runs in
the related list and the per-commit checks, not in "full". The as-run related list also held 10 non-test paths
(fixtures and helpers from the caller scan); each exits 1 with 0 tests (`g10k-4/related-k4-as-run.txt`); the committed
`related-k4.txt` drops them.
k5 gate gk5 on eb618840dd (tree e3d4336dc4, addon d8a31de4, status clean; `evidence/gk5/`): full 219 files 3125 pass /
0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0 (verify included), overall rc=0, "receipt:
clean", tree start = end = commit tree; targeted 93 files 1653 pass / 5 fail, the same 5 (`gk5/targeted-fails-diff.txt`
empty); related (`related-k5.txt`, 151 files: related-sb plus c1-forget-k5; k4 and target were already listed) 3607 pass
/ 0 fail; jsonb-pattern and jsonb-params rc 0; head and tree equal at end. Run 1 on fb4774098c (`evidence/gk5-run1-red/`):
gate 3124 / 1 and guards 623 / 1 (test/engine-parity/coverage.test.ts: c1-forget-k5 not laned) and verify rc 1
(check:postgres-lanes); fixed in eb618840dd.
-78 gate gkr on 2fee37ea18 (tree 2caf6f7688, addon d8a31de4, status clean; `evidence/gkr/`): full 219 files 3125 pass /
0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start =
end = commit tree; targeted 93 files 1653 pass / 5 fail, the same 5 (`gkr/targeted-fails-diff.txt` empty); related
(`related-sb.txt`, 150 files) 3552 pass / 0 fail; jsonb-pattern and jsonb-params rc 0; head and tree equal at end.
-77 gate gsb on d8a31de481 (tree 8d9f70a263, addon d8a31de4, status clean; `evidence/gsb/`): full 219 files 3125 pass /
0 fail / 10 skip / 1 todo, NONZERO [], guards 624 / 0, every check rc 0, overall rc=0, "receipt: clean", tree start =
end = commit tree; targeted 93 files 1653 pass / 5 fail, the same 5 (`gsb/targeted-fails.txt`, equal to
`runners/targeted-fails-preexisting.txt` after dropping timings); related (`related-sb.txt`, 150 files: related-k4 plus
test/persistence-reconcile.test.ts and test/rust-engine-store-boundaries.test.ts) 3552 pass / 0 fail; jsonb-pattern and
jsonb-params rc 0; head and tree equal at end.
JOURNAL FINDING (FIXED by d8a31de481, -77 c; was "pre-existing"), outside every gate list: test/persistence-reconcile.test.ts "concurrent same-ID
callers replay a winner committed between lookup and live CAS" times out at 120000 ms (50 pass / 1 fail) on c3ea888b54,
a0b3f66058 and 4b279d122f (`evidence/s10k-k4/reconcile-*.txt`). It passes on master b843c22206 (51/0). Cause: journal
commit a098c34694 routes getWriteRequest (journal.ts:243) through engine.readWriteRequest, but the test still wraps
engine.executeRaw to pause the lookup, so the pause never fires. Trunk 31dafce26a's test wraps readWriteRequest (+7/-6);
with it the journal tree gives 51/0. Port proposed in the store-boundaries DECISION (ask c). Also a JOURNAL FINDING (FIXED by 3df156da5f, -77 b):
`cargo fmt --check` fails in 3 journal-only rust files (page_mutation_reads.rs:76, persistence/effects.rs:583/:590,
persistence/worktree_claim_tests.rs:564); CI runs it (rust-engine.yml:350). Fix proposed (ask b).
Known flake, not one of the 5 known failures: test/managed-sync-drain.test.ts "a
transaction open elsewhere in the cluster, holding back the cluster xmin, does not keep the drain from folding its stamp
into the last import". Cause guess: the cluster xmin depends on timing when other connections run at the same time in the
parallel targeted run. Runners: `evidence/runners/`. Targeted tests carry 5 known
pre-existing failures (`evidence/runners/targeted-fails-preexisting.txt`).

## PRIVACY FLAG list and digest chain

All moves sit inside the single evidence-epoch reset of -24.

- Earlier lanes: readWriterSlugFence, trueUpReservations, brainServes, memory-proposals, writer status, listResumableRefreshes,
  listHostConsumerRows (see ../c1-journal13-20261214/HANDOFF.md).
- Lease: 3 WRITE members, e545d646 -> 499a7a93.
- 4a: -> 3b0e40a3. 4b: 3 READ + 4 WRITE members, 3b0e40a3 -> 78a9a192.
- Step 5: renewEffectClaim WRITE plus the upkeep exemptions, 78a9a192 -> b74f01b5 (privacy row unchanged).
- Step 6: readOwnerOnlySourcesPresent READ, b74f01b5 -> 65a72d64. Same-day named-person review line (verbatim): "On a Rust
  brain where the remote-private-pages setting is on and no owner-only source ever existed, remote reads now show private
  pages as PGLite does; before, Rust hid them. A brain that ever held an owner-only source keeps hiding them, as on PGLite."
- Steps 7, 8: no digest change.
- Step 10a: readHeldPageRows, readHeldHitRows READ, 65a72d64 -> e35c9bc7 (members/persistence.ts and
  store-members/sync-hold-store.ts digests). Line: "Before: on a Rust brain, when sync held a file, get_page showed the
  page's older revision with no file_held warning, and search hits showed no stale mark and an unknown held-file count.
  After: Rust get/search show the same file_held, stale and count as PGLite/Postgres; remote callers still get no path."
- Step 10b C: the marker reads (getContentFlagsByPageIds, getUnverifiedExtractionPageIds, getEffectiveDates) READ,
  e35c9bc7 -> f3cf3ca7 (store-members/page-ops.ts digest). Line: "PRIVACY FLAG (C, fixed on journal at 594afce625): On
  Rust, search for any remote caller (MCP) lost four safety signals without an error: the content_flag warning, the page
  status, the unverified mark, and the recency boost. So an unverified auto-extracted stub kept the compiled-truth boost
  and could rank like a verified page. After the fix, the three marker reads serve an anonymous remote caller and a
  reader-identity caller with the same pages as SQL, never more. A caller widened by folder rules or lineage still
  refuses by name, and every caller read on a seeded copy (nativeStore !== true) still refuses (folder_rules_unseeded).
  Since step 10b A' (feeeade66c) the two search stamps let a capability refusal through, so on Rust such a search
  refuses by name (engine_capability_missing) instead of serving results without the content_flag warning and the
  unverified mark; a mark read that fails for any other reason still leaves search working. MCP search on journal still
  stops earlier at readPageTrustRows (carry)."
- Step 10b A: the pool reads (listPoolUnbackedKeys, readUnslottedTransitionRows, listPoolEntityPairs, listPooledFactRows,
  listCallOffCueFacts) READ, f3cf3ca7 -> 4e4733d9 (store-members/pool-pairs.ts digest). No new PRIVACY FLAG: Rust
  refused these reads before (loud), and now serves only the plain world rule; a widened caller still refuses by name.
- Step 10b A': no store member change; 4e4733d9 -> 0d9f9d5c (store-members/page-ops.ts digest: one comment line, a shadow
  adapter file). The C line above carries the new behavior.
- Step 10b B: listFactsForRelevance, countUncomparableFacts (world-only pool) and readEntityNewestFacts (remote caller)
  READ, 0d9f9d5c -> 65443e52 (store-members/facts-trust.ts, pool-pairs.ts and the new fact-pool.ts digests). No new
  PRIVACY FLAG: Rust refused these reads before (loud), and now serves only the plain world rule (remote readers through
  privateFactFilterForReader, as trunk); a caller widened by a private-facts grant still refuses by name.
- Step 10f: getAdjacencyBoosts READ, 65443e52 -> 58933a77 (store-members/link-queries.ts digest). Line: "PRIVACY FLAG
  (10f): getAdjacencyBoosts now serves caller records (CALLER_RECORD, as getBacklinkCounts). The counts are keyed on the
  input page ids only, and both link ends are filtered by the caller's page policy: pages.passes(scope) + origin_ok on
  Rust (rust link_queries.rs:1573) and enrichmentPageFilter in SQL (read-enrichment.ts:273-296). A lineage reader still
  refuses by name, and graph-signals.ts now lets that refusal through instead of dropping the boost."
- Step 10f input-end (50097a0d68) and 10g' (cfb351690d): no adapter digest change. 10g' line: "PRIVACY FLAG (10g'):
  readHeldCoverageRows serves remote owner-IPC callers as trunk does (counts per caller-scoped source id, no path);
  readHeldHitRows stays owner-local"
- Step 10c: facts backstop READ, 58933a77 -> 0bb0a13a (store-members/index.ts and the new store-members/facts-backstop.ts
  digests). Line: "PRIVACY FLAG (10c): facts backstop OAuth-client slug fence now read through readOAuthClientReceiptGrant,
  same rule and same row as the SQL read (deleted and empty-prefix clients pinned on all 3 arms); on journal Rust it is
  not reached yet, because authorizeWrite stops at readOAuthClientWriteGrant (authority.ts:193) and OAuth writes are
  refused at submission (OAUTH-PUT-1)". At the trunk landing, trunk's lines win.
- 10k k1: no store member change; 0bb0a13a unchanged.
- 10k k2: readWithdrawalDiscovery (new kinds) and listWithdrawalChunks READ, 0bb0a13a -> 44d26dc7 (members.ts,
  store-members/chunk-queries.ts, index.ts and the new store-members/withdrawal-discovery.ts digests). Line: "PRIVACY FLAG
  (k2): readWithdrawalDiscovery and listWithdrawalChunks are served on Rust to the local owner only (owner-socket
  local-only reads; remote callers refused); source-scoped, the same rows as SQL; they feed the forget writer, not a
  reply". Trunk quotes: pglite-engine.ts / postgres-engine.ts facade delegates, engine-sql/withdrawal-discovery.ts.
- 10k k3 + guard fix: listSegmentedPages READ, invalidateWithdrawnPages and deleteChunksForPages WRITE, 44d26dc7 ->
  80e90d2a (members.ts, chunk-queries.ts, index.ts and the new store-members/withdrawal-pages.ts digests). Line:
  "PRIVACY FLAG (k3): no new reader; the page block writes only pages and chunks the withdrawal found in its own
  source". a0b3f66058 changes only confirming-reads.ts (not a digest file).
- 10k k4: hasLiveFileBackedPage and listSimilarActiveFacts READ, appendFactForgetReason WRITE, 80e90d2a -> a3009a88
  (members.ts, store-members/memory-mutation-reads.ts, facts-purge.ts and trust-withdrawals.ts digests). Line: "PRIVACY
  FLAG (k4): hasLiveFileBackedPage and listSimilarActiveFacts are served on Rust to the local owner only (owner-socket
  local-only reads; remote callers refused); listSimilarActiveFacts filters by the caller's readers
  (storePrivacyPolicy callerReaders), the same rows as SQL; appendFactForgetReason writes only the expired fact's own
  source and is confirmed by isFactWithdrawn".
- k5: readRemoteForgetTier, readForgetTarget, readLinkedFactCopies, hasHiddenFactCopy and readFactWithdrawalClaim READ
  under the remote provenance floor, a3009a88 -> 6f04ee44 (store-members/memory-mutation-reads.ts and the new
  store-members/remote-floor.ts digests). Line: "PRIVACY FLAG (k5): on Rust a remote forget reads its tier, target, linked
  copies, hidden copy and withdrawal claim under the remote provenance floor the store models (the no-caller rendering or
  a fresh record of the caller's restricted/owner/schema version); a fact the floor hides gives not_found with the same
  message on every engine, so its tier is never disclosed and nothing is written. A labelled-only caller or a caller
  record with pending folder prefixes refuses by name (engine_capability_missing) before any read; nothing is written".
- Current: generated = runtime = 6f04ee44998aeba73236851e71658c01a9993efcf125e35fac85dae55b0db1ca, version
  -6f04ee44998aeba7.rules-7cf5ff9c (`evidence/k5/digest.txt`).

## PR body items (from changelog.d/vorflux-c1-journal.md)

- On PGLite and Postgres, when two session rows of one client have the same updated_at, the cap keeps rows by session_id
  byte order, not heap order (all three engines now keep the same rows).
- On a Postgres brain with a non-C sort order, the source scan visits slugs in byte order; the order never reaches output.
- On a Rust brain without managed mode, the effect pass runs the source-scan cursor, the recovery check and the
  skipped-target write, so a source_changed failure settles instead of refusing.
- The PRIVACY FLAG owner-only line above, verbatim.
- Doctor owner_host_stale: on Rust the check says it is skipped and why, instead of warning check_errored.
- Step 10b A: on Rust, remote recall and search read the world-only fact pool instead of refusing at the first pool read;
  a caller widened by a member page or a private-facts grant still refuses by name.
- Step 10b A': on Rust, search for a caller whose folder rules or lineage widen what it may read stops with a named
  refusal (engine_capability_missing) instead of returning results without the content flag warning and the unverified
  mark. A failed mark read for any other reason still leaves search working. See Named limits item 14.
- The PRIVACY FLAG (C) line above, verbatim, with the step 10b A' sentence.
- Step 10b B: on Rust, recall for a remote caller reads the relevance facts, the uncomparable-fact count and an entity's
  newest facts under the world-only rule instead of refusing; a caller whose private-facts grant widens what it may see
  still refuses by name.
- Step 10f: remote search rank on Rust matches SQL on linked brains. On Rust, search for a remote caller (an MCP client)
  keeps the linked-page boost instead of dropping it without an error; a lineage reader refuses by name.
- The PRIVACY FLAG (10f) line above, verbatim.
- Step 10g': on a Rust owner-IPC client, search shows held-file coverage as SQL does; the could-affect held-file count
  stays unknown.
- The PRIVACY FLAG (10g') line above, verbatim.
- Step 10c: on Rust, a metadata-only rewrite of an eligible page queues facts extraction as PGLite and Postgres do,
  instead of refusing at the backstop's raw extraction reads. The SQL text is unchanged.
- The PRIVACY FLAG (10c) line above, verbatim.
- k5: on Rust, a forget from a remote caller (an MCP client) commits for a world fact an agent wrote; a fact on a private
  page answers not_found with the same message on every engine.
- The PRIVACY FLAG (k5) line above, verbatim, and the k5 named limits (Named limits item 21), verbatim.
- Named limit (-76 b), verbatim: "on Rust, forget of a fact carried by a segmented page (body over 1 MiB) stops at page-body/segment-rewrite.ts:174 (trunk readSegmentedRewritePage); nothing is written."
- Named limit (-73, carry ruling EMBER-c1-148), verbatim: "After the bake-off: Rust put/edit/append/capture of an
  existing page refuses at trust/page-write.ts:315 (raw `SELECT trust_tier`, recordAgentPageLowering from
  page-prepare.ts:1397/:979/:1438, page-append.ts:511, prepared-maintenance.ts:739); next raw read :318 (pending
  lower_page). Fix = readStoredPageTier (on carry) + new member pendingTrustProposalsFor, byte copies from rust-engine/main
  31dafce26a. Not a C1 verb; fails closed."

## Named limits and output differences (-42 to -55; lanes 12 and 13 carry forward)

Earlier lists: ../c1-journal12-20261214/HANDOFF.md and ../c1-journal13-20261214/HANDOFF.md.

1. Lease TTL out of int4 or non-integer: SQL arms refuse (1e12 22003, 1.5 22P02); Rust minutes_us rounds 1.5 to 90 s and
   wraps 1e12 into an expired row. NaN TTL refuses on every arm with different errors. Callers pass 2. Filed for the rust/
   owner (audit F) and the edge-input PR (audit C).
2. No embed finishes on Rust. Embed stops after the lease: readSegmentedEmbedPage (carry serves it at e2ead419d9; cleared
   in the trial run), readPageIndexingState (carry 3c), readPageEmbeddingBudget (carry 3d).
3. withDates(null) answers {}.
4. ageOut with 1.5 past the caller clamp: SQL accepts a 36 h interval, Rust refuses INVALID_ARGUMENT. Callers clamp.
5. DST: SQL ages by calendar days in the session TimeZone, Rust by 86,400 s days (up to 1 h difference; none in UTC).
6. M10 (gc rethrow removed) is killed only by the c1 source check. M1 survives trunk's session-state.test.ts alone; the
   c1 tally pin kills it.
7. postgres-engine-sql-cases has no SQL_CASES for the 3 session-state reads (EO8 rule). delta-cursor-integrity keeps its
   refusing fault. The hook-budget proxy also delays readSessionCursor.
8. Limit D, paid cost: a provider zero-norm answer refuses at effects.ts:703/705 inside the install transaction, so the
   effect calls the provider again on each retry up to MAX_RATE_LIMIT_RETRIES (5). Empty or whitespace chunks never reach
   the provider; zero norm needs a provider fault. Fix needs a crate native (rust/ owner).
9. `gbrain sources remove` refuses on Rust at sources-ops.ts:310 fetchSourceRow (raw SQL), reached from sources-ops.ts:1000
   removeSource before source-delete.ts deleteSourceRow (corrected at f04005574e; old text named deleteSourceRow). The
   links test pin stays until carry 0d9b (SOURCES-REMOVE) lands.
10. facts.extraction_enabled=false in the links cases is a test seam only (corrected at f04005574e): the admission is
    served on Rust (jobs.ts:274-277 falls back to the native tx.admitJob after coalesceOnIdempotencyKey refuses raw SQL),
    but the harness fails a case that caught a refusal. The setting goes when carry 0d10 types the coalesce read.
15. Step 10c: the completed-extraction case (body_unchanged) runs on the SQL arms only. MinionQueue.claim refuses on
    journal Rust (minions/submission-authority.ts:388 assertNoUnreviewedJobs via queue.ts:1173) and completeJob refuses
    (queue.ts:1462); journal has no typed claim or complete member (engine-members/jobs.ts:14 has admitJob only). The
    facts-absorb LLM handler is untested on Rust (it needs a paid provider key).
16. Step 10c: the OAuth-client slug fence (effect-facts.ts readOAuthClientReceiptGrant) is not reachable on journal Rust:
    authorizeWrite (authority.ts:173) stops at readOAuthClientWriteGrant (:193), submissionAuthority (:96) refuses, and
    store-members/page-visibility.ts:86 OAUTH-PUT-1 refuses OAuth writes at submission. On SQL, authority.ts:194 denies
    a deleted client first and :203 denies a slug outside the bound prefixes, so the fence catches only a client bound
    after authorization whose prefixes still include the slug.
11. A real Rust brain on journal cannot hold a worktree: claimWorktree refuses (worktreeClaimStore held) and put_page
    refuses raw_sql at journal.ts:580/585/586 assertWorktreeAdmission. Managed mode owns it.
12. Output difference (step 8): Rust prints the skip-by-name message (status ok, outcome skipped, reason raw_sql, count
    unknown); PGLite and Postgres print "No managed write is waiting on an owner host."; before, Rust warned check_errored.
13. Step 7: ownerActivity on Rust ends on the managed_persistence hold (typed) instead of raw_sql; writer status
    `requires` is managed_persistence.
14. Step 10b A' (-62 ruling (a) NARROW, fixed at feeeade66c): on Rust, search for a caller widened by folder rules or
    lineage (and every caller on a seeded copy, per S0) refuses by name until the store serves the marker reads.
    hybrid.ts stampContentFlags (:149) and stampUnverifiedExtractions (:190) now call rethrowCapabilityRefusal in their
    catch; any other fetch failure still fails open. Remaining limits: (a) (new text, -65, step 10g' at cfb351690d) on a Rust owner-IPC client, search shows
    held-file coverage as SQL does, but could_affect.held_files is unknown (null) where SQL counts it; readHeldHitRows
    stays owner-local until the owner side scopes caller page ids. Old text: ops/search.ts:433 still turned a refused held
    read into a silent 0, because readHeldCoverageRows refused for every remote caller on a Rust owner-IPC client. (b) FIXED at b648600762 (step 10f; see "Step 10f"). Old text: NEW GAP, out of scope: getAdjacencyBoosts (link-queries.ts:311,
    rankingScope :91 through storePagePolicy without callerReaders) refuses for every remote caller record on Rust, and
    graph-signals.ts:349 swallows it (meta.errored, failureWriter.log), so remote Rust search loses the graph boost with
    no error. getBacklinkCounts may share it. Fix order: callerReaders in rankingScope first, then the rethrow. The new
    search cases pass `graph_signals: false` for this reason (named in the test header).
17. Step 10j (-73 NAMED LIMIT): on journal Rust a page edit cannot reach the claim-edit grade clear. It stops first at
    createVersion preimage (import-file.ts:762, carry) or at write-gate-store.ts:85 (carry c4b823a2d5). Create is the
    Rust proof; take-resolution-writes-direct.test.ts proves the member clears. Recheck the edit path in the merged-tree
    run.
18. After the bake-off (-73, carry ruling EMBER-c1-148), verbatim: "After the bake-off: Rust put/edit/append/capture of
    an existing page refuses at trust/page-write.ts:315 (raw `SELECT trust_tier`, recordAgentPageLowering from
    page-prepare.ts:1397/:979/:1438, page-append.ts:511, prepared-maintenance.ts:739); next raw read :318 (pending
    lower_page). Fix = readStoredPageTier (on carry) + new member pendingTrustProposalsFor, byte copies from
    rust-engine/main 31dafce26a. Not a C1 verb; fails closed." Do not start it before the bake-off.
19. Step 10k is CLOSED (-76 a). Old text: CLI `gbrain forget` on Rust refused (unavailable, raw_sql) at
    facts/withdrawal.ts:78. Now CLI forget and a direct withdrawal commit on Rust for database-only and inline pages.
    A remote forget no longer stops at trust/supersede-handlers.ts:142 (k5, item 21). `forget --purge` stays a named
    limit out of C1 (-76 a).
20. Ruling -76 b, verbatim: "on Rust, forget of a fact carried by a segmented page (body over 1 MiB) stops at page-body/segment-rewrite.ts:174 (trunk readSegmentedRewritePage); nothing is written."

21. k5 named limits (Rust; each refuses by name and writes nothing):
    - PRIVACY: a caller whose remote provenance floor carries terms the store does not model (a labelled-only caller, or
      a caller record that holds pending folder prefixes) refuses in storeRemoteFloor: "This brain's engine does not
      support readRemoteForgetTier (a remote provenance floor the store does not model (a labelled-only caller or a
      caller record with pending folder prefixes)) yet (it needs the facts capability), so nothing ran." Trunk's
      remote-floor.ts (47193e6a01, matchFloorRecord) models them.
    - A guarded tier (operator_curated) stops before the proposal is filed: forgetRequiresOwner
      (supersede-handlers.ts:121, from guardRemoteForget :143, from memory-mutations.ts:520) reads beliefStreamSlugs as
      raw SQL (belief/writers.ts:29); insertTrustProposal has no store member yet. Reply engine_capability_missing
      (executeRaw, raw_sql). The same stop with remote private pages visible.
    - With remote private pages visible (excludePrivate false), a non-guarded fact refuses page_not_found "Page not
      found." (fail closed): authorizePageVisibility (page-visibility.ts:77) -> sourceIsOwnerOnly ->
      readOwnerOnlySourceConfig, which Rust refuses (pages capability); the refusal counts as owner-only.
    - A member caller (member-bound credential or attested person) stops at ownMemberFactIds
      (memory-mutations.ts:483 -> member-facts.ts:173, raw SQL) before any floor read. The :500 readsUnder line is not
      reached and not replaced.
    - c1-forget-k4's last case: past the tier read, the Rust write stops at the OAuth client grant read
      (persistence/authority.ts:193, readOAuthClientWriteGrant, persistence_journal capability).
    - -80 B status (lead, verbatim intent): the named stops are ACCEPTED on one condition: no C1 path case (the 24
      memory-verb cases in test/fixtures/memory-verbs/cases.json + the fresh-init CLI/MCP set) reaches the guarded tier
      (forgetRequiresOwner -> beliefStreamSlugs raw, insertTrustProposal) or excludePrivate=false on Rust. If one does,
      it becomes a step. Labelled-only / pending-folder refusal: accepted. readOAuthClientWriteGrant (authority.ts:193):
      only the c1-forget-k4 http OAuth-client test (:251); it stays under named limit 16 (OAUTH-PUT-1). Member-page
      caller at memory-mutations.ts:483: named limit, no k6. Condition answers: see "Step -80".

22. Named behaviour difference for the swap report (-80 B): on Rust, with remote private pages visible (excludePrivate
    false: env GBRAIN_REMOTE_PRIVATE_PAGES=1 or the REMOTE_PRIVATE_PAGES config key), a remote forget of a non-guarded
    fact refuses page_not_found "Page not found." where PGLite/Postgres commit. It FAILS CLOSED (nothing is written):
    authorizePageVisibility (page-visibility.ts:77) -> sourceIsOwnerOnly -> readOwnerOnlySourceConfig, which Rust refuses
    (pages capability), and the refusal counts as owner-only. A fresh init sets neither switch.

## Named gaps

- No remote path without sourceIds (-67 owed answer, given at -69): every remote ctx has a non-empty sourceId
  (stdio server.ts:568-576, HTTP http-transport.ts:576 and serve-http-mcp.ts:443/:486, dispatch.ts:978, brain-allowlist.ts:221);
  sourceScopeOpts (context.ts:677) returns {} only at :699 for a falsy sourceId. getAdjacencyBoosts is called only at
  hybrid.ts:582 and counts links with both ends in the arm-filtered top-K (read-enrichment.ts:284-292).

- Step 10f (-66): a direct engine.getAdjacencyBoosts call with an `enabled` option key refuses on Rust
  ("getAdjacencyBoosts (option enabled)"). Production (hybrid.ts) passes `{ excludePrivate }` only. Not fixed.
- access/members.ts:124 getMember (widened callers are built at engine level through withCallerAccess).
- Step 10f input-end: an input page in another source gets an entry for every caller when the read names no sources;
  with `sourceIds: ['default']`, as a source-scoped search sends, it gets none (pinned on every arm). Same on SQL and Rust.

## OWED

- 10a, trunk landing: rust-engine/main 31dafce26a adds COLLATE "C" to both `ORDER BY h.fingerprint` (HELD_PAGES_SQL and
  HELD_HIT_ROWS_SQL); journal keeps the old text with none. 10a': when the trunk COLLATE "C" lands, Postgres picks by byte
  order; then remove the swap line (BYTE_ORDER_LINE tail in test/swap-report-known-order-lines.test.ts and
  KNOWN_COLLATION_ORDER_REPORT in src/shadow/evidence.ts), remove the engine-swap.md held-files bullet, and make the
  non-C branch of the c1-held-pages two-hold case expect byte order. rust/README.md "Named limits" does not list these two
  reads; this branch does not change rust/. held-reads.ts Exec keeps readLastFinishedJobAt (journal's
  fenceAutoRepairFor needs it). The member classification follows journal 746acc1557 (OWNER_IPC_LOCAL_ONLY_READS), not
  trunk routes.ts / typed-member-classes.ts.

- M3, M4, M6 (scan, skipped-target and recovery-retry sites) die only by the source pin. Behavioral kills owed in the
  carry+journal trial run, on the current origin journal head (not a45f72ae46): a Rust end-to-end source scan and a
  skipped target through effects.ts.
- Trunk landing: journal exempts 6 upkeep statements (lockRearmableEffects, rearmEffect, floorPreparationAttempts,
  nextScanSlug, effectRecovering, recordSkippedTarget) and 0 topology reads from the managed hold; rust-engine/main lifts
  the hold for single-host Rust in slice 2.
- Owner-only check: journal's B version wins. TRUNK FINDING: rust-engine/main 31dafce26a cli-sources.ts:27-31 reads source
  rows only and loosens privacy after an owner-only source is removed.
- ageOut/cap WRITE_MAP (trunk write-map.ts:162-163).
- owner_host_stale: trunk reads open writes through topologyStore().openWrites (adds COLLATE "C" to the source_ids
  array_agg) and sorts stale rows by worktree_id; journal keeps the raw text and order.

## Mutant record

- -69 condition 1 (`evidence/s70/`, one change in a scratch worktree, removed after): M-empty-is-unbound (authority.ts
  authorizeWrite treats an empty bound_slug_prefixes list as unbound): the new case fails on PGLite and Postgres (13 pass
  / 2 fail; received "The current writer grant is confined.", so the receipt check still refuses). KILLED. Named survivor
  M-drop-authorizeWrite (delete the `authorizeWrite(... 'extract_facts' ...)` line in authorizeFactsBackstop): 15 / 0,
  because authorizeStoredRequest runs the same authorizeWrite check for the stored operation first. Equivalent for this
  case, not a test gap.
- Step 10c (`evidence/s10c/mutants/`, script mut10c.sh.txt, one change per run in effect-facts.ts): MA1-drop-check
  (`if (false) throw` for the bound-prefix fence): 10 pass / 2 fail (the client check on PGLite and Postgres), KILLED.
  MP-false and MP-true (hasPendingFactsExtraction answers false / true): 10 pass / 2 fail each (the completed case on
  PGLite and Postgres), KILLED. MC-false (hasCompletedFactsExtraction false): 8 pass / 4 fail (parity case 1, the Rust
  tally, the completed case on SQL), KILLED. MC-true: 10 pass / 2 fail (parity case 1 and the tally), KILLED. On Rust,
  MA1 and MP survive by the named limits 15 and 16. Red before the fix: the metadata case "1 stopped on a typed refusal"
  on Rust (`pre-fix-red.txt`); the final test on the pre-fix tree: 4 pass / 8 fail (`pre-fix-final.txt`).

- Step 10g' (`evidence/s10g/mutants/`): MG1-drop-name removes readHeldCoverageRows from OWNER_IPC_REMOTE_READS (and puts
  it back in the local-only list): 1 pass / 2 fail, KILLED. MG2-hit-read-remote makes readHeldHitRows a remote read:
  2 pass / 1 fail (the with-hits case), KILLED. Red with the source at 543c096846: 1 pass / 2 fail (the carry-stop pin
  passes).
- Step 10f input-end (`evidence/s10f2/mutants/`): MT1-sql-target-end makes the SQL target-end clause true
  (read-enrichment.ts readAdjacencyBoosts `AND ${from} AND (${to} OR true) AND ${origin}`): 4 pass / 2 fail (the new
  case on the PGLite arm, then the tally), KILLED; hub-private and hub-kept leak, and hub-other leaks into the
  source-scoped read. The older source-end case and the search case still pass under MT1, so the gap was real. MT1a
  (`AND true`, dropping `${to}`) fails with a parameter-type error ("could not determine data type of parameter $2"); not
  a behavioral kill, kept as a note. The Rust target end (link_queries.rs:1573) is banned and was not mutated.
  read-enrichment.ts restored (cmp against HEAD OK).
- Step 10f (`evidence/s10f/mutants/`): M1-no-rethrow drops the graph-signals.ts rethrow: 3 pass / 2 fail (lineage case
  and tally), KILLED. M2-no-tier drops CALLER_RECORD from the rankingScope call: 2 pass / 3 fail (member read, folder
  case, tally), KILLED. Red with the source at 0b5f8f3dcb: 0 pass / 5 fail, all on the Rust arm. Files restored.
- Step 10b B conditions (`evidence/s10b-bc/mutants/`): MB5 survives (the early return runs first), MB6 KILLED (2 / 1),
  MB7 SURVIVES (the store reads nothing for an empty list; named survivor, accepted -64). See "Step 10b B conditions".
- Step 10b B (`evidence/s10b-b/mutants/`, rerun on the final file): MB1 puts back the listFactsForRelevance world-only
  refusal: both cases fail (0 / 2). MB2 removes the readEntityNewestFacts grant refusal: the widened case fails (1 / 1).
  MB3 sends worldOnly false to readEntityNewestFacts: the served case fails (1 / 1). MB4 sends worldOnly false to
  listFactsForRelevance: the served case fails (1 / 1). All killed. File restored, cmp checked. Red before the fix (source
  at feeeade66c): both cases fail on the Rust arm only; PGLite and Postgres serve both.
- Step 10b A' (`evidence/s10b-a2/mutants/`): M1 reverts the stampContentFlags catch to `catch {}`: killed by "stampContentFlags
  lets a folder-rules refusal through on Rust" (12 pass / 1 fail). M2 reverts the stampUnverifiedExtractions catch:
  killed by "stampUnverifiedExtractions lets a folder-rules refusal through on Rust" (12 / 1). M3 (the :433 held catch)
  was killed by the held-file case, then dropped with the rethrow it tested (see Losses). Files restored, diff checked.
- Step 10b A (`evidence/s10b-a/`): MA1 restores the pool-pairs.ts refusal line (`MA1-main.diff`): the new world-slot case
  fails on Rust with "listPoolEntityPairs (world-only policy not yet ported in this slice)" (5 pass / 1 fail) and
  c1-world-pool-reads fails 0/3. Killed. MA2 removes the widened-visibility check (`MA2.diff`): both widened cases fail on
  toMatchObject. Killed. File restored and hash-checked.
- Step 10b C (`evidence/s10b-c/mutant-drop-callerReaders.txt`): the pre-fix call (no `{ callerReaders: true }` in
  page-ops.ts readScope) fails cases 1-3 on the Rust arm only; cases 4-7 pass. Killed. PGLite and Postgres pass before
  and after, so the red is Rust-only.
- Step 10a' (`evidence/s10a2/M1.diff`, `M1-run.txt`, `M2.diff`, `M2-run.txt`; file restored, git hash-object checked): M1
  reverses the readHeldPageRows `held.map`, M2 reverses the readHeldHitRows record rows (count row kept last), both in
  src/core/rust-engine/store-members/sync-hold-store.ts. Both killed by the new two-hold case on the Rust arm; the old
  case and the Rust tally test also fail under both.
- Step 10a (`evidence/s10a/mut-results.json`, `mut-sig-results.json`, restored = true): 14 of 14 killed by
  c1-held-pages.test.ts (R1-R8 on the Rust store members, S1-S6 on the SQL text). held-read-signals.test.ts alone kills
  S1, S3, S4, S6; S2 and S5 (fingerprint order flipped) survive it, because its fixture holds one file per page.

- Step 6 M2 (family label): "M2 killed by required verify check (status.md drift), no runtime effect" (-51).
- Step 7 M2: equivalent (-53).
- Step 8 Mb (`&&` -> `||`): TEST-SEAM kill through the Proxy view of the real PGLite engine with one capability hidden;
  equivalent on all 3 production engines (-55). Ma and Mc killed by c1-owner-host-stale.test.ts.

## Merge rules

### -80 D and merged-tree (M1/M2) notes (rotation -81; local proof only, nothing pushed)

- -80 D (lead): carry f20b460244 x journal a0b3f66058 = 28 conflicts (new: test/fixtures/goldens/rls-scope-inventory.json;
  regenerate, never hand-merge). Carry x journal heads = 31; the +3 are RUST_STORE_CRATE_BOUNDARIES.md (regenerate with
  --edges), engine-sql/trust-withdrawals.ts and store-members/trust-withdrawals.ts (hand merge, keep both sides'
  members). Hand merge owner-ipc/confirming-reads.ts as a union. facts.rs keeps exactly ONE `#[cfg(test)] mod
  single_snapshot_tests;` line (journal 2fee37ea18 = part 8 722d4446f3). At a trunk merge take trunk's remote-floor.ts
  and memory-mutation-reads.ts (-80 A).
- Order used: M1 = `git merge --no-ff 3014436d18` on journal eb618840dd (25 conflicts, `evidence/m80/m1-conflicts.txt`,
  resolutions `evidence/m80/log-m1.txt`), committed locally as a18e3c8125 (tree edfd751556c75b6b6e8d24676f07a420f531b58c),
  `tsc --noEmit` rc 0. M2 = `git merge --no-ff --no-commit a38fef30b0` (carry head at -80; merge base 2cebffe002) on M1:
  40 conflicts (`evidence/m80/m2-conflicts.txt`, resolutions `evidence/m80/log-m2.txt`). Earlier merge-tree counts:
  carry x journal 33, carry x part 8 24, journal x part 8 25. The carry head moves; recount on the current head.
- Typecheck: `bunx tsc` OOMs. Use `node --max-old-space-size=12288 node_modules/typescript/bin/tsc --noEmit
  --incremental --tsBuildInfoFile <scratch>` in the background (2-5 min).
- TRAPS found in M1/M2 (fix by hand; git reports some as clean):
  - .gstack/pregate.json: git auto-merge DUPLICATED 11 entries (44-54). Rebuild it: master's file + journal's
    keyword-visibility and migrate-embeddings entries (58 entries); drop the older census entries (master's part8_87
    census text in postgres-engine-sql-cases.ts replaces them). test/pregate-allowlist-cache-keys.test.ts = M1's.
  - access-identity.ts:28 (HIDDEN): master's import line lost storeNativeCached, which journal's listActiveAccessMembers
    uses. Import both.
  - module-size-limits.tsv: merge ROW-WISE (never one side wholesale), then measure with scripts/check-module-size.sh.
    M1 postgres-engine.ts 3931. M2 measured engine.ts 3711 and commands/sources.ts 2109 (both over both sides' rows;
    values not yet written).
  - engine-raw-sql-baseline.tsv: rebuild from `GBRAIN_GUARD_ROOT=$PWD bun scripts/check-engine-raw-sql-ratchet.ts
    --print`, keep the note of the side whose count matches. M2: 1103 rows, ratchet ok (4795 sites / 1088 files); 4 rows
    fell below both sides (mentions/pass.ts 31, persistence/administration.ts 5, mirror-read-only.ts 1, trust/taint.ts 4).
  - RUST_STORE_CRATE_BOUNDARIES.md: M1 = master's doc + journal's 3 site deltas (680 / 8,975). M2 = --edges 679 pairs /
    8,947 sites (checker "ok: 561 files, 8947"); kind table calibrated from carry's base->carry delta (Allowed 382/6,507;
    core 50/325; helpers 25/92; other 189/1,853; tests 15/67); rows list_reads and page_body -> cli_reads from carry,
    meeting_pages -> cli_reads 7, facts -> pages 452, facts -> trust 263. test/rust-engine-store-boundaries.test.ts 281 / 0
    (`evidence/m80/sb-m2.txt`). CARRY FINDING: carry's doc says 8,909 sites; its tree's --edges gives 8,910.
  - test/postgres-unit-arms.txt: comment header in base 2cebffe002 order, body byte-sorted + deduplicated
    (check-postgres-lane-coverage 1984/1983 + 1 allowlisted). JOURNAL FINDING: 64862e9582 byte-sorted the comment header
    lines (scrambled prose); still in eb618840dd.
  - retrieval-state.ts: take carry (33b5a2bfd0/e143857789 removed countIndexDuePagesTyped and moved countMentionDueSince
    to store-members/c1-mention-coverage.ts); remove 'countIndexDuePagesTyped' from member-access.ts; in
    test/helpers/postgres-engine-sql-cases.ts delete journal's 4 DOMAIN_OF keys (readMentionIndexStatus,
    recountMentionIndexStatus, countMentionDueSince, countIndexDuePagesTyped): duplicate keys, carry owns them.
  - embedding-readiness.ts: take carry, then replace every resolveActiveEmbeddingColumnFromEngine with
    resolveWriteEmbeddingColumnFromEngine (ports master 63e8d4ff29). CARRY FINDING: carry lacks 63e8d4ff29.
  - facts/cross-entity-duplicate.ts: take carry (5 hunks); master's GST-6699 c643da363d wrapper auto-merges. Then port
    master's SQL into carry's engine-sql/cross-entity-duplicate.ts (not conflicted): factFingerprintsLateralSql +
    notWithdrawnFactSql, COARSE_DISTANCE_CEILING = 1 - 0.92 + 0.01 inlined, `fp.fp = gbrain_fact_fingerprint($8)`,
    coarse ceiling, `ORDER BY ... DESC, f.id DESC`, executeRaw { jitOff: true }. Regenerate
    test/fixtures/cross-entity-duplicate-master-sql.json from journal eb618840dd and compare. CARRY FINDING: carry lacks
    GST-6699 SQL in its typed members; Rust native findCrossEntitySemanticCandidates lacks the coarse ceiling and the id
    tie-break (same outcome, the TS floor is >= 0.92; tie order may differ).
  - ops/persistence.ts ~:75: carry's localWriterReceiptGrant + pendingWriterRow (dynamic import kept as carry had it);
    drop carry's executeRaw with ${suffix}.
  - link-queries.ts getAdjacencyBoosts: journal `{ callerReaders: true, callerRecord: true }` (b648600762 is a superset of
    carry 689c14564d).
  - confirming-reads.ts: union of the 4 hunks (h3 carry `writeMentionIndexStatus: 'readMentionIndexStatus'`);
    test/rust-owner-ipc-confirming-reads.test.ts OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED.size (52 vs 56) still had
    markers at rotation: run the test for the union count.
  - Others (both / union / one side): see log-m2.txt line by line.
- M2 not done at rotation: confirming-reads test count; module-size values; regenerate status.md
  (build-rust-engine-status.ts), index.js (generate-openclaw-context-engine-plugin.ts), adapter digests,
  structural-suites.tsv (classify-tests.ts), coverage.tsv (`coverage.ts --write`), _classification.json and
  rls-scope-inventory.json (GBRAIN_TEST_UPDATE_GOLDENS=1 on engine-sql-sql-text and postgres-rls-scope-inventory), or
  `bun run regen:all`; `git add -u`, marker check, typecheck, guard reruns, commit. Not run at all: the B probe on the
  merged tree, the full gate, the store cargo test (merged rust/ has carry changes, so rebuild the addon).

### k5 and -79 merge notes

- k5 vs part 8 base 3014436d18 (`git merge-tree --write-tree --name-only eb618840dd 3014436d18`, `evidence/k5/`): 25
  conflicts, the same list as 2fee37ea18 x 3014436d18 (diff empty). supersede-handlers.ts (base b0a556bb37, last part 8
  commit 925d97f200, already in journal), memory-mutation-reads.ts (base a1e6578f26, last part 8 commit 2b51a0f2dc,
  already in journal) and remote-floor.ts merge clean and take journal's blobs (01688d63d7, 02f7272454, bf64266934).
  adapter-digests.generated.ts and engine-raw-sql-baseline.tsv were already in the list: regenerate the digests from the
  merged tree; the supersede-handlers.ts ratchet row is 10 (trunk 10; base, part 8 and carry 11).
- Trunk 31dafce26a: remote-floor.ts is add/add with trunk 47193e6a01; take trunk's file (superset with matchFloorRecord).
  supersede-handlers.ts is already trunk's blob. memory-mutation-reads.ts conflicts (trunk 653afedb88): take trunk's
  file; it holds every journal member (with hasLiveFileBackedPage, readSourceLocalPath) plus readFactEntitySlug and
  factReadableUnder.
- Carry f20b460244 x journal eb618840dd: 31 conflicts, the same list as carry x 2fee37ea18 (diff empty); k5 adds none.
- (-79, carry handler EMBER-c1-160/-161) Carry f20b460244 merged with journal a0b3f66058 gives 28 conflicted files, not 27.
  The new file is test/fixtures/goldens/rls-scope-inventory.json. It is generated: regenerate it from the merged tree and
  never merge it by hand.
- (-79) Carry f20b460244 merged with journal 2fee37ea18 gives 31 conflicts. The 3 extra files:
  docs/designs/RUST_STORE_CRATE_BOUNDARIES.md (regenerate with --edges); src/core/engine-sql/trust-withdrawals.ts and
  src/core/rust-engine/store-members/trust-withdrawals.ts (hand merge, keep both sides' members, k4
  appendFactForgetReason). Recheck the conflict count against the current carry in the merged-tree run (rechecked at
  eb618840dd: 31).

- Keep both rethrowInterruptedLinkRead and rethrowEngineRefusal in link-extraction.ts.
- Part 8 init race d3fe63bece applies clean; journal does not edit the 3 init-race files. Part 8 fixes 92ae9966ba (Rust
  init exit-1) and 9265512f39 (Q2): journal builds neither and takes them from part 8.

### Part 8 (PR 11810 head 59b4707af9): `git merge-tree --write-tree ef8e1f9fa3 59b4707af9`

Merge base dfa5fca286, tree ac3241d896, rc 1, 15 conflicts (`evidence/merge-tree/mt-59b4707af9.txt`).

| File | Origin | Resolution |
|---|---|---|
| .github/workflows/rust-addon-required.yml | part 8 | Hand merge: keep journal's migration-v0-14/v0-28/extract-takes-fs-refused-write lanes and part 8's rust-embedding-install-column and rust-link-refresh-context lanes. |
| .gstack/pregate.json | master 713f10f739 | Take master's census entry (matches part 8 9bb2672004 golden); keep journal's keyword-visibility env.kv and migrate-embeddings db.url_with_password entries. |
| plugins/gbrain-context-engine/index.js | generated | `bun run build:openclaw-plugin` |
| scripts/engine-raw-sql-baseline.tsv | both | Journal's withdrawal row (13), master's writeback-audience row (2, #11372); rerun check:engine-raw-sql-ratchet. |
| scripts/structural-suites.tsv | generated | `bun scripts/classify-tests.ts` |
| src/commands/migrations/v0_28_0.ts | part 8 (H1-25) | Take C1's side; drop the RUST_FRESH_STEP_REASONS/rustFreshStepHeldHere import. HIDDEN: remove the auto-merged skip block at merged lines 113-117. |
| src/core/link-extraction.ts | master f61acb4125 | Hunk 1: master's structure, drop journal's duplicate `.catch(rethrowEngineRefusal)`. Hunk 2: keep both rethrow calls. |
| src/core/ops/get-page-projection.ts | part 8 | Keep nullUnlessCapabilityRefusal, drop rederiveHiddenSql, keep master's isUnfencedFrontmatterScalar import. |
| store-members/facts-trust-reads.ts | part 8 | Keep refuseMember and storeFloorPolicy plus part 8's checkPgIntegerList; drop checkPgIntegers. |
| store-members/part8-83.ts | part 8 | Import union with refuseUnmodelledLineage; keep journal's `matched` (4th arg `() => privatePagesFilterFragment('p')`) and policy override; add `await refuseUnmodelledLineage(brain, 'readSourcesNotReadable', policy);`. |
| src/shadow/adapter-digests.generated.ts | generated | `bun scripts/build-adapter-digests.ts` |
| src/shadow/evidence.ts | both | Keep journal's longer reports, add `resolveAliases (alias_norm, source_id, rank, slug)`. HIDDEN: test/swap-report-known-order-lines.test.ts BYTE_ORDER_LINE gains resolveAliases. |
| test/engine-parity/coverage.tsv | generated | `bun test/engine-parity/coverage.ts --write` |
| test/part7-exact21-caller-output-capture.test.ts | master | Take master's body (expireSuperseded returns boolean, blob c7f741d). HIDDEN: remove journal's auto-merged tail asserts on replacementReads and factReads. |
| test/pregate-allowlist-cache-keys.test.ts | both | Master's census describe at ORIGINAL+29+1+9+8; journal's describe becomes 2 pins with FIRST shifted by 1; total ORIGINAL+29+1+9+8+3. |

H1-25 holds: v0_14_0.ts merges clean; delete `'0.28.0:backfill': 'no_pages_to_backfill'` from rust-fresh-skip.ts:33 and
its doc lines 15-17; test/rust-init-fresh-migrations.test.ts:98 drops the key and asserts backfill `complete` with
"extract-takes scanned 0 pages; 0 had fenced takes; upserted 0 rows".
H1-27 holds for the merge itself: setup-migrations.ts and apply-migrations.ts are part-8-only (92ae9966ba, 9265512f39) and
take clean. NOT VERIFIED: journal's apply-migrations-orchestration-lock-rust and apply-migrations-rust-smoke-stop tests
against part 8's 0.53.0 deferral. Journal against master alone: 21 conflicts.

### Carry (vorflux/c1-carry 77f3f54510): `git merge-tree --write-tree ef8e1f9fa3 77f3f54510`

Base 2cebffe002, tree d2f6ee34ef, rc 1, 21 conflicts (`evidence/merge-tree/mt-77f3f54510.txt`). All come from carry's own
commits (only LW-1 merges since the base).

- Regenerate: internal/docs/designs/rust-engine/status.md (`bun scripts/build-rust-engine-status.ts`), index.js
  (`bun run build:openclaw-plugin`), adapter-digests (`bun scripts/build-adapter-digests.ts`), coverage.tsv
  (`bun test/engine-parity/coverage.ts --write`), test/fixtures/goldens/sql-text/_classification.json (union the labels,
  then `bun run regen:all --goldens`).
- Union: rust/docs/store/journal.md, engine-members/persistence.ts, persistence/administration.ts, both facade-members.ts,
  rust-engine/member-access.ts, store-members/index.ts, store-members/housekeeping.ts, test/engine-parity/coverage.ts,
  test/engine-surface-coverage.test.ts, test/postgres-unit-arms.txt (byte-sorted).
- scripts/engine-raw-sql-baseline.tsv: counts from the merged tree
  (`GBRAIN_GUARD_ROOT=<merged tree> bun scripts/check-engine-raw-sql-ratchet.ts --print`,
  `evidence/merge-tree/carry-rawsql-print.txt`): withdrawal.ts 11, administration.ts 5; drop the rows for
  housekeeping-turn.ts, identity.ts, fence-append.ts and fence-guard.ts (merged count 0). Other rows match.
- src/shadow/write-map.ts: keep journal's 4 session-state UNMAPPED entries and comment (upsertSessionState,
  writeCheckpointManifest, ageOutSessionState, capSessionStatePerClient). Carry's side of the hunk is empty.
- owner-ipc/confirming-reads.ts: OWNER_IPC_LOCAL_ONLY_READS = journal's localWriterReceiptGrant, listLinkEndpointPages,
  readLiveSlugAliases plus carry's Cut 8.1 list. The 339/341 hunks: union (journal's 9 reads, carry's
  listPendingSegmentedProjections and selectProjectionWindowJobs).
- test/rust-owner-ipc-confirming-reads.test.ts: OWNER_IPC_OPERATOR_CONFIRMATION_REQUIRED union is 56; expect `toBe(56)`.
- src/core/ops/persistence.ts: `const stored = await ctx.engine.localWriterReceiptGrant(principal.id, { lock }); const row =
  stored ?? pendingWriterRow(ctx.engine, principal.id);` with LW-1's comment and the pendingWriterRow import from
  '../persistence/identity.ts'; drop carry's raw executeRaw (localWriterReceiptGrant answers undefined with no row).

### Carry (vorflux/c1-carry 6271f53624), 10a: `git merge-tree --write-tree 2b12ee3fc5 6271f53624`

Tree c2b8afdc20, rc 1, base 2cebffe002. Delta against the 21-conflict run on 77f3f54510: none in the file list or the
conflict kinds (the same 21 files). Hunk counts change in 2 generated files only: adapter-digests.generated.ts 8 -> 9,
coverage.tsv 12 -> 15; both regenerate. held-reads.ts and engine-sql/persistence-journal.ts merge to journal's text;
the merged baselines carry no held-reads.ts raw-SQL or swallowed-catch row; sync-hold-store.ts auto-merges with both
members. Carry moved on to 3151f916ec after this ask; the same command there also gives the same 21 files
(`evidence/merge-tree/mt-6271f53624.txt`, `mt-3151f916ec.txt`).

## Carry items and journal test changes

- 0d9 (deleteSourceRow): when it lands, the 'vault' row pin in c1-owner-only-links.test.ts changes (removal succeeds on
  Rust) and the owner-only check still answers yes.
- 0d10 (coalesceOnIdempotencyKey, jobs.ts:276-277 fallback): if it works on Rust, facts.extraction_enabled=false can leave
  the links cases.
- Carry's 3 embed reads: readSegmentedEmbedPage, readPageIndexingState, readPageEmbeddingBudget.
- Merged-tree check, STRICT (-70): on a one-person Rust brain, a no-choice folder add must federate and print exactly
  what SQL prints. Printing the source_not_in_default_search notice is a FAIL and a named difference to fix, not a pass.
  Also run a no-choice apple-contacts add and compare the stored row and the output to SQL.
- Merged-tree check (carry relay EMBER-c1-123, carry 2af1efc918): carry infers the c1-owner-only-links.test.ts
  sources-remove pin becomes `after: { present: true, rows: [] }` after the carry+journal merge. Not edited on journal;
  check it in the merged-tree run.
- Step 10b B hand merge with carry (`git merge-tree --write-tree --name-only 0b5f8f3dcb-tree b254b26508`, carry
  4f8b5e6578 is an ancestor): the conflict file list is the same as for journal head feeeade66c (21 files); B adds no
  conflict. store-members/facts-trust.ts auto-merges: carry keeps its line-2 import (`privateFactSources`) and its
  matchSavedFacts rewrite with grantWidensSources; journal keeps its two new imports (fact-pool.ts poolArgs,
  grantedPrivateFactSql) and the listFactsForRelevance, readEntityNewestFacts and countUncomparableFacts bodies. Note for
  the merged-tree run: the two sides refuse a widened world-only caller by different tests. Carry's matchSavedFacts
  refuses only when the grant names a scanned source; journal's readEntityNewestFacts refuses on any grant
  (`grantedPrivateFactSql('f') !== 'FALSE'`, as trunk) and poolArgs on any widening. Journal's test is the stricter one,
  so no row leaks; a later port of trunk storeVisibility can align them. fact-pool.ts and pool-pairs.ts merge to
  journal's text (`evidence/s10b-b/merge/`).
- test/engine-parity/c1-carry-world-slot-rows.test.ts is shared with carry (last carry change 020dc68f93, already in
  carry; carry has no diff since). Step 10b A replaced its last case on journal, so the merge should take journal's side
  cleanly; confirm in the merged-tree run.
- CARRY RELAY (-73) for the merged-tree run: carry 3c(a) readPageIndexingState is served (carry 72c251d68d); carry 3d
  readPageEmbeddingBudget with members/content.ts:113 'pages' -> 'embeddings' (carry 61aaa0029c); carry handoff
  591c14b9c2.
- -73 C: carry owns write-gate-store.ts:85, page-body/projection.ts:235, readPageTrustRows (stamp.ts) and mcp-usage.ts:138
  readClientOpUsage. The merged-tree run rechecks tag, put, get and init.
- 10k: the merged-tree run checks CLI remember and CLI forget (expire, forget again, unknown id, remember again).

## B1 source-line count (step 9 item 3)

Command: `git diff --numstat A B -- src ':(exclude,glob)src/**/*.test.ts' ':(exclude,glob)src/**/fixtures/**'
':(exclude,glob)src/**/*.generated.ts'` (generated counted apart; rust: `':(glob)rust/crates/*/src/**'`). Bases:
merge-base(journal, origin/master a7a35448b5) = 1e6fb5f1df; chain 1e6fb5f1df -> dfa5fca286 (part 8 base) -> 2cebffe002
(carry base) -> journal. Detail: `evidence/b1/`.

| Range | src (no tests, fixtures, generated) | generated | rust src | scripts |
|---|---|---|---|---|
| journal vs master (1e6fb5f1df..ef8e1f9fa3) | 683 files, +21596 -6208, net +15388 | +112 | 104 files, net +8234 | net -293 |
| inherited part 8 (1e6fb5f1df..dfa5fca286) | 506 files, net +11385 | +80 | net +7805 | net -258 |
| C1 beyond part 8 (dfa5fca286..ef8e1f9fa3) | 249 files, +5574 -1571, net +4003 | +32 | 15 files, net +429 | net -35 |

Inside the last row: journal-own commits (131) net +2132 src, +429 rust (earlier lanes; lane 14 changed no rust); carry
commits merged into journal (138) net +1924 src. Caveats: rust counts include inline `#[cfg(test)]` modules; per-commit
sums (4056) differ from the tree net (4003) by merge resolutions; the total vs master is above the ~15K B1 bound before
rust, and part 8 accounts for +11385 of it.

B1 reading: C1's own count is +4,003 source lines (journal-own +2,132, carry merged into journal +1,924) plus +429 rust;
the other +11,385 is inherited from part 8.

Part 8 closed for bake-off, inherited base unchanged: +11,385 inherited part 8 source lines (PR 11810 closed without merge,
bake-off GBRA-108; the part 7b hold ends Dec 19 7:49 PM PST). 10a adds 9 files, +92 -27, net +65 to journal-own, no rust (`git diff --numstat ef8e1f9fa3 2b12ee3fc5 -- src
':(exclude,glob)src/**/*.test.ts' ':(exclude,glob)src/**/fixtures/**' ':(exclude,glob)src/**/*.generated.ts'`; see
"Step 10a").

## Rust stops on the C1 path (step 9 item 5)

Probe: `O=<dir> [W=<worktree>] [ADDON=<addon>] bash evidence/runners/c1-probe.sh` (fresh HOME, `init --rust
--no-embedding`, import 3 placeholder notes, CLI search/query/get/remember/recall/recall --question, MCP stdio search,
query, get_page, remember, recall entity, recall question, put_page). The probe worktree patched opError to log each
engine_capability_missing; that patch was scratch only.

Journal ef8e1f9fa3 (addon d938fc48): init 0, import 0, search 1, query 1, get 1, remember 1, recall 0, recall-question 1.

| Stop | Reached from | Owner |
|---|---|---|
| readPageTrustRows (members/pages.ts:91, refuse rust-engine.ts:913) | eligibility/stamp.ts:47 <- ops/search.ts:236, get-page-projection.ts:230, ops/facts.ts:570; kills search, query, get, recall --question | carry (15be033add, c46a8b625a) |
| withdrawal.ts:222 executeRaw | import-file.ts:471; remember fails in preparation | carry (listFactWithdrawalDates) |
| page-body/projection.ts:235 executeRaw | persistence/consumer.ts:122 (background, swallowed) | carry D-3 |
| mcp-usage.ts:138 executeRaw | writeback-audience.ts:79 <- init-first-run.ts:324 (swallowed) | carry (readClientOpUsageRows) |
| getUnverifiedExtractionPageIds, getContentFlagsByPageIds refuse (private-provenance.ts:562) | MCP search; 10b A': for a widened caller the refusal now reaches the caller (hybrid.ts:149/190 rethrow); anonymous and reader-identity callers are served since 10b C | master-origin (#9730); journal 10b C, A' |
| listFactsForRelevance refuses (facts-trust.ts:18) | MCP recall --question fails | master-origin (#11311), UNASSIGNED |
| listPoolUnbackedKeys refuses (pool-pairs.ts:19) | MCP put_page (swallowed; put_page succeeds) | master-origin (#11311), UNASSIGNED |
| Stop 17 (-70): on journal Rust every unmanaged `sources add` (folder, git, apple-contacts) stops at sources-ops.ts:559, the pre-flight collision read through executeRaw (engine_capability_missing); nothing is written. Carry's sources-add-api.ts serves it. | `gbrain sources add` (`evidence/s10e/probe.txt`, `evidence/s10e/cli-rust/`) | carry (sources-add-api.ts) |
| 10a CLEARED at engine level: held-reads.ts:82 readHeldPages and :201 stampHeldHits executeRaw | ops/pages.ts:218 get/get_page (`.catch(() => null)`) and search stamps (caught, couldAffect null); reachable once carry's readPageTrustRows lands | JOURNAL family (trunk 'persistence_journal'); step 9 DECISION |

Carry 77f3f54510 (carry addon built from it): init, import, search, query, get, recall, recall-question 0; remember 1;
MCP remember, put_page, recall-question isError. Its journal.ts:249/257, page-state/transactions.ts:475,
session-state.ts:389, backup/coverage.ts:158 and notifier store.ts:187 / resident.ts:70 stops are all cleared on journal
(e22559f382, 1ee430f7c5, step 4, 7768bb004f), so the trial merge clears them. held-reads.ts:82 shows on carry because get
gets past readPageTrustRows there.

Held-read pair detail: trunk 31dafce26a serves readHeldPageRows and readHeldHitRows (engine-sql/persistence-journal.ts:155
and the HELD_HIT_ROWS_SQL block; store-members/sync-hold-store.ts:177 over listOpCheckpointRows + readPageRevisions, and
the native readHeldHitRows). Journal, carry, part 8 and origin/master have neither member; journal's bounded-reads.ts:102
already names readHeldPageRows. The journal addon d938fc48 exposes Brain.readHeldHitRows, readPageRevisions and
listOpCheckpointRows, so the port is TS only. Trunk's SQL adds COLLATE "C" to ORDER BY h.fingerprint; journal's current
text has none.

## Step 10a

Red (condition 1, at ef8e1f9fa3): the red parity variant passed on PGLite and Postgres; the Rust arm failed with
`executeRaw: typed refusal ... (it needs the raw_sql capability)`. Non-strict probe: PGLite/Postgres pages 3, page a mark
`{held_since: :01, revision: true}`, couldAffect 4; Rust readHeldPages threw engine_capability_missing, pages 0, both
marks null, couldAffect null (`evidence/s10a/red.txt`, `red-probe.txt`).

Green: c1-held-pages.test.ts 3 pass / 0 fail on PGLite, Postgres and Rust (Rust 1 equal to PGLite, 0 refused, 0
diverged). Revert-red (old held-reads.ts): 1 pass / 2 fail. Adapter-red (Rust store members removed): 1 pass / 2 fail,
`readHeldPageRows: typed refusal`. A direct readHeldHitRows row check was added to the case after these runs, so the
census sees the member called; the gate ran with it.

Byte identity (`evidence/s10a/bytes.txt`): HELD_PAGES_SQL equals the old runtime string (sha256 e55dd19c..., 401 bytes);
HELD_HIT_ROWS_SQL equals the old string after template expansion (sha256 81f92cb3..., 1027 bytes); same parameters.

Per-symbol diff against trunk 31dafce26a (`evidence/s10a/symdiff.txt`): identical readHeldPages, stampHeldHits, the
held-reads imports, both engine-members declarations, both Rust store members, both PGLite and both Postgres members.
Differs: Exec keeps readLastFinishedJobAt; both SQL texts lack COLLATE "C". held-read-signals.test.ts takes the trunk
diff except that countHoldReads shadows only readHeldPageRows and readHeldHitRows (on journal the SQL engines run
readHeldCoverageRows through their own executeRaw, so the trunk shadow counted it twice).

Generated (generator): coverage.tsv (`bun test/engine-parity/coverage.ts --write`); rust-engine status.md
(`bun run build:rust-engine-status`); adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`);
sql-text/_classification.json, exports/runtime.json, exports/types.json, rls-scope-inventory.json
(`GBRAIN_TEST_UPDATE_GOLDENS=1 bun test <its test>`; every added line is in trunk). Baselines by hand: raw-SQL row for
held-reads.ts deleted (2 -> 0), its stampHeldHits swallowed-refusal row deleted (1 -> 0), postgres-engine.ts ceiling
3922 -> 3924. Plugin index.js unchanged.

Named gaps: production writeGitHold is still raw SQL on journal, so no production Rust path writes a hold; Rust get_page
still stops earlier at readPageTrustRows (carry), so the case runs at engine level; the Rust hold order is by listRows,
the SQL order is by the database collation (no COLLATE).

## Step 10a'

Case: c1-held-pages.test.ts 'two holds on one page whose paths sort differently by collation: Rust and PGLite keep byte
order'. Page notes/mixed, hold notes/a.md (held_at :02) written first, then notes/B.md (held_at :01). Byte order puts
notes/B.md first (0x42 < 0x61); en_US puts notes/a.md first. Byte-order answer: page path notes/B.md, since :01, hit
paths [notes/B.md, notes/a.md]. The Postgres arm reads datcollate, the fingerprint column collation and `$1::text <
$2::text`; on a non-C order it expects the collation answer (notes/a.md, :02, [notes/a.md, notes/B.md]) and returns the
byte-order answer for the cross-arm compare. Rust tally: compared 2.

Collation result (`evidence/s10a2/arm1.txt`): this machine's databases are datcollate=en_US.utf8 (provider c), the
fingerprint column uses the database default, and notes/a.md sorts first: the non-C branch ran. 4 pass / 0 fail on 3
arms; pglite 2 served, postgres 2 served, rust 2 equal to PGLite.

Swap line (test first, `swap-red.txt` then `swap-green.txt`): BYTE_ORDER_LINE and KNOWN_COLLATION_ORDER_REPORT end
"readHeldPageRows and readHeldHitRows (hold source id, incarnation, path; the first hold names a page)." The swap tests
(swap-report-known-order-lines, part7-unfenced-facts-collation-report, shadow-evidence) give 50 pass / 0 fail. A new
engine-swap.md bullet and a changelog sentence describe the user-visible difference.

Generated (generator): test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Adapter digest
unchanged (e35c9bc7...). Targeted run: 88 files, 1626 pass / 5 fail, the same 5 known failures by name.
check-jsonb-pattern and check-jsonb-params clean.

## Step 10d

Docs: rust/README.md "Named limits" gets one bullet after readHeldCoverageRows: readHeldPageRows and readHeldHitRows list
holds by source, incarnation, then path, so when two held files name one page, Rust picks the first by byte order and a
non-C Postgres by its own order (`notes/B.md`/`notes/a.md`: non-C Postgres shows `notes/a.md`'s hold time, Rust
`notes/B.md`'s) until the SQL reads sort the path with COLLATE "C". The changelog agent note (OWED) now says to remove that
bullet at the trunk landing and that it is the branch's only rust/ change. No test pins the rust/README text.

Runner rc fix: run-gate.py and run-list.py always exited 0; they now end with `sys.exit(1 if bad else 0)`. run-gate.py
takes `GATE_FILES_JSON` to override gate-files.json. New `receipt-check.sh <outdir>` fails, naming each problem, on a
non-zero step rc, a missing FILES line, a non-empty NONZERO list, a missing `'fail': 0,`, a guards fail sum above 0 or no
guards pass line, or start_tree != end_tree; otherwise it prints "receipt: clean". full-j13.sh takes `EXTRAS`, writes
`receipt-check.txt`, appends `overall rc=N` to rc.txt and exits non-zero. Checked on old receipts: s10a2
gate-1-stale-coverage gives rc 1 and names 4 problems; s10a2 gate gives rc 0.

Demo (`evidence/s10d/inject.txt`): `GATE_FILES_JSON=gate-files-empty.json EXTRAS=extras-inject.txt` with an injected
failing test test/zz-10d-inject.test.ts (removed after the run): gate rc=1, every other step 0, overall rc=1, runner
rc=1, receipt names the non-zero step, the NONZERO file and the fail total; FILES 20, 126 pass / 1 fail.

Lesson: before 10d, read the receipt (FILES/NONZERO/guards lines and the trees), never rc.txt alone: rc.txt said "gate
rc=0" on the 10a' red run. From 10d on, `overall rc` and `receipt-check.txt` carry it; still read both.

Gate: see "Gate". Digest unchanged (e35c9bc7...). check-jsonb-pattern and check-jsonb-params clean. No targeted run
(docs-only step).

## Step 10b probes (no commit; fresh `init --rust` brain at 0b5be4633c)

Setup imports people/alice-example, concepts/widget-co, concepts/ranking-notes (content_flag unsafe_instructions) and
stubs/ranking-stub (auto-extracted, unverified). Probe worktree logs each engine_capability_missing with its stack
(`evidence/s10b/`: probe.sh, mcp.ts, run1-head/, run2-scratch-fixes/, scratch-fixes.diff).

| Probe | Result | Reaches |
|---|---|---|
| `remember "Alice prefers green tea" --entity people/alice-example ... --json`, then the same with `--entity concepts/widget-co` | both rc=1 `{"code":"unavailable",...,"write_error":"storage_error"}`; first refusal executeRaw at facts/withdrawal.ts:222 withdrawalDates (import-file.ts:471) | none: stops before A; A tested at engine level |
| MCP remember (unbound stdio) | same storage_error; first refusal executeRaw at page-body/projection.ts:235 (carry) | none |
| MCP recall `{question:"what does alice prefer"}` | isError `unavailable`, reason facts_read_failed, listFactsForRelevance refused | B (facts-trust.ts:18); A (pool-pairs.ts:19) in the bound run |
| MCP search `{query:"ranking"}` | marker reads refuse at private-provenance.ts:562 via page-ops.ts:53 ("member pages, grants or lineage widen the policy"); listPoolUnbackedKeys refuses; then search fails at eligibility/stamp.ts:47 readPageTrustRows (carry stop) | C and A; C tested at engine level |
| `access member add m1`, `search --as m1` | executeRaw at access/members.ts:124 getMember | widened callers cannot be built through the CLI on Rust; built at engine level |
| Scratch run with all three fixes | C, A and B refusals gone; recall stops at stamp.ts:81 and search at ops/search.ts:236 (readPageTrustRows); remember unchanged | next stop is carry's |

## Step 10b C

Code: src/core/rust-engine/store-members/page-ops.ts readScope passes `{ callerReaders: true }` to storePagePolicy, as
trunk 31dafce26a page-ops.ts:68 does. Generated: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`)
and test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Test:
test/engine-parity/c1-caller-marker-reads.test.ts (7 cases; added to test/postgres-unit-arms.txt).

| Case | SQL arms | Rust |
|---|---|---|
| Anonymous remote caller, 3 marker reads | notes/open only | same as PGLite |
| Reader identity `member:alice-example` | notes/open, notes/readers | same as PGLite |
| Search stamps under the anonymous caller | notes/open flagged, unverified | same as PGLite |
| Folder-rules caller | no notes/private | refuses: "excludePrivate for a caller whose member pages, grants or lineage widen the policy" |
| Lineage caller | no notes/private | refuses: the same message |
| Seeded copy, unrestricted and restricted reader | n/a | refuses folder_rules_unseeded: "excludePrivate for a caller on a restricted brain: the store holds no folder rules"; no store read but storedSeedId and ownerOnlyMarkState |

The two Rust refusal messages: (1) "excludePrivate for a caller whose member pages, grants or lineage widen the policy"
(engine_capability_missing, private-provenance.ts:193) is the loud widened-caller refusal the condition asks for; (2)
"excludePrivate for a caller on a restricted brain: the store holds no folder rules" (folder_rules_unseeded,
private-provenance.ts:171) is the seeded-copy refusal (`evidence/s10b-c/refusal-messages.txt`).

Seam: access/members.ts:124 getMember (raw SQL) is a NAMED GAP (owner multi-user); `access member` is not a C1 verb, so
the widened callers are built at engine level through withCallerAccess (named in the test header). CLI remember stops at
withdrawal.ts:222 (carry R7), MCP remember at page-body/projection.ts:235 (carry), MCP search and recall at
readPageTrustRows (stamp.ts:47/:81, ops/search.ts:236, carry): the end-to-end proof comes in the merged-tree run after
carry lands those reads.

## Step 10b A

Code: src/core/rust-engine/store-members/pool-pairs.ts poolArgs drops `if (member !== 'listSlotRows') refuseMember(member,
'world-only policy not yet ported in this slice')` and keeps the check that refuses a widened visibility ("visibility
widened by member pages or grants"). Generated: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`)
and test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Test:
test/engine-parity/c1-world-pool-reads.test.ts (3 cases; added to test/postgres-unit-arms.txt).

| Case | SQL arms | Rust |
|---|---|---|
| Anonymous remote caller, 5 pool members | world rows of the default source only | same as PGLite |
| Member-page caller | widened rows | refuses: "visibility widened by member pages or grants" |
| Private-facts-grant caller | widened rows | refuses: the same message |

Hand check 2 (-61): the deleted case in c1-carry-world-slot-rows.test.ts was replaced at the same spot by a served case.
Old: `parityTest('world slot change does not enable sibling world pools', ...)`, Rust arm
`expect(error).toMatchObject({ code: 'engine_capability_missing', reason: 'facts' })` then
`throw new Error('Rust must refuse sibling pool')`. New: `parityTest('world slot change and sibling world pools serve a
world-only save', ...)`, every arm `expect(seen).toEqual({ pairs: [`default:${ENTITY}`], rows: ['default:Alice Example
works at Open Example.'] })` under an anonymous stdio caller with strict reads. Under MA1 the new case fails on Rust.

Callers on journal: fact-relevance.ts:638 poolUnbackedKeys and :435 readUnslottedTransitionRows. listPoolEntityPairs,
listPooledFactRows and listCallOffCueFacts have no production caller on journal.

## Step 10b A'

Code: src/core/search/hybrid.ts stampContentFlags and stampUnverifiedExtractions: `catch {}` becomes `catch (err) {
rethrowCapabilityRefusal(err); ...}` (only capability refusals; not rethrowEngineRefusal). page-ops.ts:45 comment and the
changelog fragment updated. Generated: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`)
and test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Test:
test/engine-parity/c1-caller-marker-reads.test.ts gains 5 cases (12 total; Rust arm 5 equal to PGLite, 5 typed
refusals). Red before the fix: 3 intended Rust cases failed (`evidence/s10b-a2/red/marker-reads-red.txt`).

| Case | SQL arms | Rust |
|---|---|---|
| Search, anonymous remote caller | default:notes/open flag=unsafe_instructions unverified=true | same |
| Search, reader identity member:alice-example | the same | same |
| Search, folder-rules caller | the same | refuses engine_capability_missing: "excludePrivate for a caller whose member pages, grants or lineage widen the policy" |
| stampContentFlags, folder-rules caller | served | the same refusal (getContentFlagsByPageIds) |
| stampUnverifiedExtractions, folder-rules caller | served | the same refusal (getUnverifiedExtractionPageIds) |

S0 (before code, `evidence/s10b-a2/s0-probe3.txt`): on a native Rust store, hybridSearch for an anonymous and a member
caller served both stamps with the same marks as PGLite and Postgres, so the rethrow cannot turn a served search into a
refusal. On a seeded copy every caller already refused at searchKeyword (folder_rules_unseeded) before the stamps. MCP
search and query on Rust stop at readPageTrustRows on both stores (carry).

Existing search parity: 109 search-related files ran on the fixed tree with no expectation change (1344 pass / 0 fail /
3 skip; `evidence/s10b-a2/searchrun.txt`).

Catches left unchanged, one reason each:

| Site | Reason |
|---|---|
| ops/search.ts:433 held `.catch(() => ({ coverage: [], couldAffect: 0 }))` | A Rust owner-IPC client refused readHeldCoverageRows for every remote caller; a rethrow failed every such brain_search (gate run 1). Step 10g' serves that read over owner IPC; the catch itself is unchanged. Named limit 14 (a). |
| held-reads.ts inner readHeldHitRows catch | Returns couldAffect null (unknown, not 0); its only refusal (coveragePatternWord) cannot fire, because coverageRelevance builds only whole-word escaped patterns. |
| readHeldCoverage in stampHeldHits | Not wrapped; a refusal reaches :433. |
| rank.ts:198/:857/:1083, keyword-only.ts:83/:285/:359/:427, recall-collapse.ts:100, ops/search.ts:254/:255 | Await the stamps with no outer catch; rank.ts:857 is in Promise.all with no try. |
| facts.ts | Imports stampContentFlags but does not call it. |
| ops/search.ts:236-237 `pageTrust.catch(() => {})` | Only marks the rejection handled; stampPageTrust awaits it later. |
| graph-signals.ts:349 | Out of scope then: new gap, Named limit 14 (b). FIXED at b648600762 (step 10f). |

## Step 10b B

Code: store-members/facts-trust.ts listFactsForRelevance and countUncomparableFacts build their pool with poolArgs (the
world-only rule, the privacy policy and the filters the pool reads send) instead of refusing a world-only scope;
readEntityNewestFacts serves a remote caller with privateFactFilterForReader and worldOnly, and refuses one whose
private-facts grant widens the visibility, as trunk. poolArgs moves from pool-pairs.ts to the new
store-members/fact-pool.ts (trunk's file name), because an export from pool-pairs.ts became a store member (gate run 1).
Generated: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`) and
test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Test:
test/engine-parity/c1-world-fact-reads.test.ts (2 cases; added to test/postgres-unit-arms.txt in sorted order before
c1-world-pool-reads).

| Case | SQL arms | Rust |
|---|---|---|
| Anonymous remote caller: keyword and entity arms, uncomparable count, entity newest; empty source list counts nothing | world rows of the default source only | same as PGLite |
| Private-facts-grant caller | widened rows | refuses: "visibility widened by member pages or grants" (pool reads), "visibility widened by a private-facts grant" (readEntityNewestFacts) |

Correction to the test header (fixed at 543c096846, comment only): on journal, fact-relevance.ts:379
countUncomparableFacts and question-recall.ts:254 run their own raw SQL; the engine member has no production caller on
journal yet. listFactsForRelevance is called at fact-relevance.ts:316 and :348.

Next stops after B (not built; lead rules the owner):

| Stop | Where | Owner |
|---|---|---|
| poolEntityPairs executeRaw | search/fact-relevance.ts:730/:732 <- facts/question-recall.ts:239 | UNASSIGNED; trunk calls engine.listPoolEntityPairs (A served it) |
| readPooledFacts executeRaw | search/fact-relevance.ts:369/:371 | UNASSIGNED; trunk calls engine.listPooledFactRows (A served it) |
| countUncomparableFacts raw SQL | search/fact-relevance.ts:379 <- question-recall.ts:254 | UNASSIGNED; trunk calls engine.countUncomparableFacts (B served it) |
| factsEmbeddingColumn executeRaw | search/fact-relevance.ts:218 | UNASSIGNED |
| exactRows executeRaw | facts/cross-entity-duplicate.ts:184 | carry (b254b26508 rewrites this file) |

Stops: journal head: CLI remember stops at withdrawal.ts:222 (carry R7), MCP remember at page-body/projection.ts:235
(carry), MCP search and recall at readPageTrustRows (stamp.ts:47/:81, ops/search.ts:236); merged tree (carry r15, carry
b254b26508 + journal eb0547be88): remember, search, recall and get exit 0 with V2/V3 silent, and the only refusals left
are carry V1a/V1b. access/members.ts:124 getMember is a NAMED GAP (widened callers are built at engine level through
withCallerAccess). The end-to-end proof comes in the merged-tree run after carry lands those reads.

## Step 10b B conditions

Commit 543c096846 (test only; no src change, adapter digest unchanged). test/engine-parity/c1-world-fact-reads.test.ts
gets a third case, "an empty source list reads no relevance facts on every arm": the keyword arm ('cancelled') and the
entity arm, `sourceIds: []`, for a local read and for an anonymous stdio record; non-vacuous because the local read with
no `sourceIds` returns rows. Generated: test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`;
listFactsForRelevance 8 -> 9, insertFacts 103 -> 104). The header now says countUncomparableFacts and
readEntityNewestFacts have no production caller on journal (fact-relevance.ts:379 and question-recall.ts:254 count with
their own raw SQL; search/entity-facts.ts is not on this branch).

The case is a PIN, not a regression (-64 ruling): Rust already answered no rows before B. The member returns early for
an empty list (facts-trust.ts:16, since #11311 e36cf723f5), and the pre-B poolArgs already tested `Array.isArray`. Red
run at feeeade66c: the new case passes, the 2 older cases fail (`evidence/s10b-bc/red-feeeade66c.txt`). The earlier
"side effect" paragraph and its PR-body item were wrong and are removed.

Mutants (`evidence/s10b-bc/mutants/`): MB5 (poolArgs reads `scope.sourceIds?.length` only) survives, because the early
return runs first. MB6 (early return dropped plus a default-source fallback in poolArgs) is KILLED (2 / 1). MB7 (early
return dropped only) SURVIVES, because the store reads nothing for an empty list; the lead accepts this named survivor.

## Step 10f

Commit b648600762. Code: store-members/link-queries.ts getAdjacencyBoosts calls
`rankingScope(brain, 'getAdjacencyBoosts', opts, CALLER_RECORD)`, as getBacklinkCounts does (the counts are keyed by the
asked ids only, both link ends under the caller's page policy). Before, it passed no caller tier, so Rust refused every
remote caller record ("getAdjacencyBoosts (excludePrivate for a caller whose member pages, grants or lineage widen the
policy)"), and graph-signals.ts failed open (meta.errored, failureWriter.log): remote Rust search lost the boost with no
error. Measured before: PGLite and Postgres zeta-hub 0.323226 adj=2, Rust 0.307834 with no adjacency.
search/graph-signals.ts: the adjacency catch now calls rethrowCapabilityRefusal before the fail-open log, so a named
refusal ends the search; any other failure still fails open. getAdjacencyBoosts and getBacklinkCounts are both in
OWNER_IPC_REMOTE_READS (owner-ipc/routes.ts:66), so the rethrow does not break owner-IPC search
(rust-owner-ipc-remote-mark-tools 10/0, remote-scope 6/0, remote 12/0).
Generated: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`) and
test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`). Test:
test/engine-parity/c1-caller-adjacency-boosts.test.ts (5 cases; added to test/postgres-unit-arms.txt in sorted order
before c1-caller-marker-reads). c1-caller-marker-reads.test.ts header now points to the new test for the boost.

Fixture: people/alpha-hub and people/zeta-hub ('zephyr quartz ledger.'); notes/link-a, link-b -> zeta-hub;
notes/far-a, far-b, kept-alice (readable_by alice) and secret (private) -> alpha-hub (mentions_of). The widened cases
add source 'ruledadj' with a folder rule on notes/.

| Case | SQL arms | Rust |
|---|---|---|
| getAdjacencyBoosts: unfiltered, stdio record, member (alice) | alpha-hub=4 / =2 / =3, zeta-hub=2 | same as PGLite |
| hybridSearch 'zephyr' (excludePrivate, graph_signals on): local, stdio record, member | pinned slug, score, adj | same as PGLite (stdio: zeta-hub 0.323226 adj=2) |
| applyGraphSignals, folder-rules caller | zeta-hub adj=2, the rest adj=- | same as PGLite |
| applyGraphSignals, lineage caller | stamps as above | refuses: engine_capability_missing, "widen" |
| Rust arm tally | | compared 3, refused 1, diverged 0 |

Finding: CALLER_RECORD serves a folder-rules caller on a native store; only a lineage reader refuses.
Honest note: hybridSearch already refused a lineage caller at its backlink stage (same tiers, rethrow at hybrid.ts:588).
The graph-signals rethrow pins graph signals on their own and is not a new user-visible change; the changelog does not
claim it. Quirk, not fixed: a direct engine.getAdjacencyBoosts call with an `enabled` option key refuses on Rust
("getAdjacencyBoosts (option enabled)"); production (hybrid.ts) passes `{ excludePrivate }` only, and the test uses
the same adjacencyFn.

Evidence: `evidence/s10f/` (green.txt 5 / 0; red-0b5f8f3dcb.txt 0 / 5; search-units.txt 82 / 0 on PGLite; fix.diff;
.ts files renamed .ts.txt).

Stops: journal head: CLI remember stops at withdrawal.ts:222 (carry R7), MCP remember at page-body/projection.ts:235
(carry), MCP search and recall at readPageTrustRows (stamp.ts:47/:81, ops/search.ts:236); merged tree (carry r15, carry
b254b26508 + journal eb0547be88): remember, search, recall and get exit 0 with V2/V3 silent, and the only refusals left
are carry V1a/V1b. access/members.ts:124 getMember is a NAMED GAP (widened callers are built at engine level through
withCallerAccess). The end-to-end proof comes in the merged-tree run after carry lands those reads.

## Step 10f input-end case

Commit 50097a0d68, test only (c1-caller-adjacency-boosts.test.ts + coverage.tsv from `bun test/engine-parity/coverage.ts
--write`). Fixture: hubs people/hub-open, people/hub-private (visibility private), people/hub-kept (readable_by
member:alice-example) in default, and people/hub-other in source otheradj; each hub has two open default pages linking
to it. Every hub id is an input.

| Caller | Answer, every arm |
|---|---|
| unfiltered | otheradj:hub-other=2, hub-kept=2, hub-open=2, hub-private=2 |
| stdio record | otheradj:hub-other=2, hub-open=2 |
| alice-example | otheradj:hub-other=2, hub-kept=2, hub-open=2 |
| bob-example | otheradj:hub-other=2, hub-open=2 |
| stdio, sourceIds ['default'] | hub-open=2 |

PIN: Rust and SQL already gave no entry for an unreadable input page, so no STOP was needed. Rust arm tally: compared 4,
refused 1, diverged 0. MT1 KILLED (see Mutant record). Other-source answer: see Named gaps. Evidence `evidence/s10f2/`.

## Step 10g'

Commit cfb351690d. owner-ipc/routes.ts adds readHeldCoverageRows to OWNER_IPC_REMOTE_READS; owner-ipc/confirming-reads.ts
drops it from OWNER_IPC_LOCAL_ONLY_READS. readHeldPageRows and readHeldHitRows stay local-only. New test
test/rust-owner-ipc-held-coverage.test.ts (PGLite-backed owner IPC, not in postgres-unit-arms): (1) a no-hit search on
the client equals the engine (held_files, coverage and notice); (2) with hits, the same held files, couldAffect null,
and the only held read that crossed the socket is readHeldCoverageRows; (3) the readPageTrustRows carry stop is pinned.

Why it is safe: owner-ipc/server.ts:490-497 runs each call under the caller's access record and re-checks it through
withCallerAccess. readHeldCoverage (persistence/held-reads.ts:94-95) takes its ids from scope.sourceIds or
[scope.sourceId]; it is null (every source) only for ALL_SOURCES or no source id, and it counts per source id with no
path. For a remote caller the search scope comes from the caller: ops/search.ts:107 requestSourceScope(ctx, ...) ->
search-source-scope.ts:52 federatedSearchScope(ctx) -> context.ts:853 (`ctx.remote === false ? {} : sourceScopeOpts(ctx)`;
the every-source `{}` is local only) -> ops/search.ts:433 stampHeldHits(..., scope, ...) -> held-reads.ts:187. Trunk
31dafce26a serves the same read on owner IPC (owner-ipc/routes.ts:88). readHeldHitRows stays local because
store-members/sync-hold-store.ts:292-298 forwards pageIds, sourceIds, types and terms to the native read unchecked;
engine-sql/persistence-journal.ts:161-164 is the SQL side (HELD_HIT_ROWS_SQL selects holds by the given page ids).

Runs: held-coverage + rust-owner-ipc-remote + confirming-reads 32 / 0 in the main tree; rust-owner-ipc-remote-mark-tools
10 / 0, rust-owner-ipc-remote-scope 6 / 0, retrieval-coverage-notices 22 / 0, sync-hold-surfaces 15 / 0. Evidence
`evidence/s10g/` (.ts files renamed .ts.txt).

## Step 10c

Commits f04005574e (test header only) and 0da47c6fd2, per -68 A1 + A2. effect-facts.ts reads the client fence through
readOAuthClientReceiptGrant (no lock) and the two extraction reads through new engine members hasPendingFactsExtraction
(page id, STARTABLE_JOB_STATES) and hasCompletedFactsExtraction. engine-sql/facts-backstop.ts and
store-members/facts-backstop.ts are byte-identical to trunk 31dafce26a (`evidence/s10c/trunk-vs-journal.diff` is empty),
and the SQL is byte-identical to journal's old effect-facts.ts statements: no difference. Both members are owner-local
(owner-ipc/confirming-reads.ts OWNER_IPC_LOCAL_ONLY_READS, next to readOAuthClientReceiptGrant); no typed-member-classes
lines. Lines: src +72 / -19 hand-written (2 new files 45 lines), scripts/engine-raw-sql-baseline.tsv -1 (effect-facts.ts
raw count 3 -> 0), src/shadow/adapter-digests.generated.ts +4 / -2.

Generated files and generators: src/shadow/adapter-digests.generated.ts (`bun scripts/build-adapter-digests.ts`);
test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`, covered 1576/1745);
test/fixtures/goldens/rls-scope-inventory.json and sql-text/_classification.json (`GBRAIN_TEST_UPDATE_GOLDENS=1 bun test
test/postgres-rls-scope-inventory.test.ts test/engine-sql-sql-text.test.ts`); test/fixtures/goldens/exports/runtime.json
and types.json (`GBRAIN_TEST_UPDATE_GOLDENS=1 bun test test/export-surface-golden.test.ts`, two new engine methods);
internal/docs/designs/rust-engine/status.md (`bun run build:rust-engine-status`, 1551 of 1747 served).

New test test/engine-parity/c1-facts-backstop-reads.test.ts (in postgres-unit-arms.txt): parity cases (Rust tally
compared 3, refused 0) for the metadata-only rewrite queue, the no-job reads by number and text id, and
readOAuthClientReceiptGrant for deleted-bound, empty, unbound and missing clients (all 3 arms equal); per-backend cases
for a waiting extraction (all arms), the completed case (SQL only, named limit 15) and a client bound after the write
(SQL permission_denied; Rust engine_capability_missing at authority.ts:193, named limit 16). Related runs green on the
three arms: persistence-facts-backstop 37 / 0, managed-facts-backstop 17 / 0, e2e managed-facts-backstop 14 / 0,
facts-absorb-publish-wait-6778 4 / 0, e2e typed-preparation-reads-guard-postgres 48 / 0, typed-preparation-read-members
37 / 0, c1-facts-backstop-dispatch 8 / 0, c1-facts-backstop-job-page 5 / 0 (`evidence/s10c/rel-*.txt`).

## Step 10e

-70 ruling: A (no journal code; this HANDOFF record). B (an apple-contacts early return at source-default-search.ts:35)
no. C recorded off-lane below. Probes (`evidence/s10e/`): an engine probe file zz-10e-probe.test.ts on the three arms on
the journal tree (`probe.txt`) and on carry b254b26508 (`probe-carry.txt`, carry addon), and a real CLI on a fresh
`init --pglite|--rust` brain (`cli.sh.txt` -> `cli-pglite/`, `cli-rust/`; `cli-carry.sh.txt` -> `carry-cli-pglite/`,
`carry-cli-rust/`). The probe file was scratch only and is not committed to the branch (copy:
`evidence/s10e/zz-10e-probe.test.ts.txt`).

Facts:
1. Row identity: withDefaultSearchChoice (source-default-search.ts:35) has no apple-contacts early return; the joins check
   only moves opts.federated between undefined and true, and appleContactsSourceConfig (apple-contacts/source-add.ts:34)
   stores `federated ?? true`. The PGLite and Postgres rows are equal: config {kind, ac_record, federated: true,
   owner_only: true, ac_token_file, ac_helper_host} (`probe.txt`).
2. Journal Rust: brainServes (serves.ts:30) is served (serves "one", from "members"). classifyBrainAudience reaches
   readClientOpUsage (mcp-usage.ts:138, through writeback-audience.ts:79); that read refuses (executeRaw) and
   source-default-search.ts:17 swallows the refusal, so joins is false on Rust and true on SQL. Then `gbrain sources add
   ... --kind apple-contacts` exits 1 with engine_capability_missing at sources-ops.ts:559 (stop 17); nothing is written
   (`probe.txt`, `cli-rust/rc.txt`, `cli-rust/add.err`).
3. Carry Rust: serves.ts:30 refuses (listActiveAccessMembers) and the refusal is swallowed, so joins is false. The add
   succeeds through sources-add-api.ts and prints {federated: true} with no hint line (`probe-carry.txt`,
   `carry-cli-rust/`).
4. NAMED DIFFERENCE (not a limit): on carry Rust a no-choice folder or git add stays out of default search and prints
   source_not_in_default_search, where SQL federates it and prints the one-person hint. Cause: readClientOpUsage
   (mcp-usage.ts:138) through writeback-audience.ts:79 refuses and source-default-search.ts:17 swallows it. Same site as
   carry's writeback-audience named limit. Journal does not fix it (carry-side file). Evidence: joins false on carry Rust
   (`probe-carry.txt`) and the notice path in source-default-search.ts; no folder-add CLI run was made.

Merged-tree check: see "Carry items and journal test changes" (STRICT).

Follow-ups for trunk (lead holds; not journal, not an owner ask now):
- C: reportAddOutcome (sources-add-next.ts:99-101) prints "this brain serves one person, so a new source joins default
  search" for every no-choice apple-contacts add, even on a several-person brain, because the connector stores
  federated: true.

## Steps 10h / 10i (-71 A, -72a b + d)

-71 ruling: A yes (one commit: semantic-pages.ts:84 and memory-mutations.ts:521 to readSourceWriteRow,
canonical-projections.ts:708 collisions to matchTakeRows), C yes, D yes, B later. -72a ruling: (b) yes (add
canonical-projections.ts:694 heldTakeFence to hasFenceAbsentHold, trunk 31dafce26a:687 byte for byte), (d) yes (the Rust
arm pins the keep-edit stop), (c) later.

Commits (FF on 98bb1091ce):
- 7cda7f327f (tree 36d04ec9a3): the four swaps, test/engine-parity/c1-timeline-forget-source-reads.test.ts (new),
  three kind-shape cases in source-write-row-direct.test.ts, raw-sql baseline prune, coverage.tsv, postgres-unit-arms row.
  Hand-written src: 4 insertions, 8 deletions in 3 files.
- 9fa17d0198 (tree 288811fb3b): test only. c1-take-match.test.ts's source pin said the pre-transaction collision read
  "stays raw"; it now pins `db.matchTakeRows(pageId, JSON.parse(newTakes), FENCE_ROWS_MAX)` and no
  `(TAKE_COLLISIONS_SQL, [` call. Found by the first full gate on 7cda7f327f (see Losses).

Generated files and their generators: scripts/engine-raw-sql-baseline.tsv (`bun scripts/check-engine-raw-sql-ratchet.ts
--prune`: canonical-projections.ts 11 -> 9, memory-mutations.ts 4 -> 3, semantic-pages.ts 2 -> 1),
test/engine-parity/coverage.tsv (`bun test/engine-parity/coverage.ts --write`: readSourceWriteRow cases 4 -> 5).
`bun scripts/build-adapter-digests.ts` and `bun scripts/regen-all.ts --check` changed nothing. test/postgres-unit-arms.txt
gets one hand-placed row (LC_ALL=C order). No rust/, .sql or write-map change; no new member; no new raw-SQL path.

Test (`evidence/s72/`), 11 cases: a negative control per SQL arm plus timeline entry, takes fence edit and forget on
pglite, postgres and rust.
- `sent` counts a raw statement only when its direct caller (the first frame with a file after the spy) is under
  src/core/persistence/. The SQL engines' typed members send the same text from engine-sql/, which is not counted.
- RED FIRST, before any swap: 0 / 9 (`red-first.txt`, without the control); 2 / 9 with the control
  (`mut/red-first2.txt`). Rust refused at :84, :521 and :694 (`refusals-red3.txt`).
- Negative control: liveRevision (persistence/sync-page-fault.ts) sends its raw read directly. Green on the real filter;
  RED (pglite and postgres control fail, 9 / 2) when the filter looks for a path no file has (`mut/ctl-red.txt`).
- After A only: 8 / 1, Rust takes refused at :694 (`g1.txt`). After A + :694: the Rust collision refuses with
  take_row_collision, message and suggestion byte-equal to PGLite (`b1.txt`). Final: 11 / 0 (`final-new.txt`).
- Mutants (scratch worktree, each swap reverted alone, final filter, `mut/round2.txt`): M84 8 / 3 (timeline, all arms),
  M521 8 / 3 (forget, all arms), M708 5 / 6 (timeline and takes, all arms), M694 8 / 3 (takes, all arms). All killed.
- source-write-row-direct.test.ts: JSON-null kind null, number kind '1', object kind '{"a": 1}'; rust "3 equal to
  PGLite" (`swr.txt`).
- :704 answer: not reached on any tested path (unparsedPrior 0 on every arm); :697 not reached either.
- write_through: NAMED DIFFERENCE, not a pass or a fail (a no-repo Rust brain is db_only by design, init-rust.ts:23).

createVersion preimage (the keep edit on Rust): NOT a journal named stop. Served by carry versions.ts createVersion
preimage; recheck the keep edit in the merged-tree run. Exact caller (`cv-caller-final.txt`, a same-line stack probe in a
scratch worktree, tagged with tx.kind): import-file.ts:762 (`kind=rust preimage=true`), inside pipelined at
import-file.ts:760, from persistence/page-prepare.ts:1394 through valid-time-advisory.ts:23. The two timeline edits on
every arm call import-file.ts:742 with no preimage, which Rust serves. Journal's store-members/versions.ts takes only
`sourceId`; carry 82e2368237 versions.ts:24-26 takes `preimage` (storePreimage :39).

C (named gaps, not built):
- :500 PRIVACY FLAG: "remote forget authorization read (factReadableUnder) still raw on Rust; remote forget refuses
  earlier at REMOTE_FLOOR, so no remote member can forget on Rust today".
- :510: remote-only; a TS-only port is possible; blocked behind :500.
- :102 readNewestTimelineEntryId (runs only on gate verdict 'flag'; the addon serves it; TS-only port) and :547 (the
  file-backed check, behind carry withdrawal.ts:78, not reachable end to end yet): B, -72 or later.
- :684 priorFenceKeys (hasPositionedPageFacts) and :697 / :704 (listPageTakeRowNums): unreached on tested paths, B later
  with :102 and :547.

D MERGE NOTE: canonical-projections.ts:708 (matchTakeRows) is journal's. Carry's raw read near its :710 stays with carry.

:788 clearChangedResolutions (raw UPDATE takes in publication, pipelined at :842): every Rust write that projects takes
fence rows stops there. In this file's lane; not built (the lead rules it as its own step). Journal's
clearChangedTakeResolutions is served natively on Rust (WRITE_MEMBERS member-access.ts:622, ledger 'takes', napi
fence_projection.rs:110, store fence_projection.rs:141). Its SQL (engine-sql/fence-projection.ts:68-71) is byte-identical
to :785-788 (361 characters) with the same params [pageId, claims]. write-map.ts:477 already lists it, so no write-map
entry is needed. Size: the 4-line raw call becomes 1 line (trunk 31dafce26a:750). Record for the merged-tree run.

STOPS FIX new observation (recorded, no wording change yet): the first CLI remember on a fresh no-repo Rust brain exited 0
with degraded_dedup true, because findCrossEntityDuplicates refused. Carry V1b adds findCrossEntitySemanticCandidates.
Change the withdrawal.ts:222 wording only after a re-probe on the merged tree.

## Step 10j (-72 ruling A: :788 as its own step)

Ruling (EMBER-journal-4-72): one commit, FF on 9fa17d0198; swap canonical-projections.ts:785-788 to trunk 31dafce26a:750
byte for byte; check the value first; red first on all 3 arms with a same-claim graded row; add the :788 UPDATE head to
`sent`; M788 must be killed; prune the raw baseline; fresh full gate; probe #11727 with no code. B (:684, :697/:704,
:102, :547) stays B after :788.

Commit 882832852e (tree c6c32fdede), FF on 9fa17d0198. Hand-written src: 1 insertion, 4 deletions in
canonical-projections.ts. The new line 785 is byte-identical to trunk 31dafce26a:750:
`const clearChangedResolutions = () => projectedTakes.length ? tx.clearChangedTakeResolutions(id, claims) : Promise.resolve();`

Value check (no DECISION needed): the old line resolved `[]`, the new one resolves undefined, and the member returns
`Promise<void>` (engine-members/read-statements.ts:58). The only use is canonical-projections.ts:842
`await step('fact_fields', () => pipelined(tx, [factFields, checkTakes, dropTakes(takesHeld), clearChangedResolutions]));`.
That is an expression statement: `step` returns run()'s value and `pipelined` (page-state/transactions.ts:472) returns
`unknown[]`, and both are discarded.

Generated files and their generators: scripts/engine-raw-sql-baseline.tsv (`bun scripts/check-engine-raw-sql-ratchet.ts
--prune`: canonical-projections.ts 9 -> 8). `bun test/engine-parity/coverage.ts --write`, `bun scripts/build-adapter-digests.ts`
and `bun scripts/regen-all.ts --check` changed nothing. No rust/, .sql or write-map change; no new member; no new raw-SQL path.

Test: test/engine-parity/c1-timeline-forget-source-reads.test.ts, now 14 cases. New per backend: "graded take claim edit":
create a concept page with two fence rows, grade rows 1 and 2 (resolveTake in maintenanceTransaction), edit row 1's claim.
PGLite and Postgres: row 1's grade (quality, source, by) is cleared, row 2 keeps it, `sent: []`. Rust: the create passes
(it reaches :785 through pipelined), the edit stops at the named stop (KEEP_STOP, createVersion preimage), both grades stay.
- `sent` filter change: a statement that a persistence arrow returns as a tail call to pipelined() has no frame of its own
  (JSC proper tail calls), so the direct caller seen was `pipelined (page-state/transactions.ts:475)`. Frames in
  page-state/transactions.ts are now passed over and pipelined's caller counts. The -72 filter missed :788 on the SQL arms.
- RED FIRST (base src 9fa17d0198 + final test, also = M788 revert): 11 pass / 3 fail, graded take claim edit on all 3
  arms. SQL arms: the raw UPDATE head appears in `sent` (create and edit). Rust: the create refuses with raw_sql at
  rust-engine.ts:913 <- pipelined transactions.ts:475 <- canonical-projections.ts:842 (`mut/red-first.txt`,
  `refusals-red.txt`).
- GREEN: 14 / 0 (`green.txt`; `green2.txt` after a type-only fix, see Losses).
- Negative control (filter looks for src/core/nowhere/): 12 / 2, the two controls fail (`mut/ctl-red.txt`).
- Filter without the pipelined pass-over, base src: 13 / 1, only Rust fails (`mut/nopass-base.txt`).
- M788-skip (`() => Promise.resolve()`): 12 / 2, KILLED on pglite and postgres. M788-nodistinct (drop
  `AND k.claim IS DISTINCT FROM n.claim` in engine-sql/fence-projection.ts): 12 / 2, KILLED on pglite and postgres.
  Neither is killed on Rust: the Rust edit stops at KEEP_STOP first, and Rust's SQL is in rust/ (banned).
- -72 mutants under the new filter (`mut/m72.txt`): M84 11 / 3, M521 11 / 3, M708 5 / 9, M694 8 / 6. All killed.

Rust gap (honest): the claim-edit clear on Rust is not reachable on journal. Every put_page edit of an existing page is
lean (service.ts:135 single_write_group defaults on), so the edit stops at import-file.ts:762 createVersion preimage
(carry serves it). With persistence.single_write_group off, the edit stops at write-gate-store.ts:85
clearStalePageGateReceipts instead (import-screen.ts:292 <- import-file.ts:861 <- page-prepare.ts:1394 <-
valid-time-advisory.ts:23 <- coordinator.ts:758). The Rust proof is the create; member-level clearing on Rust is proven by
test/engine-parity/take-resolution-writes-direct.test.ts (changed and unchanged claims; coverage.tsv `serves`).

Next raw site in the same function: canonical-projections.ts:794 resolveTakes (raw; trunk :756 uses
writeFenceTakeResolutions). It runs only when the fence carries resolution cells. Not in the ruling.

#11727 probe (no code; `evidence/s73/tag-*`, runner `tag-probe.sh`): fresh brain, `put` of a page with a 1-row takes
fence, `tag projects/example follow-up`, `tags`, `get`.
- PGLite: init 0, put 0, tag 0, tags 0 ("follow-up"), get 0 (frontmatter has the tag).
- Rust: init 0, put 0, tag 1, tags 0 ("No tags."), get 1.
  - tag: `Error [engine_capability_missing]` (executeRaw, raw_sql), phase=publication operation=add_tag. Stack: refuse
    rust-engine.ts:913 <- clearStalePageGateReceipts write-gate-store.ts:85 <- import-screen.ts:292 <- import-file.ts:861
    <- page-prepare.ts:1394 <- semantic-pages.ts:68 <- coordinator.ts:758. The lane 13 stop at :708 and the :788 stop are
    gone. Next stop: write-gate-store.ts:85. Owner: carry. Carry c4b823a2d5 (on origin/vorflux/c1-carry 61aaa0029c) makes it
    `tx.clearStalePageGateReceipts(...)` with Rust support; trunk 31dafce26a:76 uses deleteStalePageWriteGateReceipts;
    master 9f0d0dcdc8 is still raw.
  - put: exit 0, but stderr has `[persistence] phase=execution reason=storage_error` from page-body/projection.ts:235
    (V2, carry).
  - get: readPageTrustRows (stamp.ts:47, V3, carry).
  - init: mcp-usage.ts:138 readClientOpUsage refuses twice (archive default, writeback nudge) with exit 0; carry
    readClientOpUsageRows serves it.
  - The stack came from a scratch worktree with one probe line in refuse (`tag-rust-stack/instrument.diff`), removed.

## Step 10k research (DECISION -74; no journal code)

Ruling (EMBER-journal-4-73 B): research CLI forget first, send DECISION -74, build nothing before the ruling. The ban lift
covers only planFactWithdrawal (journal :77-88), the withdrawal writer (`recordFactWithdrawal`, journal :97-196) and
isFactWithdrawn. withdrawal.ts :198-238 (with :222) stays carry's; :89-97 listWithdrawalSlugs is not re-edited.

Probe (`evidence/runners/forget-probe.sh`, fresh no-repo brain, journal addon d938fc48, head 882832852e): init; remember
fact1, fact2 (`--ttl 30d`) and a private commitment; forget fact2 with a reason; forget it again; forget id 999999999;
remember the forgotten claim again.

| Leg | PGLite | Rust today |
|---|---|---|
| forget (expire) | 0, `expired: true` | 1, unavailable raw_sql at withdrawal.ts:78 |
| forget again | 0, `expired: false` | 1, same stop |
| forget unknown id | 1, not_found | 1, not_found (same; the -72 :521 swap) |
| remember again | 2, invalid_params fact_withdrawn | 0, `duplicate` (the fact was never withdrawn) |

Rust stack (`evidence/s74/head-rust/stacks.txt`): refuse rust-engine.ts:913 <- planFactWithdrawal withdrawal.ts:78 <-
memory-mutations.ts:542 <- verb-errors.ts:281 <- verbs.ts:564 <- operation-load.ts:157 <- commands/recall.ts:1395.

Scratch prototype (worktree removed; diff `evidence/s74/scratch-proto6.diff`, NOT for commit). Each step moved the stop:
1. In-lift swaps only (planFactWithdrawal and the writer to readFactWithdrawalClaim, hasCoveringFactWithdrawal,
   lockSourceRow, readFactWithdrawalClaim lock, insertFactWithdrawal, applyDecideReviewQueue; withdrawal.ts +12/-19 with
   the probe line): stop moves to withdrawal-discovery.ts:95 readWithdrawalDiscovery (members.ts:403 'raw_sql').
2. Serve readWithdrawalDiscovery (trunk store member, class flip) and copy trunk facts/withdrawal-discovery.ts: needs
   listWithdrawalChunks, absent on journal.
3. Serve listSegmentedPages, invalidateWithdrawnPages, listWithdrawalChunks, deleteChunksForPages; swap the writer's page
   block and insertWithdrawalEffects: stop moves to memory-mutations.ts:547 fileBacked (B; trunk hasLiveFileBackedPage).
4. Bypass :547 (scratch only): stop moves to people/purge.ts:39 dropWithdrawnLabels (withdrawal.ts:142); trunk skips it
   on Rust (isRustEngineKind).
5. Trunk skip copied: forget without a reason commits; forget with a reason fails at forget-prepare.ts:196 (the reason
   UPDATE, raw; context.ts:38 withTrustKeep). The write rolls back (storage_error, nothing saved).
6. Per-id appendFactForgetReason (scratch): Rust forget1 0 `expired: true`, forget2 0 `expired: false`, unknown id 1
   not_found, remember again 2 fact_withdrawn, as PGLite. One output difference stays: `similar_active` is missing on
   Rust (similar-active.ts:52 raw, swallowed by memory-mutations.ts:620 `catch { return response; }`); PGLite gives
   `not_checked_no_embedding`.

Served state on journal Rust (`evidence/s74/served.txt`):
- Served: readFactWithdrawalClaim, hasCoveringFactWithdrawal, lockSourceRow, insertFactWithdrawal,
  applyDecideReviewQueue, insertWithdrawalEffects, expireFactsByWithdrawal, listWithdrawalSlugs, isFactWithdrawn.
- Refused as raw_sql (native exists in the addon): readWithdrawalDiscovery, listSegmentedPages,
  invalidateWithdrawnPages.
- Not a BrainEngine member on journal (native exists): listWithdrawalChunks, deleteChunksForPages,
  appendFactForgetReason (native takes one id), hasLiveFileBackedPage, listSimilarActiveFacts.
- Write map: invalidateWithdrawnPages is in WRITE_MAP (:127); lockSourceRow, insertFactWithdrawal,
  insertWithdrawalEffects, expireFactsByWithdrawal are UNMAPPED; applyDecideReviewQueue is in WRITE_MAP (:232).
  deleteChunksForPages and appendFactForgetReason are absent; trunk lists both in UNMAPPED_WRITE_MEMBERS (:396, :383).

Parity facts:
- readFactWithdrawalClaim SQL (engine-sql/memory-mutation-reads.ts:127-132) equals trunk :159-164 and journal's raw
  :78-80. The lock read adds `NOT outcomeMarker` and selects fact_hash and expired; planFactWithdrawal already excluded
  outcome markers, so the effect is the same. The Rust store member drops `lock`, as trunk does (the store serializes
  writes).
- hasCoveringFactWithdrawal adds `gbrain_fact_fingerprint($5)`; $3 is that fingerprint, so the effect is the same.
- insertFactWithdrawal has journal's :144-145 SQL and returns `inserted.length > 0`.
- isFactWithdrawn: served on 3 engines; arg order (sourceId, visibility, claim, entitySlug, memberPage) matches SQL,
  store member and napi. Direct tests pass on 3 arms (`evidence/s74/withdrawal-*-direct.txt`). No edit.
- Journal has no gbrain_fact_fingerprint_v2; trunk CLAIM_KEYS_SQL uses it, so engine-sql/withdrawal-discovery.ts cannot be
  copied byte for byte. Trunk adds COLLATE "C" to SAMPLE_SLUGS and SPLIT_FENCE_SLOTS.
- Journal-only behavior to keep: `commitMeta.expiredIds` and `bumpWithdrawalVersion` on `res.withdrawn || expiredCount
  > 0`; the reason annotation covers every expired id (trunk annotates `id` only).

PRIVACY: a local CLI forget passes worldOnly false, memberPage null, remoteFloor false and is served; under remoteFloor
the journal (and carry) Rust store member refuses by name ("a remote provenance floor not yet ported to this slice"),
where trunk serves it (storeRemoteFloor); a remote forget refuses earlier at REMOTE_FLOOR / :500 anyway, so no row leaks.

10l overlap: canonical-projections.ts only; no forget file imports it. Shared file: engine-raw-sql-baseline.tsv.

Merge note: shared file facts/withdrawal.ts. Journal hunks :77-88 and :97-196; carry owns :198-238 (with :222);
:89-97 untouched on both.

## Step 10k (k1-k3)

Ruling -74 A: ordered FF commits k1-k4, each red first on 3 arms, one KILLED mutant per new member and per swapped call
site, a fresh gate on the exact head. Zero rust/ edits: every native piece already has its napi and store function.

| Commit | Red (HEAD src, new tests) | Green | Mutants | src +/- |
|---|---|---|---|---|
| k1 801bdd6f19 | c1-forget-withdrawal 0 / 3 (3 arms) | 3 / 0 | 7 / 7 KILLED (`s10k-k1/mut2.json`) | +12 / -35 |
| k2 8de0fda592 | 0 / 7 (3 arms, `s10k-k2/red/`) | 6 / 0 | 24 / 24 KILLED (`s10k-k2/mut/results.json`) | +135 / -42 |
| k3 e623b892d6 | 1 / 6 (3 arms, `s10k-k3/red/`) | 6 / 0 | 19 / 19 KILLED (`s10k-k3/mut-summary.txt`) | +73 / -19 |
| guard a0b3f66058 | confirming-reads + rule409 17 / 2 | 19 / 0 | - | +2 / -2 |

Mutants cover each swapped call site, each SQL statement, each Rust store member, the members.ts class flips, the
store index spread, both facades and the member-access and write-map registries.

Trunk 31dafce26a quotes (PGLite / Postgres facade): listWithdrawalChunks pglite-engine.ts:3910 / postgres-engine.ts:3799,
deleteChunksForPages :3911 / :3800; k4 members: listSimilarActiveFacts :2060 / :1784, hasLiveFileBackedPage :5791 /
:6030, appendFactForgetReason :5965 / :6200. The facade delegates and the store members are trunk copies; listWithdrawalChunks keeps journal positional binds where trunk builds the statement with sqlFragment
(engine-sql/chunk-reads.ts:326-345); the effect and the rows are the same.

NAMED DIFFERENCE B (kept per -74 B; trunk gbrain_fact_fingerprint_v2 and COLLATE "C" arrive with the master merge):
on Postgres with a non-C collation (en_US.utf8 here) sample_slugs lists notes/ab before notes/a-c; PGLite and Rust list
byte order. Only the sample in the capacity refusal changes. Pinned in c1-withdrawal-discovery.

Files outside the -74 list (named in CHECKPOINT k2): engine-members/read-statements.ts and engine-members/ledgers.ts
(member declarations), owner-ipc/confirming-reads.ts (guard registry, after gk2), test/part5-rule409-surface-absence.test.ts
and the registries and baselines (coverage, status.md, raw-SQL, chunk-visibility and page-body-readers baselines,
goldens, postgres lanes).

JOURNAL FINDING (-75; FIXED by dc8a18d041, -77 a; not fixed in 10k): rust-engine-store-boundaries has 3 failures on 4b279d122f
and every later journal head: config.rs:239 calls crate::page_body::max_segmented_body_bytes (core -> pages), and
write_misc.rs:15 and :121 call crate::links::no_nul (pages -> links). Blame: e22559f382 and 1ee430f7c5, journal-only
commits of Dec 12 (`s10k-k2/head-store-boundaries.txt`). A DECISION with the smallest fix (move the shared contract into
core or the owning domain per docs/designs/RUST_STORE_CRATE_BOUNDARIES.md; no allowlist growth; red first with the
boundary test; rust/ lines counted) follows the final 10k CHECKPOINT.

Rust stops after k3 (CLI forget, fresh brain): past the claim read, discovery and the page block; stops at
memory-mutations.ts:546 (fileBacked raw read) or people/purge.ts:39 (label table probe). Nothing is written.

## Step 10k (k4)

| Commit | Red (HEAD src, new tests) | Green | Mutants | src +/- |
|---|---|---|---|---|
| k4 c3ea888b54 | 16 / 9 (3 arms), pglite 9 / 3, postgres 9 / 3, rust-only head 18 / 7 (`s10k-k4/red/`) | 25 / 0 | 28 / 28 KILLED (`s10k-k4/mut-summary.txt`, `mut2-summary.txt`) | +71 / -28 |

Total diff 33 files +424 / -87 (the rest is the new test, the two updated c1 tests, registries, goldens and baselines).
Per-commit unit list (now with confirming-reads and rule409): 196 / 0 (`s10k-k4/units4.txt`); checks.sh 19 / 19 rc 0;
forget caller tests (45 files, PGLite) 676 / 1, the one fail being the pre-existing persistence-reconcile timeout.
Honest note on red: on PGLite and Postgres the forget behaviour does not change by design, so red there comes only from
the three member parity tests. The remote-forget case is a pin and passes at the parent.

Sites (trunk 31dafce26a): D memory-mutations.ts:546 `struck.length > 0 && await ctx.engine.hasLiveFileBackedPage(...)`;
E forget-prepare.ts:196 one appendFactForgetReason per expired copy inside withTrustKeep; F people/purge.ts
isRustEngineKind skip (byte-equal to trunk); G facts/similar-active.ts byte-identical to trunk. Members: engine-sql
memory-mutation-reads.ts (hasLiveFileBackedPage), trust-withdrawals.ts (appendFactForgetReason); listSimilarActiveFacts
already existed (engine-sql/facts-purge.ts:186). Guard registries: both reads local-only in confirming-reads.ts,
`appendFactForgetReason: 'isFactWithdrawn for that fact'` in CONFIRMING_READS; write-map UNMAPPED.

Mutants: the first run (`mut/results.json`) killed 24 / 28. Four survived: K4a (site D struck empty), K4b (site D
negated), K4g (site G min cosine 0) and K4r (Rust reason integer check dropped). Three cases were added: a far active
fact in the similar_active case, a write-through-off case (file-backed page refuses with `unavailable`, database-only
page commits), and a Rust case for a fact id that is not an integer. The rerun (`mut2/results.json`) kills all four, and
K4h and K4p again. Files restored, diff checked.

F named limit: on Rust the withdrawn labels are not dropped, but Rust has no people_candidate_labels rows, so nothing
differs in practice. sweepPeopleStores (`forget --purge`) stays a named limit.

C1 privacy-list line (fact visibility after forget): "After a local forget, each expired copy is inactive on PGLite,
Postgres and Rust (tested); similar_active lists only active facts of the same entity, visibility and embedding model,
filtered by the caller's readers, and on Rust it is served to the local owner only. World-only and member-page remote
callers cannot forget on Rust yet: a remote forget stops at its tier read (trust/supersede-handlers.ts:142) before any
read or write, so it reveals and changes nothing (tested). Remote forget under the provenance floor is k5."

Rust stops after k4: CLI forget and a direct withdrawal commit for database-only and inline pages; a segmented page
stops at page-body/segment-rewrite.ts:174 (trunk readSegmentedRewritePage); a remote forget stops at
trust/supersede-handlers.ts:142 (k5).

## Step -77 a-c (store boundaries, format, reconcile test)

| Commit | Red | Green | rust/ +/- | Evidence |
|---|---|---|---|---|
| a dc8a18d041 | rust-engine-store-boundaries on c3ea888b54: 278 / 3 (`sbfix/red.txt`) | 281 / 0, checker ok (`sbfix/green.txt`, `checker.txt`) | 5 rust files +69 / -34; doc +7 / -7 | `sbfix/`, `sb/` |
| b 3df156da5f | `cargo fmt -p gbrain-store --check` rc 1 (`sbfix/fmt-pre.txt`) | rc 0 (`fmt-post.txt`) | 3 files +25 / -7 | `sbfix/fmt-proof.txt`, `fmtproof/` |
| c d8a31de481 | reconcile 50 / 1 (`s10k-k4/reconcile-*.txt`) | 51 / 0 (`sbfix/reconcile-green.txt`) | none (test +7 / -6) | cmp with trunk equal |

a: config.rs +9 / -21, links.rs +2 / -10, page_body.rs +25 / -1, pg_input.rs +32 / -1, write_misc.rs +1 / -1. Doc
counts regenerated with --edges (`sbfix/edges.txt`, "pairs 682 sites 8941"): total 8,938 -> 8,941; kind rows 6,457 ->
6,458, 325 -> 326, 1,878 -> 1,879; config/access_flag 3 -> 4; write_misc/guest_sources 1 -> 2 plus
`guest_sources::read_guest_row`; persistence/timeline_queries 4 -> 5. No allowlist growth.

b proof: rustfmt --edition 2024 of each old blob equals the new blob for all 3 files. Honest caveat: `git diff -w` is NOT
empty (71 lines, `sbfix/fmt-diff-w.txt`), because rustfmt moves line breaks. With all whitespace stripped,
persistence/effects.rs and persistence/worktree_claim_tests.rs are equal; page_mutation_reads.rs differs by one trailing
comma that rustfmt adds to the wrapped parameter list of read_valid_time_advisory_row (equal after dropping `,)`).

Step gate (-77 a, addon from d8a31de481, `sbfix/addon.txt`, sha256 03273af535fa6676552281b057982b08bb94c00bee61941ee6c1ff0828aa96f7):
`cargo fmt -p gbrain-store --check` rc 0. Rust arm: c1-journal-remember 27 / 0 (21 equal to PGLite, 0 typed refusals),
persistence 38 / 0 (32 equal, 6 stopped on a typed refusal, the same as the old addon in `step/persistence-oldaddon.txt`),
c1-journal-put-pages 11 / 0 (10 equal) (`sbfix/step/`). `cargo test -p gbrain-store --no-fail-fast` rc 101: 3596 pass / 1
fail / 24 ignored, 279 binaries (`sbfix/step-cargo-test-nff.txt`); the one failure is the pre-existing key_registry
JOURNAL FINDING below, which fails the same on c3ea888b54 (`sbfix/key-registry-c3ea888b54.txt`).

JOURNAL FINDING (key_registry; FIXED by 2fee37ea18, -78 A; pre-existing, not caused by -77 a-c): `cargo test -p
gbrain-store --test key_registry` fails `the_scan_sees_the_kinds_it_exists_to_tell_apart` at tests/key_registry.rs:200
("the scan found no declaration of keys::FACT 0x12"). registry() scans only the text before the first
`#[cfg(test)]\nmod `. Journal commit cb7f780e47 (Dec 12) added `#[cfg(test)] mod single_snapshot_tests;` at
facts.rs:115-116, which cuts the scan before `const WRITE_TOKEN: u8 = 0x12;` (:187) and `vec![keys::FACT, WRITE_TOKEN]`
(:504). Part 8 head (facts.rs:115) and carry bbd84298c9 (:116) carry the same line; trunk 31dafce26a declares its test
mods at the end of facts.rs (:2720); 3014436d18 and master do not have the line. Proposed fix: move the declaration to
the end of facts.rs (a rust/ edit; needs a ruling).

Different-family review list (-77 a; Gemini carbon + neon + Astra): rust/crates/gbrain-store/src/config.rs, links.rs,
page_body.rs, pg_input.rs and write_misc.rs (dc8a18d041), plus docs/designs/RUST_STORE_CRATE_BOUNDARIES.md.

## Step -78 A (key_registry)

| Commit | Red | Green | rust/ +/- | Evidence |
|---|---|---|---|---|
| 2fee37ea18 | key_registry on d8a31de481: 1 / 1, panics at tests/key_registry.rs:200 "the scan found no declaration of keys::FACT 0x12" (`kr/red.txt`) | 2 / 0 (`kr/green.txt`); store cargo test --no-fail-fast 3597 pass / 0 fail / 24 ignored, 279 binaries (`kr/cargo-nff.txt`); cargo fmt --check rc 0; rust-engine-store-boundaries 281 / 0 | +2 / -2 | `kr/` |

Placement: the same two-line form as part 8 722d4446f3, in its alphabetical slot among journal's end-of-file test mods;
journal has every neighbour mod 3014436d18 has. facts.rs blob 1f6240fe31 = 722d4446f3 = 3014436d18.
Addon not rebuilt: with the `#[cfg(test)]\nmod single_snapshot_tests;` pair removed, facts.rs hashes the same at
d8a31de481 and 2fee37ea18, and facts.rs is the only file changed (`kr/addon-skip-proof.txt`); the addon stays
gbrain_engine.d8a31de4.node.
Scratch merge-tree (`git merge-tree --write-tree --name-only 2fee37ea18 3014436d18`, `kr/merge-tree.txt`,
`kr/merge-tree-facts.txt`): merged tree a111369349; facts.rs not in the conflict list; merged facts.rs blob 1f6240fe31;
`grep -c 'mod single_snapshot_tests;'` = 1 (:2727-2728). The 25 conflicts are the same list as without A
(`kr/merge-tree-noA.txt`); without A the merge already took 3014436d18's placement, so A changes no merge outcome.
Red note: the first red run used a stale key_registry binary from the removed wt-c3 worktree in the shared
CARGO_TARGET_DIR (NotFound at :127, `kr/red-stale-wtc3-binary.txt`); after `cargo clean -p gbrain-store` the red run
fails at :200 as expected.

SHARED FINDING (-78): carry and part 8 carry the same facts.rs test-mod line; at the merge take journal's placement (end of
file). Carry 34ff9e20dd (FF on bbd84298c9) has it at facts.rs:116-117, part 8 head 7cae05f87a at :115-116. part 8 fixed
it in 722d4446f3 (in base 3014436d18); journal A matches that placement; carry keeps the mid-file line until it merges the
base.

## Step k5 (remote forget under the provenance floor)

| Commit | Red (HEAD src, new test) | Green | Mutants | src +/- |
|---|---|---|---|---|
| k5 fb4774098c + eb618840dd | c1-forget-k5 39 / 16 on 3 arms, all 16 Rust (`k5/red2.txt`); c1-forget-k4 15 / 1; c1-forget-target 1 / 1 | 55 / 0; k4 16 / 0; target 2 / 0 | 17 / 17 KILLED (`k5/mut2/results.json`) | +58 / -19 |

Total diff 10 files +392 / -38. Sites: supersede-handlers.ts guardRemoteForget (:142 swap, trunk blob); five members in
store-members/memory-mutation-reads.ts; store-members/remote-floor.ts (41 lines). Not discriminating on Rust (same
raw_sql reply on HEAD): the guarded tier, the relaxed guarded tier and the member caller cases. The SQL arms pass at HEAD
by design (pins).

World-only MCP ctx (-77 e, `k5/mcp-stdio-ctx.txt`): real `bun src/cli.ts serve` on PGLite, the forget committed; ctx
remote true, transport stdio, takesHoldersAllowList ['world'], excludePrivate true, callerMember null; access restricted
false, remotePolicy schemaVersion 350 (the fresh-record path).

Case 2: a fact on a private page answers `{ code: 'not_found', message: 'No fact with id "N".' }` on all 3 arms, in the
stdio record and outside a record; the fact stays active; 0 proposals on SQL. The id in the message differs only by
the row id. Case 6 (labelled-only, Rust): the fact rows before and after are equal (1 row, active) and isFactWithdrawn
false before and after.

Floor-read cases (direct, 3 arms): alias page hides (none, v350); honor_aliases false shows (none, v350); a world atom
whose origin names readers shows for v350, hides for v350-restricted and none; an owner-only source fact is hidden (v350);
an open fact beside an owner-only source is shown at v350 and hidden at v300. The cases set the record's schema version:
in a test process the SQL arms' remoteCallerAccess remotePolicy has no schemaVersion (closed owner-only test), the Rust
arm's has 350, so an open fact beside an owner-only source differs between arms in the plain stdio record. That is a
caller-record difference in the test process, not a floor bug; real MCP on PGLite had 350.

Mutants (`k5/mut2/`, runner mut-k5.py, baseline 78 / 0): the first run killed 7 / 17; the floor-read cases, the relaxed
guarded case and the linked/claim reads were added; the rerun kills 17 / 17 (each floor field, the :142 swap both ways,
each member's floor pass). Files restored, diff checked.

S2 dropped_count delta (own 3-arm probe, `k5/s2-probe*.txt`): equal at budgets 40, 80, 120, 200 and 400. At 300,
PGLite/Postgres drop 2 (budget_used 284, 4 facts), Rust drops 3 (budget_used 257, 3 facts). Cause: pageActivationVerdicts
(eligibility/activation.ts:150) reads readPageTrustRows, which Rust refuses; the fail-soft catch (turn-context.ts:1012)
labels each page origin 'unrecorded' instead of 'legacy', one more token per page line. readPageTrustRows is outside
this lane: owner follow-up.

C1 privacy-list line (k5): "After a local forget, each expired copy is inactive on PGLite, Postgres and Rust (tested);
similar_active lists only active facts of the same entity, visibility and embedding model, filtered by the caller's
readers, and on Rust it is served to the local owner only. A world-only remote caller forgets on Rust under the remote
provenance floor: a fact it cannot read is not_found with the same message on every engine, so no tier is disclosed and
nothing is written (tested). A labelled-only caller or a caller record with pending folder prefixes refuses by name on
Rust before any read. A member-page remote caller still stops on Rust at its own-page read (memory-mutations.ts:483) and
reveals and changes nothing."

## Step -80 (B condition and merged-tree run; rotation -81)

B condition, static reading (journal eb618840dd, no code change):
- cases.json has 24 cases (the conformance run reports 32 results with the tools/list checks). The one "remote" case
  is index 12, "entity card never leaks private facts to remote callers (fence test)", verb `entity` (MCP stdio
  entity -> card open_threads must not contain PRIVATE-SENTINEL). It never reaches guardRemoteForget.
- Forget cases: 14 (forget {{id:fact2}}, expired true), 15 (again, expired false), 17 (unknown id 999999999,
  not_found). fact2 comes from case 4 (remember ttl 30d over MCP), tier agent_written. guardRemoteForget
  (supersede-handlers.ts ~:141) throws only if supersessionGuarded('agent_written', tier) is true; for an unknown id the
  tier is null and it returns early. So no case reaches forgetRequiresOwner / beliefStreamSlugs / insertTrustProposal.
- excludePrivate: resolveExcludePrivatePages (search/private-visibility.ts:1422) is true for remote callers unless
  remotePrivacyRelaxed (:1303), which needs GBRAIN_REMOTE_PRIVATE_PAGES=1 or REMOTE_PRIVATE_PAGES_KEY. A fresh init sets
  neither, so no C1 case runs with excludePrivate=false.
- memory-mutations.ts:520 calls guardRemoteForget only for remote callers. authority.ts:193 readOAuthClientWriteGrant
  runs only for principal.kind === 'oauth_client'; C1 stdio MCP is local_stdio. Only c1-forget-k4's http OAuth test
  (:251) reaches it: CONFIRMED as the lead read it (named limit 16).
Dynamic confirmation: OPEN. The journal-alone probe (`evidence/m80/c1conf-journal-alone/`, runner
`runners/c1conf.sh` + `c1conf-mcp.ts`, instrumentation `evidence/m80/probe-instr.patch` + `__probe.ts` -> src/__probe.ts,
never commit them) was inconclusive on Rust (engine_capability_missing readPageTrustRows; remember raw_sql
storage_error; so forget saw MISSING-ID-fact2); PGLite rc 0 on every leg. Rerun it on the merged tree; pass = cases 14,
15, 17 pass on Rust, no forgetRequiresOwner / beliefStreamSlugs / insertTrustProposal / readOAuthClientWriteGrant /
relaxed-excludePrivate hit on C1 legs, every forget entry excludePrivate true. Report a cross-surface forget as non-C1.

C (-80): the S2 budget-300 delta comes from readPageTrustRows via pageActivationVerdicts = carry site 3 (lead relayed
it to the carry handler; the probe becomes site 3's test). Journal does not edit activation.ts.

Merged-tree run status at rotation: see "Merge rules" -> "-80 D and merged-tree (M1/M2) notes". Lessons in force: the
gk5 run-1 loss and the -78/-79 stale-binary lesson ("Losses").

HANDOFF merged-tree checks still owed (earlier rulings): c1-owner-only-links sources-remove pin; the keep edit at
createVersion preimage; CLI remember + forget; the strict one-person Rust no-choice folder add federation (10e); the :788
clearChangedTakeResolutions check (10j); re-probe the withdrawal.ts:222 wording; the k1 dead-import typecheck.

## Losses

- k5 gate run 1 (gk5-run1-red, fb4774098c): RED on one item. The new parity test selects arms with testBackends() but was
  not in test/postgres-unit-arms.txt: test/engine-parity/coverage.test.ts (gate 3124 / 1, guards 623 / 1) and verify
  check:postgres-lanes failed. Fixed in eb618840dd (test list only) and the whole gate repeated. Lesson: add every new
  test/engine-parity file to test/postgres-unit-arms.txt in the same commit.
- -79 lesson: before a red run in a shared CARGO_TARGET_DIR, run `cargo clean -p <package>`, so the test binary is built
  from the head under test.

- -78 A: the first red run read a stale test binary. The shared CARGO_TARGET_DIR held a key_registry build from the
  removed wt-c3 worktree (its CARGO_MANIFEST_DIR baked in), and cargo treated it as fresh. Fixed with `cargo clean -p
  gbrain-store`. Lesson: one CARGO_TARGET_DIR per worktree, or `cargo clean -p` after switching trees (the carry lane hit
  the same trap with part 8's build).

- 10k k4: four k4 mutants survived the first run (see "Step 10k (k4)"); three cases were added and the rerun kills them.
  The first gk4 related list carried 10 non-test paths from the caller scan; they ran no tests and are dropped.

- 10k gk2: the k2/k3 checks ran the confirming-reads and rule409 tests only through the full gate, so gk2 failed on
  them. Trunk classes the two new members in owner-ipc/typed-member-classes.ts (banned here); a0b3f66058 adds them to
  confirming-reads.ts. Lesson: add test/rust-owner-ipc-confirming-reads.test.ts and part5-rule409 to the per-commit unit
  list whenever a member is added.

- -73: the -72 `sent` filter missed raw statements returned as tail calls to pipelined(): JSC elides the arrow's frame,
  so the direct caller is page-state/transactions.ts. Found while writing the :788 test (debug `evidence/s73/dbg.txt`);
  fixed in 882832852e; the -72 mutants were rerun under the new filter and all are still killed.
- -73: the first checks run on the uncommitted 10j tree had typecheck rc 2 and verify rc 1 (TS2769: the expected value's
  quality was `string`, not the 'correct' literal). Fixed before commit with `'correct' as const`; typecheck rc 0 and
  verify 111 pass / 0 fail. The mutant runs used the test before this type-only fix (same runtime).

- -72: the first full gate on 7cda7f327f (tree 36d04ec9a3) was RED: gate 3109 pass / 1 fail,
  test/engine-parity/c1-take-match.test.ts "canonical take SQL re-export stays identical and pre-transaction read stays
  raw", a source pin on the old raw collision call. Guards 624 / 0, every check rc 0; receipt-check named the failure.
  Fixed in a new FF commit 9fa17d0198 (test only) and the whole run repeated green (`evidence/g72-run1-red/`).
- -72: the first version of the new test's `sent` filter matched SQL text only. The SQL engines' typed members send
  the same text from engine-sql/, so after the swaps the SQL arms still counted the reads as raw. Found after the first
  swap run, before any commit. The filter now counts a statement only when its direct caller frame is under
  src/core/persistence/, with a negative control shown red and green, and the four mutants were rerun under it.
- -72: the Rust takes keep edit is proven only to its named stop (createVersion preimage); the keep result on Rust waits
  for the merged-tree run.

- -70: the new empty-prefix case first expected "The current writer grant is confined." and failed on PGLite and
  Postgres (`evidence/s70/arms-first.txt`): authorizeWrite refuses an empty list first, with "The current operation or slug
  grant excludes this write.". The test now pins that message; fixed before the commit.
- -70: my 10e DECISION (sent as -70) crossed the -69 ruling; the lead numbered the 10h + 10i sizing report -71.

- 10c: the first full gate (tree 7c106ef5d3) was RED: gate 3090 pass / 3 fail (test/export-surface-golden.test.ts x2,
  stale export goldens; test/rust-owner-ipc-confirming-reads.test.ts, the two new members were forwarded writes with no
  confirming read), guards 623 / 1, check:regen-all (rust-engine status.md stale), check:engine-raw-sql-ratchet
  (effect-facts.ts baseline 3, actual 0) and verify rc 1, overall rc=1. Fixed: goldens and status.md regenerated, the
  baseline row deleted, both members added to OWNER_IPC_LOCAL_ONLY_READS (owner-local, as trunk's OWNER_IPC_TYPED_READS).
  The whole run repeated green (`evidence/s10c/run1-red/`).
- 10c: proven at engine level; the Rust completed case and the Rust client fence are untested (named limits 15, 16).

- No test ran on a merged tree (part 8+journal or carry+journal). Conflict resolutions are from merge-tree reading only.
- Hidden auto-merged hunks (v0_28_0.ts 113-117, BYTE_ORDER_LINE, part7-exact21 tail asserts) were found by reading; a
  trial run must confirm there are no others.
- Probes ran on single trees only; the two probes bracket the merged result.
- H1-27 test interaction with part 8's 0.53.0 deferral is not verified.
- The step 8 first typecheck failed and was fixed before the commit.
- 10a: the first full gate had 3 failing tests (export-surface golden x2, RLS inventory) and 3 red checks
  (silent-read-catches, module-size, verify); all were stale goldens or baselines, fixed before the commit. The
  targeted run (5 known failures, no new ones) ran on tree c73ed45c4, before those fixes.
- 10a': the first full gate (tree 112fffeb01) had guards rc 1 (623 / 1) and gate 3053 pass / 1 fail: "coverage.tsv is
  fresh", because coverage.tsv was not regenerated after the new case. The runner's "gate rc" line said 0 although the
  receipt listed the non-zero file. coverage.tsv was regenerated and the whole run repeated green
  (`evidence/s10a2/gate-1-stale-coverage.txt`).
- Until 10d the runners exited 0 on any test failure; every earlier "rc=0" line is only as good as its receipt, which
  was read by hand each step. 10d fixed the runners (see "Step 10d").
- 10b probes: remember and MCP search stop before A and C on journal, so A and C are proven at engine level only.
- 10b C: the first full gate (tree 2df7d36f2b) had gate 3053 pass / 8 fail (test/shadow-adapter-identity.test.ts), guards
  616 / 8, check:regen-all and verify rc 1, overall rc=1: src/shadow/adapter-digests.generated.ts was stale, because
  page-ops.ts is a shadow adapter file. The receipt check named all four problems. The digests were regenerated and the
  whole run repeated green (`evidence/s10b-c/run1-stale/`).
- 10b A: the first full gate (tree f95ac0bbc9) had verify rc 1, overall rc=1: check:postgres-lanes
  (postgres_arm_list_invalid) because c1-world-pool-reads was placed after c1-writer-status; "world" sorts first. Tests
  were 3064 / 0 and guards 624 / 0. The line was moved and the whole run repeated green (`evidence/s10b-a/run1-unsorted/`).
- 10b A': the first full gate (tree d3f48ecb2f) was RED: gate 3067 pass / 3 fail in
  test/rust-owner-ipc-remote-mark-tools.test.ts and verify rc 1, overall rc=1. The fails: the "rollout" and
  "write-capture" brain_search cases (the :433 held rethrow turned the owner-IPC managed_persistence refusal of
  readHeldCoverageRows into a failed search) and the CLI owner-write case (a cascade: green after the revert). verify
  failed check:test-isolation R3/R4 on the added PGLite held-file test. The :433 rethrow and its test were reverted, so
  the held silent 0 stays (Named limits 14 (a)); the whole run repeated green (`evidence/s10b-a2/run1-held/`).
- 10b A': the folder-rules refusal is proven at engine level (hybridSearch) only; MCP search on Rust stops earlier at
  readPageTrustRows (carry).
- 10b B: the first full gate (tree 9021e2a8b6) was RED: gate 3069 pass / 2 fail (test/rust-engine-member-access.test.ts
  "every served member is in the engine member table", test/rust-engine-store.test.ts "every served member is a row of
  the member table") and guards 623 / 1, overall rc=1. Cause: exporting poolArgs from pool-pairs.ts made it a store
  member (index.ts imports the file as a namespace). poolArgs moved to fact-pool.ts, the mutants were rerun on the final
  file and the whole run repeated green (`evidence/s10b-b/run1-poolargs-member/`). In that run's targeted list,
  test/managed-sync-drain.test.ts ("a transaction open elsewhere in the cluster ... does not keep the drain from folding
  its stamp") failed once; it passed in run 2 and B does not touch sync. Flaky, recorded.
- 10b B: proven at engine level only; MCP recall on Rust still stops at readPageTrustRows on journal head.

## Master and part 8 notes (-72 INFO, no action)

- -77 MERGE NOTES:
  - dc8a18d041 doc lines (RUST_STORE_CRATE_BOUNDARIES.md): doc lines conflict with carry/part 8/trunk/master; regenerate from the merged tree with --edges, never hand-merge.
  - d8a31de481: master journal.ts:250 still uses executeRaw, so at the master merge the test keeps the journal/trunk form
    (test/persistence-reconcile.test.ts wraps readWriteRequest).
  - key_registry (-78 A, 2fee37ea18): facts.rs equals 3014436d18 (722d4446f3); carry and part 8 carry the same facts.rs
    test-mod line; at the merge take journal's placement (end of file).

- -75 MERGE NOTES:
  - confirming-reads.ts holds the listWithdrawalChunks, deleteChunksForPages, hasLiveFileBackedPage and
    listSimilarActiveFacts local-only reads and the appendFactForgetReason confirming read. When a master or trunk
    merge brings owner-ipc/typed-member-classes.ts, move these entries there and drop them from confirming-reads.ts.
  - CORRECTION (-77): carry = vorflux/c1-carry bbd84298c9. "5b5c5174be" was a typo for 5b5c5174bc, an ancestor of
    bbd84298c9; use bbd84298c9 in every merge note.
  - Carry bbd84298c9 also edits confirming-reads.ts: hand-merge it in the merged-tree run and keep both sides.
  - k1 dead imports: carry bbd84298c9 + journal auto-merge facts/withdrawal.ts; typecheck it in the merged-tree run.
  - master's recordFactWithdrawal sets opts.commitMeta.found (master :119, :133, :137); the merge must keep it.
  - master is 9646263d7e. #11493 (fd183a15de) rewrote the ambiguousFenceMatchesWithdrawal and withdrawalDates SQL
    (about :205-250, carry's region; unpivoted fact_hash keys, `subject = ANY(ARRAY['*',$3])`). master and journal now
    conflict in withdrawal.ts; at the merge the typed members must carry the #11493 SQL.
  - Carry bbd84298c9 serves getChunkWindows excludePrivate.
  - INIT reference for the merged-tree proof: `init --pglite --db-only`.

- master is 9f0d0dcdc8. #11807 adds migration v351 (table conversation_publication_clock) and new raw SQL:
  facts/conversation-publication.ts raw baseline 15 -> 17; facts/forget.ts 2 -> 3 (executeRaw at :127, :199, :225).
  These are likely new Rust stops on remember, extract-conversation-facts and forget. Not merged. At the next master
  merge (only when the lead asks), name or cover each one and report the owner per file on master, carry and journal.
- Master-merge list, named limit (-73): `forget --purge` is not a C1 verb case; it is not ported or tested on Rust here.
- Master-merge note (10k): facts/withdrawal.ts has 13 executeRaw on journal and 15 on master, so a master merge does not
  fix the forget stop.
- Part 8 PR 11810 is CLOSED without merge (bake-off GBRA-108). The merged-tree base is vorflux/part8-preserve-760e06551d
  = 3014436d18 (224f458531 + master 83014ab14e merge + the doc-totals fix). The merged-tree run is a LOCAL PROOF ONLY
  until the bake-off result. Part 8 relays and the 3 hand steps stay dormant.
- origin/vorflux/c1-carry moved to 61aaa0029c (was 82e2368237 at -72).

## Machine notes

- Postgres docker at 127.0.0.1:55432 (trust auth): gbrain_test, gbrain_test_g0..g3, gbrain_test_mut.
- Addons: journal /var/tmp/addons/gbrain_engine.d8a31de4.node (from d8a31de481, `bun run rust:build`; was d938fc48); carry /var/tmp/addons/gbrain_engine.carry77f3.node
  (`bun rust/scripts/build.ts` at 77f3f54510).
- Disk (-77): /code was full (98G, 0 free; `evidence/sbfix/df-before.txt`), which made the addon links fail with "ld
  terminated with signal 7 [Bus error]". rust/target was 80G. Removed: `cargo clean --profile dev` in rust/ (78.9GiB,
  twice; the first cargo test refilled it) and `git worktree prune`. After: /code 15G used / 79G free
  (`df-after-clean.txt`). The store tests (279 binaries) need about 92G, so cargo test runs with
  `CARGO_TARGET_DIR=/var/tmp/j14/cargo-target` on the root fs; deleted after the -78 A cargo test (/ 159G -> 67G used). No cited evidence and
  no runner was deleted; the bun cache was kept.
- Runners (-77): gate.sh and run1a.sh take `ADDON=` (default d938fc48), run1a.sh takes `TMO=`; related-sb.txt is the
  gsb related list.
- Lane 14 compaction count at handoff: 32 (more after; rotated at -81). No subagents used.
- Rotation -81: everything under /var/tmp (worktrees wt-merged with uncommitted M2, wt-c1conf, the addon
  /var/tmp/addons/gbrain_engine.d8a31de4.node, scratch/lead-msgs.txt, the Postgres container pg17j14) is local only and
  does not carry over. Cited evidence under `evidence/` is pushed; the merged trees are not.
