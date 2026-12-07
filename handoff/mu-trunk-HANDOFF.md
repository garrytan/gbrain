# Handoff: multi-user Rust trunk (rust-engine/multiuser), garrytan/gbrain

Written at the rotation boundary set by EMBER-rotate-mu2:1115-PST (Sun Dec 6, 11:15 AM PST).
Written: Sun Dec 6, 2026, about 6:20 PM PST.
The successor owns `rust-engine/multiuser`. Ember is the user. Reports to Ember are only READY, BLOCKED, DECISION or DONE.

## 1. Current state

- rust-engine/multiuser = 0d354f91c2b6be70d0f4b3fdab78658a241678ab. Both deliverables of Sun Dec 6 are pushed as plain fast-forwards:
  - Main-sync (EMBER-mu2-mainsync:0815-PST): 7b24fb40ad..4f0855b1af at 2:58 PM PST. Commits: merge 08f4f0b68d (rust-engine/main c75cce9076 into the trunk), regen 0477771131, pool-weights fix 4f0855b1af. CI on 4f0855b1af: CLI parity 47713311132 SUCCESS, self-check 47713311191 SUCCESS.
  - Disabled-member (EMBER-mu-disabled-member:0409-PST): 4f0855b1af..0d354f91c2 at 6:11 PM PST. CI on 0d354f91c2: CLI parity 47733939428 SUCCESS, self-check 47733939385 SUCCESS (read 6:55 PM PST).
- Gate on 0477771131 (main-sync): cargo fmt/clippy/clippy_sim/test/test_mu/test_cw/test_sim all rc=0; Bun gate 137 steps rc=0; sweep 375 files 7137 pass 1 fail (test/scripts/rust-engine-addon-shards-workflow.test.ts: main's new pool-weights table lacked 18 trunk lanes; fixed by 4f0855b1af with the 30 s default weight, 20/0); parity 631/631 files 4081 pass 0 fail, Rust arm 3930 equal 82 stopped; self-check shards 316+315 files 0 failed 0 mismatch.
- Gate on 0d354f91c2 (disabled-member, includes 4f0855b1af): Bun gate 137 steps rc=0; sweep 375/375 files 7138 pass 0 fail; parity 632/632 files 4087 pass 0 fail, Rust arm 3936 equal 82 stopped; self-check shards 316+316 files 0 failed 0 mismatch; typecheck, verify, CLI parity 48/0, access guards, regen check all rc=0. cargo not rerun (no Rust change after 0477771131).
- Disabled-member fail-first: test/engine-parity/disabled-member-writes.test.ts 2 pass 4 fail on PGLite, Postgres and Rust before; 6 pass 0 fail on each after (Rust 6 equal, 0 stopped). Logs: /var/tmp/l4reds/dm-failfirst-*.txt and /var/tmp/l4reds/dm7/.
- Named loss on the disabled-member head: rust-managed-tally.tsv has no row for disabled-member-writes.test.ts. The managed regen was killed at its 90-minute cap (581 of 632 files). No CI lane or gate runs the managed tally. Rerun `GBRAIN_TEST_RUST_MANAGED=1 bun test/engine-parity/rust-tally.ts --write` (about 100 minutes) at the next regen; it is on the should-fix list already.
- The gate script was made resumable after two machine restarts (GATE_RESUME=1 skips rc=0 steps and finished sweep/parity files).

## 2. Branches and head SHAs

| Branch | Head SHA | Where | Note |
|---|---|---|---|
| rust-engine/multiuser | 0d354f91c2b6be70d0f4b3fdab78658a241678ab | origin | the trunk |
| rust-engine/main (base of the last sync) | c75cce9076c3f7904c038c7b87e30f9d8023a921 | origin | merged into the trunk by 08f4f0b68dc0cf22e543f1b0b24233674c804b70 |
| rust-engine/mu-rhk-repro | cee5293735c0aaf391132b68d931d240acc57623 | origin | rhk flake repro (forces the redacted-facts fenced-row flake on the Rust multi-user arms) |
| vorflux/mu-mainsync5 | 4f0855b1af2b754396041cf56a986ff0a073436f | origin | main-sync: merge 08f4f0b68d + regen 0477771131 + weights 4f0855b1af; on the trunk |
| vorflux/mu-disabled-member-ms5 | 0d354f91c2b6be70d0f4b3fdab78658a241678ab | origin | disabled-member fix on the main-synced head; on the trunk |
| vorflux/m8-m9-extract-stubs (L4 lane) | 4ff8cc2cc1 | origin | accepted L4 lane, not merged into the trunk |
| vorflux/mu-guard-config | 97075a9c6c | origin (pushed at handoff; was local-only) | old superseded work (shadow follower / share-locked config read); not on the trunk as these commits; review before reuse |
| vorflux/mu-sync4 | 0ad4744542 | origin (pushed at handoff; was local-only) | old superseded main-sync attempt (merge of rust-engine/main 7a0a6590c9); keep for history only |
| rust-engine/mu-a1-guards-g4 | 6ea35190a184d52bd054d2ef6e023044b7ccc4cf | origin | g4 intake, queued (section 4) |

Main-sync merge commit 08f4f0b68dc0cf22e543f1b0b24233674c804b70 has parents 7b24fb40ad890e556d39db60d9b9f0510d4d469a (trunk) and c75cce9076c3f7904c038c7b87e30f9d8023a921 (rust-engine/main). The merge body lists every conflict decision.

Stale branches to delete with the dedicated tool (never `git branch -D` from bash): rust-engine/mu-mastersync3, rust-engine/mu-mastersync4, rust-engine/mu-askb-merge, local vorflux/mu-disabled-member, and vorflux/mu-mainsync5 plus vorflux/mu-disabled-member-ms5 after both land on the trunk.

## 3. Open asks and pending checks, with dates (all PST)

- CI on 0d354f91c2 (disabled-member head): CLI parity 47733939428 SUCCESS, self-check 47733939385 SUCCESS (read 6:55 PM PST). If either run fails: ONE BLOCKED + ONE fix, no rerun.
- L4 lane merge (4ff8cc2cc1 into rust-engine/multiuser, plain --no-ff, full gate on the merged head): the trunk owner's call. The lane gate at 6e0b80abdd is green (4:47 PM PST Sun Dec 6). Not started by this session.
- rhk fix A + T1 + T2: READY Mon Dec 7, 12 PM PST. Repro branch rust-engine/mu-rhk-repro cee5293735.
- B1 cut DECISION: Mon Dec 7, 4 PM PST.
- Must-fix B2 (with owner_only commit recheck) and F2: Tue Dec 8, 6 PM PST. Must-fix C2 and D2: Wed Dec 9. Done on the L4 lane (on top of 4ff8cc2cc1) or on a fresh branch from rust-engine/multiuser if the lane is merged first.
- Must-fix A and B: on the L4 lane (3f7fcfd0d5, 6e0b80abdd); open until Ember verifies at the lane READY (Ember accepted the lane READY at 2:50 PM PST Sun Dec 6).
- g5 (M13 fix C and the g5 open items): 6 PM PST Wed Dec 9.
- T3 (pin-project-lite bump, cargo-deny clean): before any multi-user PR to master.
- Next rust-engine/main sync: merge base is now c75cce9076 (Sun Dec 6); limit 24 h.
- Ask the L4 repro (disabled-member): not obtained; the L4 session f5393a5c is unreachable.

## 4. Remaining deliverables

1. Main-sync and disabled-member are both pushed (section 1). Both CI reads are green.
2. rhk fix A + T1 + T2: Mon Dec 7, 12 PM PST.
   - T1: schema repair migration for brains at >=350 missing persistence_effects_unfinished (idempotent; a test upgrades a >=350 brain without the index; fresh-schema bytes unchanged).
   - T2: PR 11097 poisoning port to single_flight, set_transaction_read_only, rollback; a fail-first panic test per path.
   - The stdio resources/read case is already pushed (0a1f177f76, CI 47625143006 passed).
3. B1 cut DECISION: Mon Dec 7, 4 PM PST. Rust PR cap is about 15K source lines (tests and fixtures not counted). Each PR carries its parity tests in CI. Use the B1 carry list in section 6.
4. Master-gate MUST-FIX A and B (EMBER-L4-review5:1155-PST, 11:42 AM PST Sun Dec 6), both due Tue Dec 15, both block the multi-user master PR:
   - A: a labelled-only member on a non-default source may create a page only when a folder rule lists that member. If the operator removes the rule mid-call, the write does not re-check, so the page can land with no reader limit. Base put_page has the same gap (page-prepare.ts:1290 on e373bd9b59); the L4 stub path too. Fix: re-check the folder rule inside the write transaction. Fail-first on PGLite, Postgres and Rust. Privacy PR: same-day review by the named reviewer.
   - B: after a save, the trust-lowering + source-links step re-finds the page by name (enrichment-service.ts:364 on base), so a private page that replaced it gets lowered trust and the links. Fix: carry the saved page id. Fail-first.
5. L4 lane (EMBER-L4-ready:1205-PST, 11:56 AM PST Sun Dec 6): L4 rotated. vorflux/m8-m9-extract-stubs = 23610edb6a (ff from 11326280a2, real /ship receipt). L4 handoff: handoff/mu-l4-HANDOFF.md on vorflux/handoff-mu-l4 = 035511bc90. L4 successor session 1f4fb963-077c-479b-bec2-173acc780448 merges the trunk head into the lane with --no-ff, reruns the gate, and fixes master-gate A and B by Tue Dec 15. No PR to rust-engine/multiuser until Ember asks. Master-gate item: no CI run exists at the L4 lane head (test.yml runs only on master; dispatch is not allowed), so the full CI lane is required at the master PR (A1).
6. L4 lane update (EMBER-L4s-r1:1335-PST, 1:36 PM PST Sun Dec 6): vorflux/m8-m9-extract-stubs is now cd4fca390a, with trunk 7b24fb40ad merged --no-ff.
   - Must-fix A (3f7fcfd0d5) and B (6e0b80abdd) are reported done on the lane. Keep them OPEN until Ember verifies them at the lane READY.
   - NEW must-fix B2: federating a source during an import can expose an unlabelled member page. Base put_page has the same gap, and so does the stub path. One fix for both, due Tue Dec 15, fail-first on PGLite, Postgres and Rust. It blocks the multi-user master PR. Privacy PR: same-day review by the named reviewer.
   - Named privacy note: streamed uploads over the size limit skip the folder-rule recheck (upload-streamed, ingest-capture). It must be visible at the privacy PR review.
   - Named note: the fallback save skips the page.published belief ledger row (base does the same), due Tue Dec 15.
7. Trunk must-fix from the L4 review (EMBER-L4s-r2:1405-PST, 2:04 PM PST Sun Dec 6), both due Tue Dec 15, both block the multi-user master PR, both present on trunk 7b24fb40ad:
   - C2: the update path for an existing entity writes the timeline entry and backlink by slug with no recheck, so the write can land on a page the caller may not write or see. Fail-first test. Same follow-up as B and B2.
   - D2: backlinkCreated can show that a hidden target page exists (the backlink checks only one end). Privacy leak: fail-first test, and the privacy PR gets same-day review by the named reviewer.
   - MUST-FIX F2: extract_entities stores the caller's context text without screenWriteSecrets; the trunk stub path has the same gap; fail-first; same-day privacy review; due Tue Dec 15. B2 also covers a source turned owner_only during an in-flight write that is not rechecked at commit (one fix for put_page and the stub path).
- Trunk-owned reds from the L4 lane gate: cli-cold-start-registries (extra access-self-check.ts entry, red at 7b24fb40ad) and dispatch-response-meta: fix or carry.
- Named note: readback ignores the caller's view, so a member who creates a page under a rule that leaves them out gets page_not_found. No leak. put_page does the same.
8. Master-gate update (EMBER-L4s-final:1445-PST, 2:26 PM PST Sun Dec 6):
   - NEW MUST-FIX F2: extract_entities stores the caller's context text without the write-secrets screen (screenWriteSecrets). The trunk stub path has the same gap (unchanged from 7b24fb40ad). Due Tue Dec 15, fail-first test, same-day review by the privacy reviewer. It blocks the multi-user master PR.
   - Folded into must-fix B2: a source turned owner_only during an in-flight write is not rechecked at commit (put_page has the same gap). One fix for put_page and the stub path, Dec 15.
9. L4 lane accepted (EMBER-L4s-accept:1450-PST, 2:50 PM PST Sun Dec 6): vorflux/m8-m9-extract-stubs = 4ff8cc2cc1 (L4 handoff vorflux/handoff-mu-l4 = 376cdd9476, verified at origin 2:50 PM PST). It is a --no-ff merge on top of trunk 7b24fb40ad. Receipt (in the L4 session machine): /var/tmp/mu-l4/wt/.gstack/tmp/ship-receipt.md, base=rust-engine/multiuser, deferred=15, all mapped to rulings.
   - Must-fix A (folder rule rechecked in the write transaction) and B (saved page id carried) are on that lane.
   - The lane's full gate at 6e0b80abdd was pending (about 4:45 PM PST Sun Dec 6). Do not merge the lane before that gate line is green; Ember passes it on.
   - Open must-fix B2 (incl. owner_only commit recheck), C2, D2, F2, due Tue Dec 15, block the multi-user master PR under A1. They do not block the lane merge into rust-engine/multiuser.
   - Whether and when to merge the lane into rust-engine/multiuser: the trunk owner's call (plain --no-ff merge, full gate on the merged head, READY). The lane is based on 7b24fb40ad, so the merge also crosses the main-sync merge 08f4f0b68d.
10. Early-fix dates (EMBER-mu-earlyfix:1618-PST, 4:18 PM PST Sun Dec 6): must-fix B2, C2, D2 and F2 start early on the L4 lane after its 6e0b80abdd gate is green. B2 and F2 are now due Tue Dec 8, 6 PM PST; C2 and D2 Wed Dec 9. These dates replace Tue Dec 15 for those four. Merging 4ff8cc2cc1 is still the trunk owner's call at the 10 PM PST READY. If the lane is merged first, the fixes continue on a fresh branch from rust-engine/multiuser.
11. L4 lane gate green (EMBER-L4s-gate-green:1649-PST, 4:49 PM PST Sun Dec 6): the lane gate at 6e0b80abdd ended 4:47 PM PST: full unit 73643 pass / 28 fail / 1393 skip, serial fail 8; mode proof and self-check shards 1 and 2 at 0 mismatch; 5 of 6 serial reruns pass. Every red is carried, none branch-caused: the base-red list; cli-cold-start-registries (red at 7b24fb40ad, 2/1, the extra access-self-check.ts entry); dispatch-response-meta (trunk-owned, red again on rerun 6/1); the 6 Rust serial files (red without the addon, all pass in addon reruns). The lane diff (19 files) touches none of access-self-check.ts, cli-cold-start-registries or dispatch-response-meta.
   - Trunk-owned reds to fix or carry on the master-gate list: test cli-cold-start-registries (the extra access-self-check.ts entry) and test dispatch-response-meta.
   - The lane holds at 4ff8cc2cc1 (base 7b24fb40ad). The trunk head does not contain it. Merging it is the trunk owner's call.
   - The privacy fixes B2 (with owner_only), C2, D2, F2 go on top of 4ff8cc2cc1 as plain commits (B2 and F2 due Tue Dec 8 6 PM PST, C2 and D2 Wed Dec 9). If 4ff8cc2cc1 is merged first, they continue on a fresh branch from rust-engine/multiuser.
12. T3: pin-project-lite 0.2.17 is yanked. Bump it and get cargo-deny clean before any multi-user PR to master.
13. Queued, not dated: g4 intake (plain merge of rust-engine/mu-a1-guards-g4 6ea35190a1 after the B1 cut DECISION or when idle before it; review test/rust-served-a1-lock.test.ts:235 `(?!CallerAccess)` -> `(?!CallerAccess|null\b)`). g5 (M13 fix C and the g5 open items) is due 6 PM PST Wed Dec 9 from its own lane. Next master/main sync on the regular cadence (main-sync limit is 24 h from the merge base).

## 5. Terms, word for word

- disabled-member fix is fail-first on PGLite, Postgres and Rust, and reads access_members in the same transaction at authorizeWrite, authorizeStoredRequest and the journal admission guard, with the existing permission code
- named loss "207 of 289 remote reads are refused under a trust floor"
- carried fail trust-write-gate-drift (fix bcac1512c7 on rust-engine/main)

How the disabled-member fix meets the first term: `assertBoundMemberEnabled` runs at the end of the oauth_client and legacy_token branches of `authorizeWrite` (src/core/persistence/authority.ts). `authorizeStoredRequest` (authority.ts:232) calls `authorizeWrite` through `pipelined`. The journal admission guard (src/core/persistence/journal.ts:320) calls `authorizeWrite(tx, input.authority, input.operation, input.slug, true)` inside the admission transaction. The refusal is `deny` (permission_denied), the existing permission code. Test: test/engine-parity/disabled-member-writes.test.ts.

Disabled-member residuals to name: no FOR SHARE row lock on the member row; the stdio member scope is unchanged; the served "preparing" cases are excluded (setAccessMemberDisabled is refused on the served client, capability access_control); the L4 repro could not be obtained (L4 session f5393a5c is unreachable).

trust-write-gate-drift status on the main-synced head: CLEARED. test/trust-write-gate-drift.test.ts passes in the sweep on 0477771131 and on 0d354f91c2: the main sync carried bcac1512c7.

## 6. B1 carry list (the B1 cut DECISION, Mon Dec 7 4 PM PST, must name each)

- The 2 new L4 parity cases (627 -> 629), and confirm no existing baseline changed. The disabled-member parity file makes it 630.
- The L4 principal-session wrap for resource reads.
- The CI git version: test/effect-git-secret-gate needs git 2.47; this host has 2.43 (red on master 0b35666a94 and main d840700ca2 too).
- T1, T2 and T3 state.
- The drift red (trust-write-gate-drift): whether the main sync carried bcac1512c7 and made the sweep clean.
- The CI shard and job for the 7 files (backup-rust-older-format, backup-rust-preflight, doctor-secret-store-read-failure, doctor-purge-mirror-cap, contacts-phone-only-groups-6324, extraction-lag-statement-budget-10994, facts-rest-sites-sql-pin), the stdio identity test (test/serve-http-skill-resource-identity.test.ts) and the new test files (access-labelled-only-fail-closed, write-authority-owner-reads-gst3058, engine-parity/disabled-member-writes).
- Should-fix items (fixed or named with reason): reconcile empty summary row + pre-reset count (PR 11032 port); listTrustColumns derivation_inputs; rust-managed-tally.tsv regen.
- Named member-key losses, fail-closed until B1, listed in the B1 PR body and multi-user notes next to "207 of 289 remote reads are refused under a trust floor": agent_policy, policy_snapshot, policy_check (policy.approved.*); find_orphans (orphans.exclude_slugs); onboarding_status (onboarding.install_receipt); entity card references_unavailable (mention lists). Do NOT start B (owner-scoped approval summaries for policy_check).
- B1 human-review list adds: config class table (remote-config-classes.ts), its unclassed-key guard test (test/rust-served-config-classes.test.ts), source scoping of the 4 source reads (remote-registry-guard.ts).
- At B1 cut fix or test: P2 "read=nothing" wording after a value read; P2 test pinning the full member-readable key set.
- pin-project-lite 0.2.17 (T3): bump before any B1 PR, or name why it cannot move.
- Master-blockers M11, M12, M13: multi-user does not land on master and no served deploy turns on for members while one is open. M13 fix C lands in g5 by 6 PM PST Wed Dec 9.
- Inherited reds (trunk-owned): test/rust-generation-managed.test.ts 1 fail "PGLite sends the statements managed.ts always sent"; check:doc-history core-persistence-continued.md 60455 > 60000; check:engine-sql-dynamic facts-trust.ts:691 and :693.
- MUST-FIX before any multi-user/access PR to master: the disabled-member fix (section 5), T1, T2, T3, and master-gate A (folder-rule re-check inside the write transaction, fail-first on PGLite, Postgres and Rust, due Tue Dec 15, same-day privacy review) and B (carry the saved page id into the trust-lowering + source-links step, fail-first, due Tue Dec 15) from section 4, and the full CI lane at the master PR (A1) because no CI run exists at the L4 lane head (test.yml runs only on master; dispatch is not allowed); must-fix A and B stay open until Ember verifies them at the L4 lane READY; must-fix B2 (federating a source during an import can expose an unlabelled member page; one fix for base put_page and the stub path; fail-first on PGLite, Postgres and Rust; due Tue Dec 15; same-day privacy review).
- MUST-FIX C2 (entity update path writes timeline entry and backlink by slug with no recheck; fail-first; due Tue Dec 15) and D2 (backlinkCreated can show a hidden target page exists; privacy leak; fail-first; same-day privacy review; due Tue Dec 15), both present on trunk 7b24fb40ad.
- Named note: readback ignores the caller's view, so a member who creates a page under a rule that leaves them out gets page_not_found. No leak. put_page does the same.
- Named notes for the privacy PR review: streamed uploads over the size limit skip the folder-rule recheck (upload-streamed, ingest-capture); the fallback save skips the page.published belief ledger row (base does the same), due Tue Dec 15. No merge with a deferred must-fix.

## 7. Gate commands

Run first: `export PATH="$HOME/.bun/bin:$HOME/.cargo/bin:$PATH"`.

- Full gate: `/var/tmp/mu-gate/gate.sh <worktree> bun guards sweep parity selfcheck` (about 90 minutes or more). Output: `/var/tmp/mu-gate/<short10>/{results.tsv,progress.log,logs/}`. UNIT_FILES (gate.sh line 26) includes access-labelled-only-fail-closed and write-authority-owner-reads-gst3058.
- Cargo gate: `/var/tmp/mu-gate/cargo-sc2.sh` (lanes fmt, clippy, clippy_sim, test, test_mu, test_cw, test_sim, deny if installed; writes `/var/tmp/mu-gate/cargo-sc2/results.tsv`). Every cargo lane runs with `--no-fail-fast`.
- Regenerate after a merge: `/var/tmp/mu-gate/regen-ms5.sh` (rust_build, schema, digests, flags, classify, rawsql_print, coverage, tally, tally_managed, goldens, regen_all, inventory_check, modsize, regen_check; logs in `/var/tmp/mu-gate/regen-ms5/`). Rust tally pins: `bun test/engine-parity/rust-tally.ts --write` and `GBRAIN_TEST_RUST_MANAGED=1 bun test/engine-parity/rust-tally.ts --write`.
- Self-check env: `env -u DATABASE_URL GBRAIN_TEST_KEEP_AMBIENT_ENV=1 GBRAIN_RUST_MULTIUSER=1 GBRAIN_RUST_ACCESS_SELF_CHECK=1 GBRAIN_TEST_RUST_ADDON_REQUIRED=1 GBRAIN_TEST_RUST_ARM=1`.
- Postgres: 127.0.0.1:5440 (`/var/tmp/mu-gate/pg-up.sh`); `GBRAIN_TEST_ALLOW_DATABASE_URL=1 DATABASE_URL=postgresql://postgres@127.0.0.1:5440/gbrain_test_mu_7`.
- Served arm: `GBRAIN_TEST_RUST_ARM=1 GBRAIN_TEST_RUST_SERVED=1 GBRAIN_TEST_RUST_MU_ARM=env|config`, runner `scripts/run-rust-served-set.sh`.
- Push: `git push origin <sha>:refs/heads/rust-engine/multiuser`, a plain fast-forward only. CI on push runs rust-cli-parity.yml and rust-multiuser-selfcheck.yml.
- CI read: one bounded background wait (`sleep N; /var/tmp/mu-gate/runs.sh <full sha>`), then one read. Never poll GitHub in a loop.

## 8. Standing rules

- Never rebase and never force-push. Never merge to master, open a PR or turn on auto-merge. Never dispatch, cancel or rerun a workflow (no CI rerun without a code change).
- Keep the macOS hold. Add no new multi-user features until C1 works.
- Never change readiness thresholds, override dates, eval gates or caps.
- Never hand-edit generated files; use their scripts. Exception: `test/postgres-unit-arms.txt` takes a one-line sorted insert.
- Keep CARGO_TARGET_DIR outside /code (stale gbrain-store builds fill disks); mu-sc2 uses `/var/tmp/trunk-target/mu-sc2`. `bun run rust:build` ignores CARGO_TARGET_DIR: after it runs, prune `<wt>/rust/target/{release,x86_64-unknown-linux-gnu,test-tmp,unit-tmp}` and keep `rust/target/addon`.
- Reports: READY, BLOCKED, DECISION or DONE only. Each has its PST date, opens with a TL;DR and "We learned X. You should do X.", uses full PR URLs, includes df, the known reds, the named loss and the carried losses, and ends with https://github.com/garrytan/gbrain/tree/rust-engine/multiuser. Be quiet: no interim status messages; when a ruling says send nothing, send nothing.
- The repo owner's standing rules (/memory/knowledge/garry-tan/when-working-for-garry-tan.md): tell the truth about losses; never print the environment, `git config --list` or full process args; read one secret by name only.
- Do not message session 12270d06-c0fa-4f27-86d6-bf31abfa20f3.
- Known reds to list in every READY: trust-write-gate-drift (section 5); brainbench under load; cargo-deny not run locally; pin-project-lite 0.2.17 yanked (T3).
- Carried losses to list: rhk fenced residual; import hold over served; quoted-page timing note; 9:28 AM idle gap; the older served brain refuses minTrust; the Dec 4 slip from 6 PM to 10 PM; the L4 READY slip from 6 AM to 12 PM PST (accepted).

## 9. Machine state

- Worktrees: /var/tmp/mu-sc2 (vorflux/mu-mainsync5), /var/tmp/mu-dm (vorflux/mu-disabled-member-ms5), /var/tmp/mu-rhk (vorflux/mu-rhk-repro). Delete mu-sc2 and mu-dm and `/var/tmp/trunk-target/mu-sc2` after both heads land.
- Ruling history: /var/tmp/mu-gate/tracked-blockers.md (machine-local; its content is folded into this file).
- df at handoff: 151G used, 140G free, 52%
