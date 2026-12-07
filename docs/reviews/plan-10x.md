Model: claude-opus-5-5 (synthesis author, harness builtin-opus); this file is a synthesis, not a counted review

# Rust engine plan: cross-model synthesis and the top 10 changes

Written 2026-12-06, 6:45-7:30 PM PST, on `vorflux/cross-model-review`. Read-only work: no code changed, no PR opened, no bot messaged.

## TL;DR

We learned that one cross-family model (gpt-6.2-astra) and two same-repo reads agree on one pattern: **most gates compare engines with each other, so a failure common to both arms, or a refusal, reads as green.** You should close the four false-green paths first (parity refusals, the nightly pre-gate, the privacy write/read proof and the relative-only eval gates). Then run the C1 fresh-init test on all eight existing part endpoints before more recutting.

## 1. What counted, what did not

| Input | Model (as returned or self-reported) | Counted? | Findings | Link |
|---|---|---|---|---|
| Plan review (this branch) | `gpt-6.2-astra`, codex-cli, effort max. API probe returned `gpt-6.2-astra`; codex cannot self-report inside the run | **Yes** (OpenAI family) | 13 must-fix, 5 should-fix, 8 "10x" items (model's own ratings) | [gpt-6.2-astra-plan-review.md @ e5d18b3d8f](https://github.com/garrytan/gbrain/blob/e5d18b3d8f335a7add41dd04ff12cf85babcaf3a/docs/reviews/gpt-6.2-astra-plan-review.md) |
| Test and CI audit, round 2 (session 651a27ba) | `gpt-6.2-astra` on all 34 API calls | **Yes** (same family, different scope: tests and CI on master) | 299 claims checked: 3 must-fix, 27 should-fix, 152 notes, 14 decisions (D1-D14), 58 refuted, 5 cannot-check-here (need Postgres or Windows) | [cross-model-review-astra.md @ 4bb20ec9d4](https://github.com/garrytan/gbrain/blob/4bb20ec9d42dd0963959974941f998bc8fc62c21/docs/reviews/cross-model-review-astra.md) (branch head as read at 6:45 PM PST; it can move) |
| Schedule run meant for Gemini (session 23cd6036) | Self-reports `claude-opus-5-5`; the schedule fell back silently | **No** (same family as the builders) | 1 must-fix, 9 should-fix, used below only as a same-family second read | [gemini-cross-model-review.md @ ac909d03a4](https://github.com/garrytan/gbrain/blob/ac909d03a4db44564a7df20a62cd74178dd2ba5c/docs/reviews/gemini-cross-model-review.md) |
| Gemini (`gemini-4-carbon`, `gemini-4-neon`, argon if newer) | none | **Missing** | `GEMINI_API_KEY` and `GOOGLE_API_KEY` are absent on this machine (checked 6:42 PM PST). Gemini runs only by direct API with a key | none |
| Fable (`claude-fable-5-2`) | none | **Missing** | Session aeeb2731 stays BLOCKED: its system prompt shows no model ID. The owner must switch its harness to "Fable code + GPT review" | https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/aeeb2731-4bfc-4182-9133-cbc196d0abd1 |

Severity caution. The audit re-graded the model's own ratings: of 133 claims the model called must-fix, the audit kept none at that level after it ran fixtures. Treat the plan review's 13 must-fix labels the same way. The plan review exercised five verdict functions with synthetic input (A-W5, A-W8, A-W9, A-W10, A-W11); those five are demonstrated mechanisms. The rest are code reads with file:line proof, not runs.

## 2. Where the models agree

Each row lists the reads that raise the same mechanism. "Opus" is the uncounted same-family read.

| # | Mechanism | Astra plan review | Astra audit | Opus read | Packet |
|---|---|---|---|---|---|
| 1 | Parity counts a typed refusal as a pass, so a served operation can start refusing and stay green | A-W6 | D3 (`engine_capability_missing` passes as refused) | F3 (master parity accepts any number of refusals), F4 (CLI parity has no refusal limit) | 02 |
| 2 | The nightly pre-gate passes a broken engine (init written by hand, verb differences ignored, exit 0 smoke) | A-W8 | M3 (a cancelled nightly reads as green, no incident) | F1, F2 | 06 (four ways) |
| 3 | The privacy fixes B2/C2/D2/F2 commit in pieces; owner changes are not serialized; tests miss real overlap | A-W2, A-W3, A-X2 | none (out of scope) | P1 (no test for the C2 recheck on an existing page), P2 (owner change not under the source row lock, comment says it is) | 04b |
| 4 | Relative-only eval gates pass a failure common to all arms | A-W9 (Cat 13 set ties), A-W10 (E1 passes 470 empty top-fives), A-W11 (E2 denominator from the build under test) | D7 (identical wrong rankings pass), D8 (graph-signals recall@5 = 0 in both arms, live on master) | none | 06 |
| 5 | Judge identity is the requested name, not the returned one | A-W14, A-X7 | none | none | 06 (`openai-judge-shim.ts:69`) and this run's own schedule fallback |
| 6 | Rust tests do not run on every change they guard | A-W4 (C1 cut drops its CI step) | M1 (`rust-engine.yml` path filters miss 7 Rust-addon test files) | F5 (Rust private-reads test skips access, MCP and search changes) | none |
| 7 | The 29/29 injected-bug score has no current receipt | A-W7 | none | F6 | 05 |
| 8 | The manifest mixes proof generations and lists landed fixes as future work | A-W16 | none | none | 02 (MF-1 #11087 and MF-2 #11109 already landed) |

## 3. Where they disagree or only one model saw it

- **5.1c reads-privacy root cause.** The packet and some runners call it "Rust returns extra pages". Astra (A-W1) says the extra rows are the correct visible view, the test expectation was stale, and the real defect is that cuts 6, 7 and 8 drop `seeded: true` on the shadow opener that parts 5 and 9 carry. Astra found no private row served to a user. Session 3cc35a7e's own check supports Astra. This changes the fix: carry the opener, guard and test together through every cut, not patch the Rust read.
- **Severity.** The Opus read has 1 must-fix; the Astra plan review has 13; the Astra audit, after runs, has 3 (all CI). The gap is mostly rating scale, not facts. Where both Astra and Opus name a mechanism, the file:line proof agrees.
- **Only Opus:** F7 (/ship review leaves out the golden files) and P3 (`extract_entities` drops the `secrets_redacted` notice). Astra did not raise either; neither is refuted.
- **Only Astra (plan review):** A-W5 (the C1 decimal regex makes `1.12345671` equal `1.12345672` in page bodies; MCP compare keeps text blocks only), A-W13 (FINAL evidence is not bound to mode or caller build), A-W15 (failover evidence stops at acknowledgement), A-W17 (duplicate trunk owners; the packet's PR table shows 3 non-drafts, its prose says 4), A-W18 (dates, below).
- **Only the audit:** M2 (`scale-tier.yml` fails silently with `|| plan='{}'` plus a sparse checkout; the 50k tier has not run since Oct 13, and its first real run may go red).
- **Dates (A-W18, Astra only, arithmetic not yet checked by a second model).** The swap-override expiry is Dec 14 08:00 UTC. A 48-hour epoch must start before Dec 12 00:00 PST. The manifest's middle forecast puts C1 at Dec 12 3 PM PST, which leaves about 33 hours, so the middle case cannot use the two-day override.

## 4. Top 10 changes, ranked

Ranked by effect on time to a working C1 and on the safety of the first usable release. "Ember" means Ember can do it under the current rules. "Owner" means it changes scope, architecture, a gate, a threshold, a cap or a date.

| Rank | Change | Sources | Expected effect | Who |
|---|---|---|---|---|
| 1 | **Run the C1 fresh-init test as a diagnostic on all eight existing part endpoints.** Use the first failing operation to pull forward only its caller, store member and tests. | A-X1 | One matrix run finds the real critical path to C1. Astra estimates 1-3 review days saved if C1 can land before parts 8-9. | Ember for the diagnostic. Owner to move C1 ahead of the "after part 9" slot. |
| 2 | **One privacy fixture at the write and at the reader**: visible, hidden and absent controls on the primary, the seeded child, CLI and remote MCP; two real Postgres connections for overlap; read back after reopen. Carry `seeded: true` and its test through every cumulative cut. Fix the owner lookup that turns a read error into "not owner". | A-W1, A-W2, A-W3, A-X2, Opus P1, P2 | Closes the false greens behind B2/C2/D2/F2 before their Dec 8-9 owner review. | Ember for the fixes and tests inside the existing must-fix items. Owner to make the fixture a standing gate. |
| 3 | **Parity: a newly served capability must show a named case that reaches the member, returns the value and persists the effect, in the PR that serves it.** Cap or list allowed refusals per file. | A-W6, audit D3, Opus F3, F4 | A served-then-refusing operation turns red. Parts 5.1a-c and 5.1d-f get their own cases (today they have none). | Owner (parity policy is a gate; the audit files it as DECISION). |
| 4 | **Nightly pre-gate: run `gbrain init --rust` in an empty home, require named outcomes on both surfaces and all three engine statuses, count verb differences, add known-answer retrieval probes.** | A-W8, Opus F1, F2, packet 06 | The nightly stops passing an engine whose 32 checks all differ. | Ember for the real-init launcher (a test realism fix). Owner for making quality and verb results blocking. |
| 5 | **Land the three audit must-fix PRs now in work** (cancelled run is not green; `scale-tier.yml` fails loudly; Rust path filters plus a nightly run and drift check), and **make the C1 cut carry its CI invocation** with a negative control. | audit M1-M3, A-W4, Opus F5 | Tests that exist start to run. Expect the first real 50k tier to go red. | Ember (M1-M3 already ruled; A-W4 is a cutter fix). |
| 6 | **C1 compare: compare full CLI JSON, Markdown and MCP structured content; normalize only named volatile fields at parsed paths; resolve the Postgres `stale` field.** | A-W5 | Removes a demonstrated blind spot in the one gate that defines "C1 works". | Ember for the test bug (it brings the test up to the existing byte-parity rule). Owner only if the `stale` divergence needs a rule change. |
| 7 | **One candidate identity from public init to FINAL**: bind commit, binary and addon digests, store format, observed mode and fixture digest; test a mode-only and a caller-only change against an old receipt. | A-X3, A-W13 | A green FINAL belongs to the exact binary that is eligible to switch. | Owner (evidence-identity gate). |
| 8 | **Eval gates get absolute floors, not only relative ones**: E1 known-positive retrieval, E2 required case IDs kept in gbrain-evals, Cat 13 nDCG from each engine's own ranking, fix graph-signals slug hashing (recall@5 = 0 in both arms). **Check the provider-returned judge ID** at the response boundary, including cache replay and the OpenAI shim. | A-W9, A-W10, A-W11, A-W14, A-X7, audit D7, D8 | Common-mode failures and wrong-judge scores stop counting. Controls run at zero model spend. | Owner (gate and threshold), with the eval owner. D8 goes to the eval owner now. |
| 9 | **Re-forecast dates against the Dec 14 08:00 UTC override expiry**: forecast C1, release freeze, per-brain eligibility and default switch separately; budget 14 days for the middle case. Freeze format once and run the restore drill on the bytes that will swap. | A-W18, A-X5 | No full observation epoch is lost to a late format change or an expired override. | Owner (dates). Ember for the drill under the existing freeze rule. |
| 10 | **One coordinator per manifest generation; regenerate the manifest from named current bases** (drop the landed MF-1/MF-2 slots; trunk is now `af5f964b4b`, manifest `ac860b56db`); one worker per part; reuse pinned diagnostic artifacts; count open PR slots before a batch (if all 7 open Rust PRs count, 1 of 8 slots is free). | A-W16, A-W17, A-X4 | Fewer duplicate runs (about 81 runner-minutes per avoided Rust rerun at the 5.1c rate) and one owner per trunk. | Ember (coordination; caps unchanged). |

Not in the top 10 but worth keeping: the failover unanswered-write contract (A-W15, A-X6; owner, before multi-user promotion), the crate-split call-site inventory and per-workload speed measurement (A-X8; Ember for the inventory, owner for any architecture or default threshold), Opus F7 (golden files in /ship review) and P3 (`secrets_redacted` notice), and a per-mutation receipt for the injected-bug score (A-W7, Opus F6).

## 5. What Ember can do now

- Rank 1 diagnostic matrix; rank 2 privacy fixes and tests inside B2/C2/D2/F2, including the owner-lookup fix and the seeded-opener carry-through; rank 4 real-init launcher; rank 5 (M1-M3 PRs and the C1 cut CI step); rank 6 C1 compare fix; rank 9 restore drill; rank 10 coordination and manifest regeneration.
- Audit D1-D3 and D7-D12 stay with Ember, per Ember's ruling. D8 goes to the eval owner.
- Fixes Ember already owns: the `internal/docs/` path fix in the packet, the manifest MF-1/MF-2 fix and deleting probe schedule d6a3a075.

## 6. What needs the owner

- Gate and threshold changes: ranks 3, 7, 8 and the blocking half of rank 4; making the rank 2 fixture a standing gate.
- Order and date changes: moving C1 ahead of the last slot (rank 1); the re-forecast and 14-day middle budget (rank 9).
- Audit decisions D4, D13, D14 (paid lanes report success when `GBRAIN_PAID_LANES=0`) and D6 (quality baseline key omits the gbrain-evals commit). D5 (E2E has no `pull_request` trigger) is already open as audit ask A in home thread e5653691 and is not asked again here.
- Reviewer coverage: a `GEMINI_API_KEY` (Ember already asked) and switching session aeeb2731 to "Fable code + GPT review".

## 7. Gaps and caveats

- **Gemini missing.** No key on this machine. A schedule with `gemini-4-carbon` ran on `claude-opus-5-5` instead.
- **Fable missing.** Session aeeb2731 cannot see its model ID and did no review work.
- **Schedules are unsafe for model-specific work.** `schedule create` accepted `bogus-model-key-xyz`, a schedule's reasoning effort is `none` and an agent cannot change it, and the run cannot message back. No reviewer ran on a schedule. No list of valid model keys was reachable.
- **Probe schedule d6a3a075** (one run, Jan 1 2027 3 AM PST) could not be deleted from this session; Ember owns it.
- **Ember's home session** was not readable through `team-read`; the memory transcript was used.
- **5K cap.** No live brief still runs on the old cap. Session 4db8d9da's opening brief says "about 5K source lines", but it received the ~15K update in its thread on Dec 5 at 6:36 PM PST, with no later 5K instruction.
- **Same-family synthesis.** This file is written by claude-opus-5-5, the builders' family. The ranking and the "Ember or owner" split are its judgment; the findings come from the reviews linked above.
- **Pins.** Plan review against packet `22c46ecfe3`, master `f7a94e318c`, trunk `c75cce9076`, manifest `ef590240a5`, privacy head `d7947ebc45`, gbrain-evals `4cfff15c27`. Trunk and manifest moved during the run (`af5f964b4b`, `ac860b56db`).
