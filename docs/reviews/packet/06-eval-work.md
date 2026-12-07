# 06. Eval work (an eval Autobot)

Scope: the work of an eval Autobot (a Vorflux agent that runs the nightly engine benchmark and the behavior checks for the gbrain Rust engine, and writes the harness PRs in gbrain-evals). Everything here is read-only research: I read two repos (`garrytan/gbrain-evals` at main 4cfff15c, `garrytan/gbrain`), GitHub PR data and Vorflux session transcripts. I posted nothing, pushed nothing and changed no branch.

State as of the evening of Sun Dec 6 2026 (PST). Link base for sessions: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/<id>

Names: "the owner" is the repository owner. Ember and GBrain Minder are the two named agents. Other bots are described by role.

## The review question

**Can the nightly Rust gate pass on a broken engine?** Short answer: yes, in four ways, all small, and none of them has been seen to happen. The gate proves "Rust returns what Postgres and PGLite return". It does not prove "Rust is a working engine".

| # | Way the gate can pass on a broken or fake engine | Where (file:line) | Who catches it today |
|---|---|---|---|
| 1 | All three arms run the same engine (for example Rust quietly hands work to PGLite). Identical results are a pass by design. | Gate compares Rust to Postgres and to PGLite only, `gate-suites.ts:303-315`. | Nothing in the gate. The Rust runner throws instead of falling back (`eval/runner/eval-engine.ts:238-262`), and the receipt label is the configured value, not read from the running engine (`cat13-conceptual.ts:1686-1691`). |
| 2 | Both sides return nothing for a query. The score difference is 0, so the row passes. | Nightly `gate.ts` (Nov-22 copy, transcript row 621): tie rule needs `!refused` and `!empty` only on the Rust side; if TS is also empty the diff is 0. | The run is marked invalid inside cat13 when a vector arm is lost or a search fails (`cat13-conceptual.ts:1866-1872`, `:2096`), and a human reads the refused / empty / degraded counts in `RESULTS.md`. |
| 3 | Rust is better than TS. The floor is one-sided (`lo >= -0.018`), so "too good" also passes. | `gate-suites.ts:441`; rule at `:104` (`paired-bound`, floor `-RUST_RECALL_DELTA`, 0.018 at `eval/runner/engine-bench/lme-recall.ts:80`). | Human read of the metric equality against the baseline. |
| 4 | Same set of top 5, different order. A query counts as tied if the SET matches. Order flips are listed, not gated. | `gate-suites.ts:307` (`tied` is `sameSet`), `:312` (a tied query takes the TS value, so delta 0). | The nightly copy requires an identical ORDERED top 5 (stricter), and `RESULTS.md` reports "0 lists changed vs night N-1". |

What the repo gate does check (good): the receipt engine must equal its directory name (`gate-suites.ts:365`, NOT_RUN otherwise); every engine used the same overlay commit (`:395`); the Rust receipt carries an addon sha256 (`:397`); embed-cache misses are 0 for Postgres and Rust (`:400`); query sets are full and identical with a gold fingerprint (`:432`); a run only counts when `run_status === 'completed'` (`:277`); a missing per-query row gives a null bound and fails (`:311`, `:441`).

What the nightly copy of the gate (a session-sandbox script `gate.ts`, descended from `diag-gate.ts`) does not do, as far as I saw: it does not compare `receipt.engine` to the directory name, and it records `run_status` without gating on it. I read the Nov-22 source from the transcript (row 621) and the later `sed` patches that added the `GATE_RUNS` variable and a stability loop (rows 1131 and 1133). I never saw the final night-18 copy. That is gap G1 below.

Absolute quality is not gated by code at all. Equality with the baseline (nDCG@5 55.67, P@5 27.41, R@5 79.49, MRR 67.54, 548 probes) is a human read of `RESULTS.md`.

How the engine label is decided (so a reviewer can judge "is it really Rust?"):

| Step | Where | What it does |
|---|---|---|
| Choose engine | `eval/runner/eval-engine.ts:32-38` | Reads `GBRAIN_EVAL_ENGINE`. Unset means PGLite. An invalid value throws. |
| Missing Rust | `eval-engine.ts:238-262` | The Rust arm throws `EvalEngineUnavailable` when the engine or addon is missing. No silent fallback. |
| Pre-flight refusal | `cat13-conceptual.ts:1765-1790` | Writes a skipped receipt and exits 69. |
| Receipt label | `cat13-conceptual.ts:1686-1691` | `engine.kind` is the configured option (`selected_by` says env or default). It is not read back from the live engine. |
| Postgres label | same area | `postgres_server` comes from the URL only. |
| Harness | `run-one.sh` | Sets `GBRAIN_EVAL_ENGINE=$engine` itself, so label and env agree. |

## 1. Nightly 3-engine cat13 bench

Session: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/e2c29f21-c9f6-4282-896b-953492ee6035 (a long-running nightly brief; 18 reports posted, 17 measured nights, by its own streak line: 0 regression calls, 0 false alarms, 1 missed catch).

What it measures: cat13 is the concept-recall bench (548 probes). Three engines (PGLite, Postgres, Rust) are scored on the same corpus with a cached embedding set, so no paid calls.

| Item | Fact |
|---|---|
| Baseline | gbrain build 6ad51d6b, committed in draft PR 518 under `docs/benchmarks/2026-11-18-engine-baseline/`. It has PGLite and Postgres rows only. Rust was blocked at 6ad51d6b and at dbc85b2d. No Rust row exists at the baseline build. |
| Nights 12-18 | In the "Week of Nov 30" section of the PR 518 README. All seven nights show identical metrics for the three engines, 0 of 548 top-5 lists changed, Rust diagnostic gate passed. |
| Night 18 (Dec 6) builds | tag v0.60.811.0 adec006d54fedadf0fa35aa2b0af218b290fb3cb; gbrain master af096d47f4e93cebd622a8d2aca139ccc058caca; rust-engine/main d840700ca271bf4e9b56fedba98a78f9f70e1520; gbrain-evals main bb66c4c24256c6854beba0aeb6dc149a083fdae1. |
| Night 18 gate | `clusteredPairedDelta`, seed 20261117, 10,000 resamples, 548 of 548 ties, lower bound 0, PASS, 0 refused, 0 empty. |
| Latency (warm) | Rust p50 / p95 17 / 23 ms. PGLite 202 / 221 ms. See the condition in section 2 before quoting these. |
| Which Rust | The release addon (tag and master builds) still refuses writes, so there is no official Rust row. Rust cat13 runs on the rust-engine/main trunk addon, called "Rust diag" in the README. |

Check of the claim "0 of 548 lists changed". It is stated per night in each night's `RESULTS.md` ("Delta vs 6ad51d6b 0/0/0/0; 0 lists changed vs night N-1"). Two different comparisons are mixed in that sentence:

| Comparison | How it is made | Strength |
|---|---|---|
| Against the baseline | Equality of four metrics at 2 decimals. | Weak: two different top-5 lists can give equal rounded metrics. |
| Against the previous night | Ordered top-5 list comparison per query. | Strong, and transitive across nights, so it supports the "no list changed all week" claim. |

Rounds: nights 12-16 ran three rounds per engine, nights 17-18 ran one (`GATE_RUNS=1`), so the repeat-stability evidence is thinner for the last two nights. I did not check nights 12-14 one by one.

Where the evidence lives (important for a reviewer): the README says nightly receipts are not committed. The per-night folders (`RESULTS.md`, `cat13/`, `summary/gate.out`, `summary/gate-summary.json`, `harness/gate.ts`, `config.json`) exist only in the agent's own sandbox under `/code/.generated_artifacts/nightly/night<N>-<date>/`, which is not on this machine. I read them only through transcript tool-call rows (the `RESULTS.md` writes are at rows 2294 for n15, 2552 for n16 and 2658 for n17). So the numbers above are what the agent wrote, not something I re-measured.

## 2. PR 518 (the baseline results PR)

| Field | Value |
|---|---|
| URL | https://github.com/garrytan/gbrain-evals/pull/518 |
| Title | Concept-recall bench can score gbrain on Postgres and the Rust engine, plus a first three-engine baseline |
| State | OPEN, DRAFT, MERGEABLE, +3430 / -0, head 9f41257e61 (as expected), branch `vorflux/cat13-engine-arm` |
| Commits | 61b1b2d08b, ad55412d17, 6c94404816, a43acb631b, 5331878ce1, 9f41257e61 |
| CI at 2026-12-07 00:32 UTC | 13 success, 5 failure, 1 skipped |

Failing jobs:

| Job | Reason shown | Cause confirmed? |
|---|---|---|
| `prereg-order` | New preregistration has no registry entry; add one under `docs/benchmarks/preregistrations.d/` | Yes, this PR's own gap |
| `tests (2)` | "Amendment A1: public preregistration hygiene and registry validation" | Not traced (likely the same missing registry entry) |
| `tests (4)` | "empty-array expansions under set -u (Bash 3.2)" | Not traced; main CI is green at 4cfff15c |
| `tests (6)` | "a paid run records its window ... paid_window" | Not traced |
| `merge-gate` (failed), `tested-tree` (skipped) | Follow from the failures above | Not traced |

Comments: the owner's note says this is a results-only draft and nothing lands now. The harness code moved to gbrain-evals PR 523. The results join the preregistered engine bench (PR 478) by a dated amendment once a Rust build serves vector search, measured on a named release. A repository-maintenance bot set a condition: no warm-latency number may be published until a degraded warm search counts as a failure (its finding N3 on PR 523 at head d0312f6a). The README "Week of Nov 30" section is already present at the head commit, so the latency figures in section 1 are inside that condition.

Gaps for this PR: the Nov-30 receipts are not committed; a gold-ID leak fix that I expected in the history was not found, so I left it out.

## 3. Unlanded gbrain-evals PRs (17)

All are OPEN, DRAFT, label `vorflux`, with 0 reviews. A repository-maintenance bot commented on Nov 29-30 that several conflict with main (after #673, then #691, #690, #698) and asked for a rebase or close. All links are `https://github.com/garrytan/gbrain-evals/pull/<n>`.

| PR | What it does | Head | Mergeable | CI | Base and what it waits on |
|---|---|---|---|---|---|
| 583 | Behavior checks on Postgres and Rust, not only PGLite | 447f3a39c8 | CONFLICTING | 18 success | main. Needs a rebase after #691 (engine-bench mode field), then the owner. Root of the stack 656, 657, 683, 720. |
| 581 | Engine bench creates every engine's brain at the run's embedding width | 1b289110df | CONFLICTING | 18 success | main. Conflicts in `lme-recall.ts` and `eval-engine.ts`. |
| 596 | Free checks: publish privacy, no-worker warning, Apple Contacts enrichment | e656a878dc | CONFLICTING | none reported | main. Needs rebase; the branch has no CI run. |
| 605 | Filtered-search correctness on PGLite, Postgres and Rust | 23b0e33595 | MERGEABLE | 13 success, 2 failure, 2 cancelled, 1 skipped | Base is the 581 branch. Review after 581. |
| 656 | Cat 9 and Cat 24 report what gbrain does today | 83b0f5fd37 | MERGEABLE | 18 success | Base 583. Do not merge before 583 takes main's gbrain pin v0.60.771.0 or newer. |
| 657 | Free checks: private deletions, derived-page privacy, reader rewrites, swap refusal, missing links, unfederate | 4d491975dd | MERGEABLE | 18 success | Base 583. |
| 682 | Commit screen flags shadow-mode and import-path changes | 978b73dcdb | MERGEABLE | 15 failure, 3 success, 1 skipped | main. Every job failed within seconds (checkout / job-hook stage; cause not confirmed). Needs the owner's approval and "merge commits only". |
| 683 | A failed shadow pre-read loses no save; backlinks never reveal a hidden page | 4adebe5d03 | MERGEABLE | `tests (4)` failed | Base 583 (carries two of its commits). |
| 684 | A delete during a nested save is kept when the save is undone | 3f84a12fcb | MERGEABLE | same failure | Base 683. |
| 685 | A later save is kept with shadow write comparison on | 2340ea7e76 | MERGEABLE | same failure | Base 684. Needs gbrain PR 10623 to pass on Postgres. |
| 718 | Report "incomplete", not "match", when an engine or night was not compared | 47812e84e9 | MERGEABLE | 19 success | main. No SHIP_RECEIPT; the PR says nobody has reviewed it. |
| 719 | Score Rust filtered vector search against the window Rust really searches | 9453df098b | MERGEABLE | `tests (4)` failed | Base 605. |
| 720 | Cat 37 waits for saves gbrain accepted but had not finished | 9a81390ca8 | MERGEABLE | 18 success | Base 583. |
| 721 | Checks that catch Rust swap regressions | 71a8c9e504 | MERGEABLE | 18 success | Base 685. Holds the registry entry for `engine-edge-checks.ts`. The `older-format-restore` check fails on rust-main because its fix is unmerged and has no PR. |
| 727 | Rust swap checks: exact JSON numbers, lost shadow-ledger write | 9a8785e632 | MERGEABLE | 18 success | Base 721. The fix it tests is not on master. |
| 728 | Embedding restamp on a large Postgres brain under a statement timeout | f3f73d944c | MERGEABLE | 18 success | Base 721. |
| 732 | A member's read of a rewritten page hides private facts and takes | 87a1631891 | MERGEABLE | 18 success | Base 721. The owner's `--as` preview still shows private facts. |

Stack shape: 581 to 605 to 719; 583 to {656, 657, 720, 683 to 684 to 685 to 721 to {727, 728, 732}}. PRs 596, 682 and 718 are separate on main. The `tests (4)` failure shared by 605, 683, 684, 685 and 719 is one test, "every file under eval/runner/ is a registry script or a classified helper" (I confirmed the exact test name on all five). It is a registration rule, not a behavior failure, and it probably clears when the registry entry in 721 or the stack base lands; I did not test that.

Reading for a reviewer: the stack is deep (nine PRs under one unreviewed root, 583), no PR has a human review, and three have merge conflicts. Nothing here blocks the nightly numbers, because the nightly runs from its own worktrees, but none of the extra checks gate anything in main until they land.

## 4. Multi-writer suite

Session: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/c3c1f4e0-b7b6-4b38-994a-149d885c07c4

PR: https://github.com/garrytan/gbrain-evals/pull/658, "A free check of what happens when several writers use one brain at once (PGLite, Postgres, Rust)". OPEN, DRAFT, head a75b514ef4, base main, CONFLICTING (the maintenance bot asks for a rebase after #690 and #698). No CI reports on its branch `vorflux/multi-writer-behavior-suite`. Last updated Dec 2.

Latest result, night 18 (Dec 6, $0, nothing pushed): builds multiuser 0a1f177f76 (0.60.809.0), master af096d47f4, rust-engine/main d840700ca2, suite a75b514ef4.

| Case | PGLite | Postgres | Rust (multi-user on) | Note |
|---|---|---|---|---|
| c1-c5, c7, c8 | pass | pass | pass | Rust run is proven `multiuser=true` from the running store, not from the flag. |
| c6 | fail | fail | fail | Known TypeScript race ("revision no longer matches"); same on all engines. |
| c8b (one-follower failover) | n/a | n/a | passed 3 of 3 | All 44 acknowledged writes were on the promoted follower. |
| c9 | not run | not run | not run | Fix (a) not landed. |
| b1, b2 | parked | parked | parked | |

Other points: with Rust switched off the result is byte-identical to the baseline aea5cc1052 and to main d840700ca2. In case c1, switch-off `owner_unavailable` counts were 11 and 14 (night 17: 8 and 12) and 0 were `not_sent`, so Ember's fix 6e2d7fe255 does not cover them. The suite marks a run INVALID unless the running store proves multiuser=true, which is the right guard against a mislabeled "on" run.

## 5. Fact-fingerprint locale check

What it is: a fact is withdrawn by a hash ("fingerprint") of its text. The hash depends on lower-casing and whitespace rules, which differ between PGLite, Postgres hosts with en_US locale, and Rust. A mismatch can make a forgotten fact come back, or send a withdrawn fact's text to a paid provider.

| Piece | Where |
|---|---|
| Unit test (in gbrain) | `test/fact-fingerprint-corpus.test.ts`, added in gbrain PR 10120 (commit 1c313c2c5d, Nov 23). The Rust fixture `rust/crates/gbrain-store/tests/fixtures/fact_fingerprints.json` equals what PGLite computes; a Postgres host differs only where its own `lower()` or `[[:space:]]` differs. Related: `fact-fingerprint-search-path.test.ts`, `shadow-fingerprint-probe.test.ts`. |
| Nightly check | A harness script in the agent's sandbox, `harness/fingerprint-locale.ts` (source at transcript row 872, fixes at 873 and 875). Not in any repo, and not in any gbrain workflow (I searched `gbrain/.github/workflows` for "fingerprint", "en_US" and "locale": no hits). |
| How it runs | `GBRAIN_EVAL_ENGINE=pglite|postgres|rust bun fingerprint-locale.ts <out.json> [--icu-url ...]`. Invented text only, $0. It checks fingerprints through the SQL functions and character tables on PGLite and Postgres; on every engine it remembers claims, reads fingerprints back, then withdraws claim A and expects: A expired, D still active, re-remembering A refused. Postgres runs on en_US.UTF-8 plus an ICU database (`fp_icu`). |
| Bug it relates to | gbrain PR 11132, "A forgotten fact stays forgotten on the Rust store after a seed from an en_US Postgres brain" (MERGED; session 08d417d6-9b8e-4bee-a918-565f407a2318). Cause: a v1 / v2 hash mismatch on U+0085. A flaky CI failure on it was test pollution on master, diagnosed by GBrain Minder. Earlier, commit 4eac4660a8 made the Rust embedding scans match the locale-folded v2 hash. |

Latest results the agent recorded:

| Night | Ran? | Result |
|---|---|---|
| 13 (Dec 1) | Yes | Rust differs from PGLite on 0 of 17 cases; Postgres (libc) differs on 3 of 17 (nel, u1680, circled), which is expected from the host's own rules. All withdraw tests pass on all three engines. |
| 14 (Dec 2) | Yes | Summary identical to night 13 (the agent diffed it: IDENTICAL). ICU database and character tables recorded. |
| 15, 16, 17 | Skipped | Agent's rule: skip when the fingerprint code or corpus did not change. Night 16 skip reason: `withdrawal-schema.ts` and the corpus did not change. Night 17: `withdrawal-schema.ts` and `rust/crates/gbrain-store/src/trust/` did not change between 7a0a6590c9 and 6c3983265b. |
| 18 (Dec 6) | Not run | The night's brief skipped it. |

Review points: the newest measured run is night 14, which is before the Dec 4 fix commit 4eac4660a8 was in any build the check saw (that commit was already in the night-16 build, and night 16 skipped). So I found no run of this check on the fixed Rust code. The unit corpus test in gbrain is the only coverage of that fix that I confirmed. The skip rule keys on two file paths, so a change to the Rust embedding scans (as in 4eac4660a8, which touched `trust/fingerprint.rs` and `trust/withdrawals.rs`) is only covered if it is inside `trust/`. This is gap G4.

## 6. Pre-gate follow-up

Session: https://us1.vorflux.com/04f92402-d3d1-45df-a3c5-fc5824db1130/agent-sessions/193c4aa5-a2ff-491e-96e7-eb26f01851fa. Its first brief was gbrain's nightly engine pre-gate: PR 10954, merged Dec 4 (8:16 PM PST). The workflow is `.github/workflows/engine-pregate-nightly.yml`, running `scripts/engine-pregate.ts --evals .context/gbrain-evals --out ... --per-type 8`. Per engine it runs an import smoke test, the 32-check memory-verb suite over CLI and MCP, and 48 LongMemEval-S questions through keyword, vector and hybrid search.

On Dec 5 the job failed only at the step "Fail when the Rust addon is missing or the Rust engine was not checked", with "Rust: import refused on master (engine_capability_missing persistence_journal)". That is the known Rust gap until the Rust parts land.

The follow-up PR: https://github.com/garrytan/gbrain/pull/11153, "File an issue for every nightly engine check failure except the known Rust gap".

| Field | Value |
|---|---|
| State | OPEN, DRAFT, MERGEABLE, base master, branch `vorflux/nightly-engine-check-issues`, head ac6ffba8ade45f60c784a9c9be0fc22a37bb63c8 |
| Size | +543 / -13, 4 commits, 9 files, 0 reviews |
| CI at 2026-12-07 01:36 UTC | 24 success, 1 failure ("enumeration and census tests (1/2)"), 1 in progress ("Engine pre-gate (PGLite, Postgres, Rust)"), 2 cancelled, 32 skipped. Failure cause not read. |

What it changes: a red nightly run now files a new GitHub issue unless the run is clean apart from the known Rust import refusal. Before this, a red run filed nothing, so a new failure could hide behind the known gap. It also puts a time limit (180 s default) on the snapshot restore; a demo with a fake hung rsync stopped after 2 s instead of freezing.

The PR body lists three open findings that need the owner's decision before it leaves draft (the two fix rounds were used up):

| # | Where | Problem | Proposed fix |
|---|---|---|---|
| 1 | `scripts/engine-pregate-issue.ts:37` | Any Rust refusal that names a missing capability counts as the known gap, so a different lost Rust capability would update the standing issue and open no new one. | Accept only the capabilities seen today and require at least today's Rust pass counts (16 CLI, 8 MCP). |
| 2 | `scripts/engine-pregate-issue.ts:70` | A report that parses but has a non-string verb status makes the router throw before any issue is filed. | Read the status only when it is a string. |
| 3 | `.github/workflows/engine-pregate-nightly.yml:252` | The artifact download step has no time limit; a stall can use the whole 10-minute job and no issue is filed. | Add a step `timeout-minutes`. |

A deferred critical finding also stands: `scripts/engine-pregate.ts:665` and `:670` (snapshot disposal and creation are synchronous and can block the event loop, so no report is written). This code predates the PR.

Review point: finding 1 is the same kind of risk as the gate question at the top of this file (a known failure hiding a new one).

## 7. Model-swap risk in AI-judged evals

Question: for each AI-judged eval, does the code check which model actually answered, or does it trust the configured name? Context: Vorflux schedules silently fell back to Claude Opus when given a Gemini model key (shown by the owner's team). That is a schedule setting, not an API call in these evals, but it is the same failure shape, and Gemini judges are used here (R138 profile: Gemini 4 judges OpenAI rows, `live-recall/task-judge.ts:46-52`). All paths below are under `/code/garrytan/gbrain-evals/eval/runner/` at main 4cfff15c.

Strong: the run fails when the served model is not the configured one.

| Eval | Where | What is checked |
|---|---|---|
| LongMemEval answers (secondary grounding judge) | `longmemeval-answers.ts:292` | Throws "unknown judge model/output/usage" unless `response.model === p.judge_model` (`JUDGE_MODEL` at `:19`, profile check `:138`). Every raw response is stored first (`:291`). |
| Cat 36 grounded answers | `cat36-grounded-answers.ts:233-235` | Throws "judge response model or usage mismatch" unless `result.model === options.profile.judge_model`. |
| B1 audit agent runs (reader, not judge) | `b1-audit/paid-loop.ts:338-346` (`auditServedWrongModel`), used at `:358` and `:1230-1232` | Marks answers from an unexpected served model as not valid evidence, with an allowance for dated suffixes. |

Partial: the served model is recorded and compared between runs, but not against the request.

| Eval | Where | Gap |
|---|---|---|
| Cat 35 (transcript distill judges) | `cat35-judges.ts:96-135`, `:215` (records `resp.model` per call); `cat35-transcript-distill.ts:1639-1652`, `:1818` | Counts the served model per run and suppresses cross-run deltas unless both receipts name exactly one identical real model. It does not compare served to requested, so a run that is wrongly served the same wrong model twice still compares as equal. The comment at `:96-98` itself calls this "best-available evidence, not an immutability proof". |
| Live recall judges (counted judge, second judge, labellers) | Mapping at `live-recall/task-judge.ts:46-70`; served versions reported at `live-recall/task-scorecard.ts:249-258`, printed at `:598`; collected at `memory-qa/qa-v2.ts:497` | `assertJudge` (`:65-68`) checks the family from the configured NAME only. Served versions are printed in the scorecard, but I found no code that fails a run when the served model differs from the judge named. A swapped Gemini or GPT judge would show up only if a person reads the "Judge versions" line. |
| Facts-absorb gate | `facts-absorb-gate.ts:237-242` | `resolved_model_matches` compares one expected model with the models in the metering proxy's call log. I did not check whether that log field is the request or the response, so I cannot say which it proves. |
| Particle reader (W10) | `batch/w10-particle.ts:305`, `:416` | Fails unless `response_model === 'particle-ai/particle-1'`. Strong for that reader, but it is a reader, and no equivalent exists for the Gemini or OpenAI judges. |

Weak: the code trusts the configured name.

| Eval | Where | Gap |
|---|---|---|
| Cat 29 (think vs search) | Judge model constant `cat29-think-vs-search.ts:109` (`claude-haiku-5-5`), call at `:455-461`, receipt at `:953`; think side `:827`, `:940` | The judge call reads only usage and the tool output; it never reads `response.model`. The receipt records the configured judge model. `think_model_used` is `r.modelUsed` from gbrain, which comes from `resolveModel` in gbrain (`src/core/think/index.ts:692`), so it is the model gbrain chose to ask, not the one that answered. Nothing would notice a swapped think or judge model. (A run needs an Anthropic key; nights 15 to 17 skipped Cat 29 for "no Anthropic key", so it has not been measured nightly.) |
| Default BrainBench-style judge (`scoreAnswer`) | `judge.ts:150` (default `gpt-6.2-astra`), call `:498-499`, receipt `:583`, `:608` | Receipts carry `judge_model: model`, the requested name. The response model is not read. |
| OpenAI judges through the shim (every OpenAI judge that goes through the Anthropic-shaped client, including Cat 29, 35, `judge.ts`) | `openai-judge-shim.ts:69` | The shim sets `model: json.model ?? model`. If the provider omits the model field, the request name is written in its place. That hides the "no model field" signal that Cat 35 relies on (`cat35-judges.ts:107-116`, the "null" key), and it would satisfy the strict equality checks above. |
| Hygiene arm-matching | `eval-hygiene.ts:2924`, `:3030` (`MODEL_MISMATCH`) | Compares the configured model strings of the two arms of an A/B. It proves the arms were configured alike, not that the same model served both. |
| Nightly judge mapping | `nightly/adapters.ts:66`, `:69` (`judgeFor`, `cat40JudgeFor`) | Name mapping and a same-family rule only. |
| Cat 20 judges | `cat20-judges.ts` | I saw only the header and the file has no model fields, so it takes judge identity from the receipts it reads. I did not trace those receipts. |

Other transports record the served model without enforcing it: `memory-qa/qa-v2.ts:325`, `:347`, `plain-baseline.ts:51`, `:66`, `pilot/call.ts:62`, `batch/transport.ts:87`, `:173`, `providers/openai-compatible.ts:322`, `batch/ledger.ts:104-105`. `providers/openai-compatible.ts:41-43` holds a table of the id each provider should report (for example `gemini-4-neon`, `gemini-3.8-flash`), but I found it enforced only for Particle (above).

Suggested reviewer asks (not done by me, read-only task): (1) one shared check "served model equals requested, allowing dated suffixes", reusing the logic of `auditServedWrongModel`; (2) remove the `?? model` fallback in `openai-judge-shim.ts:69`; (3) apply the check to Cat 29, `judge.ts` and the live-recall judges, especially the Gemini judge under the R138 profile.

Related work in this repo that I did not read in depth: PR 741 (R138 cross-family judges with a Gemini 4 reader) and the `live-recall` and `q1-second-judge` tests.

## Gaps (what I could not read or confirm)

| # | Gap |
|---|---|
| G1 | The final night-18 `gate.ts` and the nightly receipts (`RESULTS.md`, `cat13/`, `gate-summary.json`) are not in any repo and not on this machine. I relied on transcript rows of session e2c29f21 (rows 621, 872-875, 1131-1133, 2294, 2552, 2658). Nights 12-14 were not read one by one. |
| G2 | Slack-thread links for the nightly reports and the owner's open decisions (the agent lists five decisions A-E: land the eval PRs, raise the budget, purge and mute, per-engine bands, solo regression issues) were not available; I could not read the threads. |
| G3 | Causes of CI failures were not read for PR 518 (`tests (2)`, `tests (4)`, `tests (6)`, `merge-gate`), PR 682 (15 jobs failing in seconds), and PR 11153 (`enumeration and census tests (1/2)`). The `tests (4)` category-registry failure is confirmed by name on five stack PRs only. |
| G4 | No measured run of the fingerprint check after the Dec 4 Rust fix; the latest run is night 14 (Dec 2). |
| G5 | Cat 20 judge identity and PR 741 / `q1-second-judge` were not traced for model-swap checks. The facts-absorb gate's "resolved model" source (request or response) was not checked. |
| G6 | PR 596 has no CI run, so its health is unknown. |
| G7 | I did not independently re-run any benchmark or check; all numbers are the agent's records, the PR README, or GitHub state at the time stated. |
