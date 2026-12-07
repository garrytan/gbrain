# Review packet: everything the Rust-engine bot is doing (Dec 6, 2026)

This packet feeds a cross-model review of the gbrain Rust engine work: the plan, the gates, the open PRs and every active agent session. Reviewers start with [REVIEWER_BRIEF.md](REVIEWER_BRIEF.md). Ember is the Vorflux bot that owns the Rust engine; GBrain Minder is the landing bot that merges PRs.

## Pins (read 2026-12-06 ~6 PM PST)

| Ref | SHA |
|---|---|
| origin/master | `f7a94e318c6a5a89af39f4895bcf9a4c1b1d0088` |
| origin/rust-engine/main | `c75cce9076c3f7904c038c7b87e30f9d8023a921` (6,602 commits ahead of master, 14 behind; diff 3,783 files +344,773/-37,539) |
| origin/rust-engine/parts-manifest | `ef590240a55d8abcdb16f7232a79f8d053306472` (plan p16.2) |
| origin/vorflux/m8-m9-extract-stubs | `d7947ebc45` (privacy fixes past `4ff8cc2cc1`) |

## Files

| File | What it holds |
|---|---|
| [01-plan-of-record.md](01-plan-of-record.md) | RUST_ENGINE.md, interfaces, the 12 research maps, beyond-engine research; stale and contradictory claims |
| [02-parts-and-crate-plan.md](02-parts-and-crate-plan.md) | Parts 5-9 cut plan (p16.2) as a table vs the ~15K cap; how cutting works; the crate boundary plan and its CI check |
| [03-open-prs.md](03-open-prs.md) | The 7 open Rust-related PRs (diff, CI, findings) and the 8 Rust PRs merged Dec 3-6 |
| [04a-sessions.md](04a-sessions.md) | Trunk, parts, C1, must-fix and runner sessions (one paragraph each) |
| [04b-sessions.md](04b-sessions.md) | Ember's own session, multi-user, K8m speed, audits, review runs, pre-gate, eval sessions |
| [05-rules.md](05-rules.md) | Ember's rules: merge bar, caps, order, dates, speed and swap gates |
| [06-eval-work.md](06-eval-work.md) | Eval work by an eval Autobot: nightly 3-engine bench, gbrain-evals PRs, multi-writer suite, fingerprint check, pre-gate follow-up, judge-model verification |
| [07-other-reviews-and-privacy-fixes.md](07-other-reviews-and-privacy-fixes.md) | Status of the per-fix review files; the 5 privacy-fix commits |

## Reviewer routes and model proof

| Family | Route | Proof that counts | Status at packet time |
|---|---|---|---|
| Astra (GPT) | codex-cli on the OpenAI API, `gpt-6.2-astra`, max reasoning | OpenAI `/v1/models` lists `gpt-6.2-astra` as the newest Astra (also `gpt-6.2-sol`); the run's model ID | starts after this push |
| Fable (Claude family) | interactive Vorflux session on the "Fable code + GPT review" harness (`claude-fable-5-2`, high effort) | the run self-reports `claude-fable-5-2` | waits for the owner to switch that session's harness |
| Gemini | direct Gemini API once a key exists; known keys `gemini-4-neon`, `gemini-4-carbon`, `gemini-4-argon`, `gemini-3.8-flash` | `models.list` + the model ID the API returns | **missing**: no Gemini credential on the machine |

Why not schedules: a Vorflux schedule given model key `gemini-4-carbon` started a session that self-reports `claude-opus-5-5`; a Fable-key schedule reported only "an Anthropic Claude model, version unverified"; `schedule create` accepts any string as a model key (a bogus key was accepted), so there is **no valid-key list** to check against; schedules default to reasoning effort "none" and agents cannot change it; scheduled sessions cannot message back. Fable is a Claude-family model like the builders, so it counts as the owner's named Fable reviewer, not as a different-family check.

## Corrections the packet writers found (read these first)

1. **Plan-doc paths moved.** `docs/designs/RUST_ENGINE.md` and `docs/research/` moved to `internal/docs/designs/RUST_ENGINE.md` and `internal/docs/designs/rust-engine/research/` (PR #11000, Dec 3). Ember's role text and some briefs still use the old paths. The crate plan is still at `docs/designs/RUST_STORE_CRATE_BOUNDARIES.md`.
2. **MF-1 and MF-2 already landed** (PR [11087](https://github.com/garrytan/gbrain/pull/11087) Dec 5, PR [11109](https://github.com/garrytan/gbrain/pull/11109) Dec 6), but the parts manifest at `ef590240a5` still lists them as unreproduced new work with Dec 9-12 slots (see 02). The manifest is stale on that point.
3. **"Ember merged PR 11109" is a misreport** in one session's DONE. GitHub shows every recent Rust PR merged by the landing bot's app. No evidence of Ember merging was found.
4. **PR size cap:** the owner raised the cap to ~15K source lines on Dec 5. Several older session briefs still say ~5K (see 04b). The current rule is ~15K.
5. **Parts 5-9 PRs are not open yet.** They are cut ahead and wait for full-unit proof runs; only 7 Rust-related PRs are open, 3 of them parked shadow-comparator drafts.

## Gaps (what this packet could not see)

- Ember's home session could not be read with the session-read tool ("Only non-private regular sessions in this workspace can be read"); its memory transcript (tail only) was used instead.
- Chat threads with the owner were not read; owner rulings come from Ember's role text.
- Sessions of other bots were read only where they relate to Rust engine work (eval sessions in 06).
- Nightly eval receipts for the 3-engine bench live only in an agent sandbox, not in a repo (see 06).
- Six p16.2 runner sessions started ~4:46 PM PST and had no result at packet time.
- Per-fix Gemini and Fable review files did not exist on origin at packet time (see 07).
