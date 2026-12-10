The optional Rust engine now serves 54 more typed members with the same answers as PGLite and Postgres, so 74.9% of the engine contract runs on it. Recall rows keep their fence fields, remember and forget read the owner-identity bindings, a purged page's version change reasons stop leaking, and embed --stale --facts works again with the Postgres anti-join fix. Nothing to do on upgrade; the Rust engine stays off by default.

## What changed

**Typed members on all three engines (PGLite, Postgres, Rust).** 33 fact-and-repair members ("Own-33") and the 21 manifest members with no prior contract ("Exact-21") now run as typed engine members everywhere: conversation fact windows, embedding install, fence cells and hold rows, the fact supersede link, the held-move and lock reads, the supersede/withdrawal/purge-effect writes, and the repair members `gbrain repair` applies (supersede, link-struck, restore, re-date, detach) plus the take supersession. Their exact master SQL and bind shapes are pinned, every member has fail-first parity tests on all three arms, and the parity cases now compare full rows across arms — exact JSON, Date instances and row order, with only ids and timestamps normalized by name.

**The embed --stale --facts fix.** The stale-fact embedding census, batch and install statements return to master's exact shape from the Postgres timeout fix (#11356): the OFFSET-0 fingerprint lateral, the one-anti-join-per-fingerprint withdrawal guards and the batch's not_withdrawn column. A review round caught this branch's flat rewrite re-introducing the per-pair fingerprint recompute the timeout fix removed, and the 35 embedding tests it broke pass again.

**The fence-field fix.** Rust recall rows preserve the fence fields (the 7.4 repair), so a recall over the Rust engine reports the same fenced fact rows the SQL engines do.

**The owner-identity privacy fix.** The first-day fact bindings — the reads a remember, a retire and a forget use (withdrawal claim, lexical contest candidates, restated private copies, write receipt, member-page withdrawal, fact visibility, replacement target, forget lookup) — are wired on all three engines, so the owner-identity privacy rules apply identically wherever the brain runs.

**The refusal loss table.** 51 forwarded writes whose lost response no public read can verify are inventoried in the owner-IPC confirming-reads table; 46 of them answer "operator inspection required" and never promise a retry (the people-promotion and no-op-settle writes joined the set a review round found unlisted), and the five lock members advise that a rerun repeats nothing instead of entering the operator set. The operator-inspection set is pinned at 46, and an integrity test keeps every advice row either in the operator set, a safe rerun, or naming real read members.

**The capability floor.** A capability is reported only when every member classed under it is served, which is why the floor can only lose capabilities; `test/rust-engine-capability-classes.test.ts` pins that floor again at runtime (its restoration condition — the typed members of the part this builds on — is now met), checking that every `implemented` member exists at runtime, that every refusal names its exact capability, and that every reported capability is fully served.

**The type-group move.** The decide members moved to their own engine-member type group and the new rows live in class-body form on the engines' type groups, keeping every engine file under its committed size ceiling (no ceiling was raised).

**The Chronicle pin updates.** The Chronicle retirement mirrors (completed-retirement/supersession mirror, executor discovery retirement, retired filtering) are served as typed members on all three engines, with the executor SQL pin and the parity coverage rows updated to match. The 5.10 publication closure is not imported; Chronicle 8.7 remains a named loss.

**Track 2 conversion of 33.** The 33 members' raw SQL in `src/core` moved behind typed engine methods; the raw-SQL ratchet baselines shrink to the counts that remain, and the callers that no longer write directly left the write-attribution and write-gate inventories.

**Quiet shadow sessions.** The follower's write map returns master's bumpPageRetrievals row and the six read-only member rows a recovery pass on this branch had dropped, so a quiet serve session keeps its coverage watermark instead of re-running a full pass.

**People-promotion receipts.** Wiring the people-promotion receipt on `deletePages`/`purgeDeletedPages` is a named backlog item, not part of this change.

## Why

The Rust engine is becoming the zero-config default for new brains. It gets there one subsystem at a time, with byte-identical answers to the SQL engines proven by parity tests on every member; this part closes the fact, repair and Chronicle-retirement families so recall, repair and purge flows work the same on any engine.

## Blast radius

Engine-internal: the typed members run behind the engine flag and change no engine default. The restored PostgresEngine facade rows return members an earlier recovery on this branch had dropped (Postgres answered `undefined` where PGLite served the member). The store crate's domain boundaries stay under the frozen allowance (683 module pairs, shrink-only; two freed pairs removed). The seed-format v0.60.766 comparison names the fact write-token stamps as this build's own records. The Rust batch of the stale-fact embedding scan answers not_withdrawn for every returned row, matching master's SQL semantics (the scan drops withdrawn facts before they become rows). The serial-test lane's four embedding-install files exit non-zero on machines with ambient embedding keys configured (their tests pass; reproduced on master) — an environment artifact, not from this change.

<details><summary>Agent notes</summary>

## Approvals
| Ask | His words | By | Scope |
|---|---|---|---|
| Rust engine part PRs at about 15K source lines, parity-gated, byte-identical output, reviewer-merged | "Do it" (Dec 2) | Owner go-ahead | The Rust engine plan of record (internal/docs/designs/RUST_ENGINE.md) |

Opened by Ember through the sandbox's GitHub login; GitHub shows the repository owner's account as the author.

### Testing

- `bun run verify`: 111 checks pass, 0 fail (1 designed skip).
- Part 7 parity on all three arms (PGLite, Postgres 16 + pgvector, Rust addon): Exact-21, facts, repair33, checkpoint, replay, first-day bindings, chronicle backfill, seeded-embedding-withdrawal — all green, full-row comparison, every fix fail-first.
- `scripts/ci-census-tests.sh --run 1 2` and `--run 2 2`: green.
- `bun run check:regen-all`: all 26 generated artifacts fresh (goldens regenerated deliberately over this tree).
- Typecheck green (`NODE_OPTIONS=--max-old-space-size=12288`).
- `bun scripts/check-master-preserved.ts`: PASS (0/38 master commits with unapproved tree differences).
- Store-boundaries check: ok (546 files, all on the allowlist; its 281-test suite green). `cargo fmt --check`, `cargo clippy --all-targets --locked -- -D warnings`, `cargo test -p gbrain-store --lib` (1731 pass), the pathological suite (947 tests) and the fact-embedding serial/oversized/truncation/antijoin/backfill suites: all green.
- The embed-11350 antijoin plan test passes on both Postgres and PGLite. The shadow serve short-session suite (which the write-map regression broke) passes on the CI-pinned Postgres image.

### Size

Source lines vs master (tests and fixtures excluded): +4,324 / −906. Inherited lines vs master: 0 (the part-6 head this branch built on is already in master's history). Test lines (+5,459) do not count toward the cap.

### Review evidence (two-model, round 1 at the pre-fix head)

- Gemini carbon: 3 MUSTs — the embed --stale --facts statement rewrite (fixed: master's #11356 statements restored byte-exact, not_withdrawn on all three arms, the moved module keeps them outside the engine-sql dynamic-SQL scan as master did, and the raw-SQL ratchet row names the move), the rule409 surface census (fixed: six Chronicle members allowed by name), the seeded-embedding-withdrawal lane (fixed: moved under test/engine-parity/, REQUIRE guard added, stress repro fails loudly now). 1 NIT bundle — first-day methods list, repair33 afterAll gates, wall-clock decay: all fixed; the keyless-remember raw_sql stop is expected by name on the Rust arm (master's remember path still runs one raw read there; converting it is 7b's Track 2 work).
- Gemini neon: 7 MUSTs — the seeded lane (same as carbon), strict typed-refusal handling in first-day and chronicle parity (fixed), full-row comparison across arms (fixed) including the scanUnfencedFactRows Date-vs-string bug (fixed with the withDates codec), the pruneHoldingPageVersions newest-5 assertion (fixed), the maxConversationRowNum empty-page null (fixed), the owner-IPC advice integrity (fixed: the six unlisted members joined the operator set, pin 46), the repair33 afterAll arm gating (fixed). Mutant table: TS-02, TS-08, TS-12, TS-13, TS-15, TS-16, TS-17 and RS-02 each re-injected red and reverted green, caught by the named tests in this push.
- Why check-master-preserved missed the embed SQL undo: the checker compares blobs on paths that differ from master; the flat statements lived on a new path it had no baseline blob for, so no old blob matched — the ratchet pin now holds the composed master text itself.

</details>

