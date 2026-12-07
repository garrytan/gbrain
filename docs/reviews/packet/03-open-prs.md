# Open Rust-related PRs in garrytan/gbrain

Read 2026-12-06 ~6:05 PM PST. Filter: open PRs with label `rust-engine`, or a head branch under `rust-engine/*` or `vorflux/*`. 91 PRs were open in the repo; 7 match.

Pins: master `f7a94e318c`, rust-engine/main `c75cce9076`.

## Summary

| PR | Title | Base | Draft | Diff | Mergeable | CI at head | Open review findings |
|---|---|---|---|---|---|---|---|
| [11159](https://github.com/garrytan/gbrain/pull/11159) | Tests now pass on hosts with an older Git, a system Bun or a long temp path | master | no | +71/-23, 13 files | yes | 25 pass, 8 pending, 29 skipped (opened 5:37 PM PST) | none yet |
| [11153](https://github.com/garrytan/gbrain/pull/11153) | File an issue for every nightly engine check failure except the known Rust gap | master | yes | +543/-13, 9 files | yes | 1 FAIL (`enumeration and census tests (1/2)`), 23 pass, 2 pending | none yet |
| [11146](https://github.com/garrytan/gbrain/pull/11146) | The shared-SQL move test now says module by module which statements have moved | rust-engine/main | no | +36/-7, 3 files | yes | 1 pass (trunk PRs run a reduced check set) | none |
| [10940](https://github.com/garrytan/gbrain/pull/10940) | On hold: stricter stress checker for skipped tests (depends on the Rust CI speed PR) | master | **no** | +821/-123, 14 files | **CONFLICTING** | 41 pass, 31 skipped (stale, Dec 2) | none posted |
| [10840](https://github.com/garrytan/gbrain/pull/10840) | Shadow mode on Postgres now compares one-shot gbrain put, link and unlink | master | yes | +563/-73, 17 files | **CONFLICTING** | 32 pass (stale, Dec 2) | landing bot: "mergeable: dirty ... mark it draft (or close if superseded)" (done: now draft) |
| [10835](https://github.com/garrytan/gbrain/pull/10835) | Engine swap check can compare chunk, tag and alias writes (step 1) | master | yes | +2069/-54, 18 files | yes | 31 pass (stale, Dec 2) | landing bot: paused "before the pause on new shadow comparators" |
| [10712](https://github.com/garrytan/gbrain/pull/10712) | Engine swap: add the swap run, resume and status, closed until the swap safety fixes ship | master | yes | +3828/-134, 68 files | **CONFLICTING** | 1 pass, 1 skipped (stale) | landing bot (Nov 30): "scrub the internal Slack IDs in `test/engine-swap-write-bar.test.ts` lines 2-3 when you merge master" — still open |

No PR has a GitHub review (`reviews` API empty on all 7); findings live in comments and in /ship receipts in PR bodies.

## What this says (as I read it)

- **Parts 5-9 and the fresh-init (C1) PRs are not open.** They are cut ahead on branches from `rust-engine/parts-manifest` (`ef590240a5`, plan p16.2) and wait for full-unit proof runs (see 04a-sessions.md). The rule allows up to 8 open Rust PRs; 4 non-draft Rust PRs are open now, and 2 of them are not engine work (11159 test-host portability, 10940 on hold).
- **Three shadow-comparator drafts (10712, 10835, 10840) are held** by the "no new shadow-comparator features until the trunk is on master" rule. Two conflict with master. They are 6.5K added lines of parked work that will need a re-merge after the parts land.
- **10940 is non-draft, conflicting and "On hold"**; it uses an open slot and its CI result is 4 days stale.
- **rust-engine/main is 6,602 commits ahead of master and 14 behind**; `git diff --shortstat master...rust-engine/main` = 3,783 files, +344,773/-37,539. That is the remaining port the parts plan cuts into ~15K-source-line PRs.

## Recently merged Rust PRs (Dec 3 to Dec 6), for context

All merged by the landing bot (GBrain Minder's GitHub app), not by Ember.

| PR | Merged (UTC) | Diff | Title |
|---|---|---|---|
| [11132](https://github.com/garrytan/gbrain/pull/11132) | 12-06 16:47 | +383/-24 | A forgotten fact stays forgotten on the Rust store after a seed from an en_US Postgres brain |
| [11123](https://github.com/garrytan/gbrain/pull/11123) | 12-06 07:13 | +3392/-2 | Plan the Rust store crate split and block new imports across its boundaries |
| [11109](https://github.com/garrytan/gbrain/pull/11109) | 12-06 03:39 | +6429/-384 | Stop a page purge on a large Rust brain from reading every page body (MF-2) |
| [11107](https://github.com/garrytan/gbrain/pull/11107) | 12-06 00:02 | +903/-80 | Rust engine refuses transaction settings on a rollback-only transaction |
| [11097](https://github.com/garrytan/gbrain/pull/11097) | 12-05 19:37 | +1061/-91 | Rust engine refuses to continue a transaction after a statement in it panics |
| [11087](https://github.com/garrytan/gbrain/pull/11087) | 12-05 12:51 | +1224/-176 | Rust vector search no longer reads every tied chunk (MF-1) |
| [11064](https://github.com/garrytan/gbrain/pull/11064) | 12-05 10:37 | +68/-6 | Make the page-twin parity test stop failing at random on the Rust engine |
| [10934](https://github.com/garrytan/gbrain/pull/10934) | 12-05 03:18 | +103310/-1862 | Bring the optional Rust engine's keyword search, vector search and guest pages up to date (parts 2 to 4 of 9) — the trunk snapshot that A1 was written for; it predates the ~15K cap |
