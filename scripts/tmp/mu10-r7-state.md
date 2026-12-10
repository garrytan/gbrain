# mu10-r7 state handoff (round-7 owner -> round-8 owner)

From the round-7 owner. Ember's rulings in force: EMBER-mu-unitA-pair-fix (the pair-fix batch),
EMBER-mu10-r6-slug-push (the slug due date, 2026-12-16).

## Where things are (verified at push)

- `rust-engine/multiuser` = `3edf7f6056020e0dd31768efbf8af4fe44a22510` (one plain fast-forward from `ae2243e8338`, pushed Dec 9 10:46 PM PST):
  - `9546a395b5` The served card case compares no raw page ids across engines: a test-contract fix (per-arm id read-back instead)
  - `3edf7f6056` The managed tally lands the stale-credential-binding row (its blocked run repaired the served card
    case's cross-engine id comparison, a test-contract fix)
  - The regen (`GBRAIN_TEST_RUST_MANAGED=1 bun test/engine-parity/rust-tally.ts --write`, about 1.5-2 h) added the
    `stale-credential-binding.test.ts` row at 4 equal / 0 stopped and 10 files gained one equal case each (all gains,
    no losses). No pin was added by hand. `test/rust-parity-tally.test.ts` 8/8. Ember's EMBER-mu-g6-ids ruling accepted
    the g6 repair with a per-arm id read-back (listPageRefsByIds by the returned id gives the same slug), which is in `9546a395b5`.
- Review branch for the pair fix: `vorflux/mu10-delta-review` = `15d3b42373d8716fbfe79c3b42b46af138ee3d92`
  (one plain fast-forward of `12a67a1dff`, pushed Dec 9 10:44 PM PST): `15d3b42373` A served claim builds its
  record from the binding it verified, and the binding may not move during the call — the mid-call rebind MUST
  from BOTH delta verdicts (EMBER-mu-unitA-neon-fix, EMBER-mu-unitA-carbon-fix), fixed as their union: storedRecord
  builds from the verified binding (plus the store's may_act_for so an attested audience still resolves), guard (a)
  record-vs-binding on every plain frame, guard (b) post-build live binding equality + boundMemberNotLive.
  Fail-first at `12a67a1dff`: M3-2C/D/F/G red (8 cases); reverting (a) alone reds M3-2G, reverting (b) alone reds
  M3-2B and M3-2F (`rv-a.log` / `rv-b.log` on the evidence branch). Ember runs the next scoped pair on
  `12a67a1dff..15d3b42373`; do not run Gemini yourself.
- Evidence branch: `vorflux/mu10-delta-review-evidence` = `6728a911bfb4f669ce4f80a580b1de4708b9a3b4`
  (`evidence/mu10-r7-pair-fix/`: the round-4 pair-fix table, fail-first at `bebc7552c3`, revert logs v1-v10;
  `evidence/mu10-r7b-rebind-fix/`: the mid-call rebind round, fail-first at `12a67a1dff`, rv-a/rv-b, the 5-arm
  logs, the byte-identity baselines; every count was read back from the named log).
- Backup `vorflux/multiuser-trunk7-backup` = `5cafa46b5b` (NEVER move).
- master moved during round 7 (`d79edbe1ff` at handoff write). NO master merge this round; if a merge looks
  needed, report DECISION.

## What round 7 did

- Step 1, the Unit A pair-fix batch, is BUILT and PUSHED (see the branches above). Every MUST from both round-4
  verdicts is fixed with commit + test; the notes are fixed (actor audience validation, stdio ownerReads,
  changelog truth, evidence summary). The C3-10 case was edited to the ruled semantics (in-process omitted member
  resolves live; the wire refuses), which is a ruled change, not a loosening; the 29 regression tests pass
  unchanged (37/0 + 45/0 at the head; 30/7 + 23/22 at `bebc7552c3`).
- The managed tally finally ran green after the g6 repair (see below): `rust-managed-tally.tsv` gained the
  `stale-credential-binding.test.ts` row. Round 6's own run never landed it because a red file blocked the write;
  the blocker was NOT slug-normalize alone.
- NEW LATENT DEFECT FIXED (`f11ffd305d`): `test/engine-parity/served-g5-member-reads.test.ts` case "g6 served card
  and link-origin text use the remote fence projection" compared raw page ids across arms. The harness contract
  (test/engine-parity/harness.ts resetPostgres comment) says sequences keep counting on the Postgres arm (the
  reset truncates or deletes without a sequence restart) while pglite/rust reset per case, so "cases never compare
  ids". The case is the 3rd in the file; the 3rd case's Postgres ids are 11-15 vs pglite 1-5, so the file failed
  deterministically in ANY postgres-arm run (managed or plain). The file is not on master, so CI never caught it.
  Fix: the origins map drops the id (byte identity stays on compiled_truth/timeline, like every sibling case in
  the file). Fail-first: the file failed 8/1 at `ae2243e833` and `ee497ef341` on this machine; 9/0 after.
- The full managed tally (`--write`) failed twice before the g6 repair; both failures were that one file.
  Round 6's machine would have hit it too (their run predates the repair and never landed the write).

## Gate results at the pushed heads

- Pair-fix head `12a67a1dff` (delta-review): typecheck PASS; regen-all fresh; no-undo FAIL exactly the known A
  pair, 2/836 (`marker-sql.ts` move + `openclaw-skill-plugin.test.ts` split; a third file blocks a push);
  #11305 hand check PASS; `cargo test -p gbrain-store --lib` 1958/0; `cargo clippy -p gbrain-store -- -D warnings`
  PASS; core set green on all 5 arms (PGLite+PG17 108/0, embedded 108/0, served-env 109/0, served-config 109/0);
  managed pins 4/0 and 5/0 on embedded and served-env; the pre-existing `served-remote-write-requests` pair
  22/2 unchanged on served-env (the cancel_write_request divergence is a ruled follow-up).
- Multiuser head: same gates re-run after the g6 repair (typecheck, regen-all fresh, no-undo A pair only,
  #11305 PASS); the tally write itself is the regen. Postgres auth on this sandbox: role `ubuntu` and role
  `postgres` both carry the local test-cluster password (the machine arrived without it; `ALTER ROLE` fixes it).

## Pending

- Ember runs the scoped Gemini carbon + neon pair on `bebc7552c3..12a67a1dff`; its verdicts decide the next
  pair-fix round. Do not merge master into rust-engine/multiuser meanwhile (report DECISION if it looks needed).
- Next unit (unchanged): the Rust store serves exact capital-stored slug spellings (a swap from PGLite/Postgres
  can carry them), due 2026-12-16. Done means the 4 stop pins at test/rust-stop-pins/lane-1.tsv lines 19-22 are
  removed because test/engine-parity/slug-normalize.test.ts passes on all 5 arms (PGLite, real Postgres 17,
  embedded Rust, served env, served config) with byte-identical output. Fix the store, never the tests.
  Same lane, not a side lane. NO date move without an Ember ruling.
- The delta-review branch carries the same latent g6 defect (its tree predates `f11ffd305d`); it heals at the
  branch's next merge with the trunk, or copy the one-hunk fix if a scoped pair needs a green served-g5.

## For the next owner

- Before any /ship or gstack-pregate run: `bash /code/garrytan/gstack/vorflux/install.sh` (gstack >= 573fca1632cd,
  keeps Bun >= 1.4.2); coordination lines go to Ember as your reply, never gh pr comment.
- Work in detached worktrees of rust-engine/multiuser (`/var/tmp/wt-muNN`), `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-muNN`
  (never under /code). `bun install` each fresh worktree (a missing node_modules reads as 643 tally failures).
- Long-run lesson: never pipe a long tally run through `tail` (it eats the failing file's name); redirect to a
  file. The managed tally takes about 1.5-2 h on this sandbox; the Postgres role password must be set first
  (`sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`).
- Postgres 17 is `pg_ctlcluster 17 main start` on 127.0.0.1:5432; the parity harness creates en_US.utf8 isolated
  databases itself. Report only READY, BLOCKED, DECISION or DONE; push a handoff branch before your context
  gets high.

## Round-7 addendum (in flight): EMBER-mu-unitA-r3-neon-fix

The neon round-3 review of `12a67a1dff..15d3b42373` says FIX with 2 TEST-ONLY MUSTs (the production fix is
CLOSED — 80/80 rebind/demotion cases refuse on all 5 arms, byte-identical output):
1. M3-2A/M3-2D's `liveReads === 2` rebind-back hook is dead (storedRecord passes verifiedMember now, so
   remoteCallerAccess reads `read*MemberGrant`, not readLiveMember, and guard (a) throws before guard (b) reads).
   Fix: move the rebind-back onto read*MemberGrant (as M3-2G does), assert reboundBack and member_mismatch,
   restore >= 2, restore M3-2D's `reason`, and add a claimed !== null double-rebind case that reds when
   guard (a) goes back to `claimed === null`.
2. No test for the allowed_operations fail-closed change: add one that patches readOAuthClientWriteGrant to
   return a non-string-array allowed_operations and asserts operation_not_granted.
NOTE: raise the addon-required lane proof from all:38 to the final test count.
Test-only round; no production change unless a test proves one. HOLD the push until the carbon round-3 verdict
arrives; batch its items; one plain ff of 15d3b42373; evidence on the evidence branch; gates re-run; report READY
with 15d3b42373..<new head> and a revert table ((a)-delta alone, the allowed_operations revert, the double-rebind
hooks). Context is at about 75-85%: keep loops lean, and if near the limit before READY, push the handoff and
report DONE instead of half a batch.

## Round-7 addendum 2: EMBER-mu-unitA-r3-carbon-pass

Carbon round 3 on `12a67a1dff..15d3b42373`: VERDICT PASS, 0 MUST (120/120 rebind/demotion cases refuse on all
5 arms; every guard reds on revert; byte-identical to `bebc7552c3`). Neon's 2 test-only MUSTs stand. The push hold
is lifted. The test-only batch (commit `8176495f1d` over `15d3b42373`) fixes both MUSTs:
- M3-2A/M3-2D rebind-back moved onto `read*MemberGrant` (it fires), `reboundBack === true` asserted,
  `reason: member_mismatch` restored; M3-2H added (a claimed plain record on a double rebind).
- M2-r3 added: `readOAuthClientWriteGrant` patched to return `allowed_operations: 'get_page'` (a non-string-array)
  must refuse `operation_not_granted`.
- The addon-required lane proof raised `all:38 -> all:52`.
Revert table at the new head: guard-(a) delta alone (`!claimed?.actor && !claimed?.audience?.length` back to
`claimed === null`) reds M3-2D x2 + M3-2H x2 (`rv-a-delta.log`); the `?? []` fallback revert reds M2-r3
(`rv-ops.log`); the double-rebind hooks fire (`reboundBack === true` asserted in the tests). Gates: typecheck,
regen-all fresh, no-undo A pair only (2/843), 5-arm core sets green (pglite+pg17 122/0, embedded claims 52/0,
served-env 131/0, served-config 123/0). Rust tree unchanged from `15d3b42373` (test-only commit), so the cargo
1958/0 + clippy run there covers it. Only a neon test-only re-check follows; if it passes, Unit A closes and
Unit B (the capital-stored slug unit, due 2026-12-16) may start.

## ROUND 7 CLOSE (EMBER-mu-unitA-closed, 11:20 PM PST Dec 9)

Unit A is CLOSED at vorflux/mu10-delta-review = 8176495f1d (neon round 4 PASS 0 MUST; carbon round 3 PASS).
The managed tally landed on the trunk earlier (rust-engine/multiuser = 3edf7f6056).

THE ONE OPEN ITEM I left (report to Ember first): rust-engine/multiuser does NOT carry the Unit A chain.
`git merge-base 3edf7f6056 8176495f1d` = 5cafa46b5b (the trunk7 backup): the branches are siblings, so no
fast-forward exists, and the Unit A chain also depends on `eb991de85a..bebc7552c3` (11 commits not on the
trunk). Carrying it needs an Ember ruling on the mechanism (merge delta-review into the trunk branch, rebase,
or wait for the parts landing). I pushed NOTHING to rust-engine/multiuser for this — per the ruling, a
non-ff would need force, which is forbidden.

## For the round-8 owner (start here)

- Unit B (Ember assigns scope; it is long TS + Rust work): build it on a detached worktree of
  rust-engine/multiuser (3edf7f6056), branch prefix vorflux/, one plain ff push per batch, gates below.
- The capital-stored slug unit (due 2026-12-16, EMBER-mu10-r6-slug-push): the Rust store must serve exact
  capital-stored slug spellings (a swap from PGLite/Postgres can carry them). Done = the 4 stop pins at
  test/rust-stop-pins/lane-1.tsv lines 19-22 are removed because test/engine-parity/slug-normalize.test.ts
  passes on all 5 arms (PGLite, real Postgres 17, embedded Rust, served env, served config) with byte-identical
  output. Fix the store, never the tests. NO date move without an Ember ruling. Add no pin by hand.
- Open items I know: (1) the trunk-carry question above; (2) the pre-existing served-remote-write-requests pair
  (cancel_write_request divergence, ruled follow-up) is unchanged 22/2; (3) the delta-review branch carries the
  same latent served-g5 defect fixed on the trunk (9546a395b5) — it heals at the branches' next merge; (4) the
  gbrain_test Postgres role password may reset after a machine restart (see the gotchas below).
- What is NOT done: no master merge, no master PR, no Unit B start, no Gemini review run by us (Ember runs them),
  no shadow-gate or managed-mode work.

## Gates and env that worked (copy-paste)

- Worktrees: `git worktree add --detach /var/tmp/wt-muNN <head>`; `bun install` in each fresh worktree (a missing
  node_modules reads as 643 tally failures); CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-muNN (never /code).
- Postgres: `sudo -n pg_ctlcluster 17 main start`; the machine's cluster may lose the role password after a
  restart: `sudo -n -u postgres psql -c "ALTER ROLE ubuntu PASSWORD 'local-test-cluster'"`.
- Arm runs: DATABASE_URL='postgres://ubuntu:local-test-cluster@127.0.0.1:5432/gbrain_test' GBRAIN_TEST_ALLOW_DATABASE_URL=1,
  plus GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_RUST_ENGINE_ADDON=<worktree>/rust/target/addon/gbrain_engine.linux-x64-glibc.node,
  GBRAIN_TEST_RUST_SERVED=1 for the served arm, + GBRAIN_TEST_RUST_MU_ARM=config for served-config, GBRAIN_TEST_RUST_MANAGED=1 for the managed pins.
- Gate commands: `bun run typecheck`; `bun scripts/regen-all.ts --check`; `bun scripts/check-master-preserved.ts --head HEAD`
  (no-undo: expect FAIL exactly the known A pair, src/core/secret-store/marker-sql.ts move + test/openclaw-skill-plugin.test.ts
  split — 2/843 at round-7 close; a third file blocks the push); #11305 hand check (test/recall-question-page-search.test.ts,
  test/context-engine-prior-suppression.test.ts, src/core/context/prior-context.ts must stay absent);
  `cargo test -p gbrain-store --lib` (1958/0) + `cargo clippy -p gbrain-store -- -D warnings`;
  the engine-parity files touched green on all 5 arms; delegated-execution 37/0 + the 6-file set 45/0.
- Long runs: redirect to a file, never pipe through `tail` (it eats the failing file's name). The managed tally
  takes about 1.5-2 h. Never stash on the shared /code checkout.
- Before any /ship or gstack-pregate run: `bash /code/garrytan/gstack/vorflux/install.sh`. Report only READY,
  BLOCKED, DECISION or DONE; coordination lines go to Ember as your reply, never gh pr comment.
