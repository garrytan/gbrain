# Astra 6.3 audit, part 2: process (schedules, sessions, threads, work items, open PRs)

**TL;DR:** 28 verified findings: 6 must-fix, 19 should-fix, 3 note. All 8 open Rust PRs pass the no-undo check. None of them contains current origin/master, and 3 have merge conflicts (11319, 11321, 11445). Of last night's 7 PROCESS must-fixes, 1 is closed (ASTRA-01, commit `ebfe2c7ed4`, #11519) and 6 are still open.

We learned that the landing line holds PRs that cannot land as they stand: 11319 is in full CI with 4 conflicts and no live owner session, and 11445 is called READY but conflicts with master and still needs the owner's same-day privacy review. You should merge master into all 8 PRs before any more full-CI asks, keep the open-PR holders out of the archive sweep, and delete the cron that fires on the wrong date.

This report changes nothing. It is not merge approval. No PR, branch, session, cron, thread or work item was edited.

## Snapshot and method

- Inputs: Ember's process snapshot (taken about 9:45 AM PST Dec 12, cited below as `snapshot:N` by line number) and the PROCESS section of `ASTRA63_AUDIT.md` (branch `vorflux/astra63-audit`, audited master `b1ec66219681726e274dabcfa29db5be33ff1f49`).
- Current state, read about 9:50 AM PST Dec 12: origin/master = `6d413dd17d` (#11518, landed 9:39 AM PST). The PR heads from `gh pr view` match the snapshot heads.
- Reviewer: OpenAI Responses API, model `gpt-6.3-astra`. The response `model` field said `gpt-6.3-astra`, status `completed`, 8,921 output tokens, one call. The prompt held the snapshot, last night's PROCESS section and a facts file that I collected first (heads, mergeability, behind counts, conflicts, no-undo results, body scans, ruleset). gstack was not used.
- Astra returned 53 items. I checked each one against the snapshot, the PR bodies, git and the live ruleset:
  - I dropped 9: 6 items say that nothing is wrong (P-12, P-39, P-40, P-41, P-51, P-52), 1 is too general to check (P-53), 1 depends on a cron result that the snapshot cannot show (P-05), and 1 is not a failure (P-03, a reminder cron on a held PR).
  - I merged 3 into others: P-11 into P-02, P-29 into P-28, P-30 into P-07.
  - I changed the severity of 2: P-02 and P-34 went from must-fix to should-fix.
  - I moved 7 into the status table at the end (P-42 to P-48).
  - I added 5 that Astra missed: E-02, E-10, the plan-exemption part of B-02, C-4 and C-5.
- No-undo: `scripts/check-master-preserved.ts` from origin/master, run with `--no-fetch` against each fetched PR head. Separately, `git merge-tree --write-tree origin/master <head>` checked for conflicts, and `git merge-base --is-ancestor origin/master <head>` checked whether each head contains master.
- Body scan patterns: `C0[A-Z0-9]{6,12}`, `[UW]0[A-Z0-9]{6,12}`, `1[0-9]{9}\.[0-9]{6}`, thread or message hex IDs, personal names, and email addresses. The same patterns ran over the lines that each PR diff adds against its merge base.

## Counts per target

| Target | Must-fix | Should-fix | Note |
|---|---:|---:|---:|
| Ember process (crons, sessions, threads, work items) | 4 | 14 | 3 |
| PR 11319 | 1 | 1 | 0 |
| PR 11321 | 1 | 3 | 0 |
| PR 11445 | 2 | 1 | 0 |
| PR 11505 | 1 | 1 | 0 |
| PR 11507 | 1 | 0 | 0 |
| PR 11508 | 1 | 1 | 0 |
| PR 11510 | 1 | 3 | 0 |
| PR 11554 | 1 | 2 | 0 |
| **Unique findings** | **6** | **19** | **3** |

B-01 (no PR contains master) is one finding. It counts once in each of the 8 PR rows and once in the total. B-03, B-04 and B-05 work the same way. The 5 owner decisions (C-1 to C-5) are not in the counts.

## PR state at origin/master `6d413dd17d`

| PR | Head | Contains master | Behind | Conflicts with master | No-undo (master checker) | Body hygiene |
|---|---|---|---:|---|---|---|
| 11319 | `38a02e6920` | no | 9 | 4: `plugins/gbrain-context-engine/index.js`, `src/core/ops/pages.ts`, `src/core/ops/search.ts`, `src/core/search/keyword-paging.ts` | PASS 0/100 | no Ember name (:127) |
| 11321 | `0e1a39d78d` | no | 41 | 5: `docs/architecture/key-files/core-services-2-page-window.md`, `plugins/gbrain-context-engine/index.js`, `src/core/persistence/page-append.ts`, `src/core/persistence/page-prepare.ts`, `test/postgres-unit-arms.txt` | PASS 0/98 | no Ember name (:66), internal codes (:82), title out of date |
| 11445 | `4cff4fcdaa` | no | 8 | 1: `plugins/gbrain-context-engine/index.js` | PASS 0/33 | no Ember name (:92), no dated owner go-ahead line |
| 11505 | `b6d99c1230` | no | 8 | none | PASS 0/9 | internal code (:53) |
| 11507 | `596c185654` | no | 7 | none | PASS 0/9 | clean |
| 11508 | `3e249eab26` | no | 1 | none | PASS 0/11 | internal codes (:78, :129) |
| 11510 | `d84ec7baa9` | no | 1 | none | PASS 0/21 | no Ember name (:33), quotes the owner's words (:28) |
| 11554 | `570d38d825` | no | 1 | none | PASS 0/6 | quotes the owner's words (:68), internal codes (:37, :39, :125, :200) |

- No PR tree drops a change that master already has. The checker reports 0 unapproved tree differences on every head.
- Slack channel, user, thread or message IDs: none in any of the 8 bodies. Personal names or email addresses: none.
- PR diffs: the only Slack-shaped strings are made-up test member IDs: `U0TAILREADER` in 11319 (`test/hidden-citation-review-tail.test.ts`) and `U0R7ACTOR` in 11321 (`test/carbon-fixbatch.test.ts`). Master already uses the same style (for example `test/access-qm-actor.test.ts`), so these are not findings.
- Titles: all 8 are plain English. 11321's title describes work that moved to 11445 (B-06).

## (a) Ember can fix these itself

| ID | Sev | Where | Finding | Fix |
|---|---|---|---|---|
| E-01 | must-fix | snapshot:35 | Cron `659b42cb` was written for a "9:15 AM PST Tue Dec 8" check but fires Jan 5 2027. It will run an old check a month late. (Astra P-01) | Delete `659b42cb`. Re-arm the check only if it still matters, with the correct date. |
| E-02 | must-fix | snapshot:6, snapshot:16-29 | No active session owns PR 11319, but 11319 is in the landing agent's full CI. It is 9 commits behind master and has 4 conflicts, so that run cannot give a landable head. | Start a successor owner for 11319 now. The successor merges master (plain merge), regenerates `plugins/gbrain-context-engine/index.js` and runs the cheap tier. Then ask for full CI again on the new head. |
| E-03 | must-fix | snapshot:8, snapshot:44 (`e103899a`), snapshot:40 (`5b6e2748`) | PR 11445 is called "READY, waits for Minder go". It is CONFLICTING (`plugins/gbrain-context-engine/index.js`), 8 behind master, has no check cron, and its sessions `66baca0b` and `5a183786` are in the finished list. It is also a privacy and access PR, so it needs the owner's same-day review before it lands. (Astra P-06, P-19) | Change 11445 and work item `e103899a` from READY to blocked (master conflict, owner review). Wake or replace its owner to merge master. Arm one check cron. |
| E-04 | must-fix | snapshot:29 | The archive candidate list includes sessions that hold open PRs: `9a86231a` (11321), `66baca0b` and `5a183786` (11445), and the PR 11319 round 5-7 sessions. Old part 7b rotations may also hold 11510. The rule is: never archive a session that holds an open PR. (Astra P-27) | Before any archive sweep, check which session opened each open PR. Keep those sessions until their PRs merge or close. |
| E-05 | should-fix | snapshot:7, snapshot:36 | PR 11321 is held. Its owner `9a86231a` has been idle since 1:43 PM PST Dec 11. It is 41 behind master with 5 conflicts, has no `rust-addon-required` result at its head and has no check cron. (Astra P-07, P-30) | Write the reason for the hold and the condition to resume in the 11321 work item. Arm one check cron. Do not spend CI on 11321 until the hold lifts. |
| E-06 | should-fix | snapshot:33 | Disabled one-time crons `2f6848f2` (p7b check-9) and `338a4309` (11445 defer check-2) are in the past and never ran. (Astra P-04) | Delete both. E-03 replaces the missed 11445 check. |
| E-07 | should-fix | snapshot:35 | Three Dec 21 crons cover held lanes: `f58eb73a` (held-lane re-check), `e67770d3` (combined resume) and `f77f4574` (lane 13, which is held). (Astra P-02, P-11) | Keep `e67770d3` as the one resume trigger. Delete `f58eb73a` and `f77f4574`, or fold their scope into `e67770d3`. |
| E-08 | should-fix | snapshot:18, 24, 25, 36 | These sessions wait for input and have no check cron: job queue lane `114ca036` (since 9:06 AM), mu round-21 fixer `2e072f42`, and Gemini neon reviewer `56504c6b` (status "done?"). (Astra P-08, P-09, P-10) | Read each session's last report. If a session is finished, take its result and archive the session (none of them holds an open PR). Otherwise arm one check cron. |
| E-09 | should-fix | snapshot:20 | The part 7b owner `1e8bd87a` was at 89% disk at 9:26 AM, in the middle of its READY sequence for 11510. (Astra P-33) | Have the owner free disk (for example, remove its old cargo target directories) before its next build. Otherwise rotate it to a new machine before the 10:30 AM fix round. |
| E-10 | should-fix | snapshot:40 | Four open threads ask the owner for the same kind of same-day privacy review: `fbe3ea1d` (Dec 11), `5008b5c9` (Dec 11), `d6111915` (Dec 10) and `5b6e2748` (Dec 11). This breaks the rule "one ask per decision, never re-sent". | Put them in one "waiting on you" line (see C-2) and close the other three threads. |
| E-11 | should-fix | snapshot:40 | Thread `42b379d5` ("Managed mode: master PR or hold?", Dec 8) is already answered. The Keep parallel ruling (owner go-ahead, Dec 8) says managed mode opens no master PR until parts 5-9 land. (Astra P-17) | Reply once with that ruling and close the thread. |
| E-12 | should-fix | snapshot:41 | About 40 finished threads are still open: milestone posts, ELI5s from Dec 7-9, digests from Dec 8-11, and "status report". `9681ced1` (last night's audit) is also open. (Astra P-13, P-14) | Close the finished threads after a check that no question in them is unanswered. Close `9681ced1` with a link to this report. |
| E-13 | should-fix | snapshot:44 | These work items are out of date: `705787c6` "Land Rust parts 5-9" (last update Dec 9; parts 5 and 6 landed, 7b is open, 8 and 9 are in progress), `c98adc4d` multi-user trunk (Dec 11, before rounds 19-21), and `4da4f88e` Astra audit ("fixes routed", but ASTRA-01 is now closed and 6 PROCESS items are open). (Astra P-20, P-21, P-14) | Rewrite each with its current state, owner and next step. Put the status table at the end of this report into `4da4f88e`. |
| E-14 | should-fix | snapshot:44 | Work item `5dd39e3f` (fresh-init width) is IN_PROGRESS. Its last update was Dec 9 and its owner `0aed62b2` may be gone. The rule is: no orphaned work. (Astra P-22) | Check `0aed62b2`. If it is gone, start a successor or merge the item into C1 item `f87f45c6`. |
| E-15 | should-fix | snapshot:45 | Some TODO items say "PARKED Dec 11 ~7:34 PM PST (open-PR cap)". 8 of 12 PRs are open now, so the stated reason is out of date. (Astra P-23) | Check each one again. Items that the parts 5-9 hold or the Keep parallel ruling blocks stay held with that reason. The others can use a free slot. |
| E-16 | should-fix | snapshot:45 | Several TODO items name dates that are long past ("due Fri Dec 4", "after Dec 1", "by Nov 28") and have no update since Nov 22 to Dec 5. Many item names carry log text. (Astra P-24, P-25) | Set each item to done, canceled (one-line reason), held, or a new date. Shorten the names and move the log text into the descriptions. |
| E-17 | should-fix | snapshot:29 | Finished sessions keep piling up: Gemini reviewers from rounds 5-7, old part 7b/8/9 owner rotations, and CI-check session `b89db95f`. (Astra P-26) | Archive each one after the E-04 check shows it holds no open PR. |
| E-20 | should-fix | `.github/workflows/rust-engine.yml:925`; PR 11554 file list | PR 11554 fixes items 02-04 of last night's PROCESS findings in tests only and changes no workflow file. `test/rust-cli-parity.serial.test.ts` still runs only in the path-filtered `rust-engine.yml`, not in the required `rust-addon-required` job. So a merged 11554 leaves the required-check half of ASTRA-03 open. (Astra P-43) | Send `a3fe92d3` one follow-up under the existing owner go-ahead (Dec 11, items 02-04): run the CLI parity file in `rust-addon-required` (or another required job with no path filter). |
| E-18 | note | snapshot:32-35 | The cron list has no check at the end of the shadow override (end of Dec 13 PST, 2026-12-14T08:00Z). After that time the 14-day shadow minimum applies. (Astra P-50) | Arm one check for Dec 14 that confirms the swap evidence uses the 14-day minimum. Do not extend the override. |
| E-19 | note | snapshot:44 | Work item `b8a512eb` (PR 11505) is IN_PROGRESS, but 11505 is held for the owner's A/B decision. (Astra P-18) | Mark it held or blocked, with a link to thread `ca3a2cdf`. |
| E-21 | note | snapshot:11, snapshot:13 | Full CI was asked for 11508 and 11554. Then master moved one commit (#11518, 9:39 AM PST), so both heads are now 1 behind. Neither head conflicts. (Astra P-31, part) | If the landing agent has not started those runs, have the owner merge master first. If the runs have started, merge master at queue time. |

## (b) Fixes for the PR owners (PR body and branch edits)

| ID | Sev | PR | Where | Finding | Fix |
|---|---|---|---|---|---|
| B-01 | must-fix | all 8 | table above | No head contains origin/master `6d413dd17d`. 11319, 11321 and 11445 conflict with master. Each of the three conflicts in `plugins/gbrain-context-engine/index.js`, which is generated (it comes from `bun run build:openclaw-plugin`). The rule is: contain current master and pass the cheap tier before a full-CI ask or a queue line. 11319's body (:65) says it contains master through `ffab42f2bb`, which is now 9 commits old. (Astra P-28, P-29) | Each owner merges origin/master with a plain merge (no rebase), regenerates the plugin file, reruns the cheap tier and updates the "contains master through" line. 11508, 11510 and 11554 need only a one-commit merge. |
| B-02 | must-fix | 11445 | body :174-180 | The body has no dated "owner go-ahead" line, although 11445 is a privacy and access PR that waits for the owner's same-day review. It also says "Plan: exempt: bug fix". The plan rule lets only read-only work and severe emergencies skip the plan, not bug fixes in general. (Astra P-35, plus the plan part) | Add "Owner go-ahead: pending (same-day privacy review, owner rule Dec 6)". Give the real reason that no plan ran (for example: a security fix that carries code already reviewed in 11321), or get a plan approval. |
| B-03 | should-fix | 11510, 11554 | 11510 :28; 11554 :68 | Both bodies quote the owner's exact words ("Do it" in 11510's Approvals table, "do it" in 11554). The landing rule keeps the exact words in work items and private messages, and lets the PR body carry only the dated "owner go-ahead" form. (Astra P-36) | Replace the quotes with "Owner go-ahead, Dec 2 2026" (11510) and "Owner go-ahead, Dec 11 2026" (11554). |
| B-04 | should-fix | 11319, 11321, 11445, 11510 | :127, :66, :92, :33 | The sandbox-login line is present but does not say that Ember opened the PR: "opened by an agent", "The lane owner opened it", passive voice, "Opened by an agent". 11505, 11507, 11508 and 11554 do name Ember. (Astra P-34; downgraded because C-1 must be decided first) | After C-1, use the same line in all 8 bodies: "Ember (an agent session) opened this PR through the sandbox's GitHub login, so GitHub shows the repository owner's account as its author." |
| B-05 | should-fix | 11321, 11505, 11508, 11554 | 11321 :82; 11505 :53; 11508 :78, :129; 11554 :37, :39, :125, :200 | The bodies carry internal codes that an outside reader cannot use: a Capy finding ID, `EMBER-11321-ship3`, `EMBER-11508-purge-1`, `EMBER-11508-split-1`, `EMBER-0204-docs-1` and "Ember ruling A". 11321 also says "lane owner". These are not Slack IDs. (Astra P-37) | Replace each code with one plain sentence about what was decided. Keep the codes in work items. |
| B-06 | should-fix | 11321 | title; body :1, :7 | The title and body still claim the stale-member snapshot fix. 11445's body (:3) says that fix was split out of 11321 into 11445. (Astra P-38) | Change 11321's title and summary to describe only the write-side privacy work that stays in it. Name the split to 11445. |
| B-07 | should-fix | 11510 | body :30, :44 | The body states the rule "each part lands after a Gemini carbon and neon review", but it records no carbon or neon result for this cut. Its testing section is for `cb7f780e47`, but the head is `d84ec7baa9`. (Astra P-49, P-32) | Add the Gemini carbon and neon session results for this cut. Point the testing section to the full PR CI run on the exact head (the Dec 9 rule). |

## (c) Needs the owner's decision

```
Ember (process audit)
A: Four bodies say "an agent opened this PR"; four say "Ember opened it". The saved role (Nov 25) wants the PR body
   to say Ember opened it, but the repo's CLAUDE.md bans private agent names in PRs. 1) name Ember in all 8
   ("Ember (an agent session) opened this PR..."), 2) say "an agent" in all 8 and change the role text.
   Recommendation 1: it is the owner's specific rule, Ember is not a person, and half the PRs already do it. A1 to take it.
B: Same-day privacy reviews are 1-2 days overdue: 11319 (in full CI), 11445 (READY but conflicting) and 11321 (held).
   1) review 11319 now and 11445 after its master merge, and leave 11321 held, 2) let these land after the landing
   agent's review only. Recommendation 1: the owner named himself as the reviewer for privacy PRs. B1 to take it.
C: PR 11505 waits for the A/B already asked in its own thread (fix round or park). This is not a new ask.
D: The Dec 7 ruling says the landing agent makes the no-undo check required on master. After 5 days the ruleset still
   does not require "Rust master preserved (base)". Ember's role lets it message the landing agent only for full CI
   or green PRs. 1) let Ember send it one message about this, 2) the owner tells it directly.
   Recommendation 1. D1 to take it.
E: Last night's ASTRA-06 (nothing enforces "no open must-fix") and ASTRA-07 (nothing enforces the ~15K source-line cap)
   need new CI code, and a new required check changes a gate. 1) build both now as report-only checks in one small
   PR (plan first), and make them required only when the owner says so, 2) keep both as human review policy and mark
   the findings accepted. Recommendation 1: it costs about one small PR and replaces hand counts. E1 to take it.
"do it" takes every recommendation.
```

C-1 = A, C-2 = B, C-3 = C, C-4 = D, C-5 = E.

## Last night's 7 PROCESS must-fixes at origin/master `6d413dd17d`

| ID | Status | Evidence |
|---|---|---|
| ASTRA-01: the required addon job tested the synthetic merge | **CLOSED** by `ebfe2c7ed4` (#11519) | `.github/workflows/rust-addon-required.yml` checks out `github.event.pull_request.head.sha \|\| github.sha` in both checkout attempts and fails when `git rev-parse HEAD` is a different commit. The change adds `test/scripts/rust-addon-required-checkout.test.ts`. |
| ASTRA-02: method credit does not need a successful comparison | **STILL OPEN** | `test/engine-parity/harness.ts` and `scripts/ci-rust-addon-lane-verdict.ts` have not changed since `b1ec662`. The fix is in open PR 11554 (`test/engine-parity/method-proof.ts`, `harness.ts`). It closes when 11554 lands. |
| ASTRA-03: CLI byte drift is accepted, and the byte check is not required | **STILL OPEN** | The comparator in `test/rust-cli-parity.serial.test.ts` has not changed on master. 11554 fixes the comparator (`test/rust-cli-parity-compare.ts`) but changes no workflow. The file still runs only at `.github/workflows/rust-engine.yml:925`, which is path-filtered. E-20 covers the follow-up. |
| ASTRA-04: a no-engine result or an unnamed refusal passes | **STILL OPEN** | `test/rust-cli-parity.serial.test.ts` has not changed on master. The fix is in 11554 (`test/rust-cli-parity-refusal-list.test.ts`, `-option-refusals.ts`). |
| ASTRA-05: the no-undo checks are not required | **STILL OPEN** | The required contexts of live ruleset `24519255` are contributor-gate, typecheck, verify, gitleaks, semgrep, dependency-audit, keyless, executed-receipts, stress-changed-tests result and rust-addon-required. Neither "Rust master preserved" context is required. See C-4. |
| ASTRA-06: nothing enforces "no open must-fix" | **STILL OPEN** | `scripts/build-rust-engine-status.ts` (validateInputs) still accepts open `must_fix` items. The ruleset has no review-resolution rule. See C-5. |
| ASTRA-07: nothing enforces the source cap | **STILL OPEN** | No workflow and no line of `scripts/run-verify-parallel.sh` on master counts PR source lines. See C-5. |
| ASTRA-08 (should-fix): microsecond fixture | STILL OPEN | `stampUpdatedAt` in `test/engine-parity/harness.ts` has not changed on master. Track it in `4da4f88e`. |

## Limits

- The facts about sessions, crons, threads and work items come only from the snapshot. I could not read Ember's schedules, work items or chat threads directly. A finding about one of them is only as fresh as the 9:45 AM snapshot.
- No PR code or tests ran. The no-undo result comes from master's own checker plus `git merge-tree`. Check states were read from `gh pr view --json statusCheckRollup`.
- One Astra call reviewed the process material. It did not re-review code. The code-level must-fixes from last night belong to the other parts of this audit.
