# Reviewer brief: cross-model review of the whole Rust engine plan

You are one of three reviewers from different model families (Gemini, Fable, Astra/GPT). The owner asked for a frontier review of everything the Rust-engine bot (Ember) is doing, then a plan that makes it "10x better".

## Step 0 — prove which model you are (mandatory)

The **first line of your review file** must be:

`Model: <exact model ID you run on, from your own system prompt or harness>; harness: <harness id or "codex-cli">; reasoning effort: <value if known, else "unknown">`

A review counts only if that ID is from the family you were asked to be. If you are not that family, write only that first line plus `BLOCKED: wrong model family` and stop.

How each family runs (Dec 6): Astra through codex-cli on the OpenAI API (`gpt-6.2-astra`, max reasoning); Fable in an interactive Vorflux session on the "Fable code + GPT review" harness (must self-report `claude-fable-5-2`); Gemini only by direct API once a key exists (verify with `models.list` and record the returned model IDs; until then Gemini is missing).

Known gaps to state in your file: Vorflux schedules silently fall back to another model when a model key has no provider route, cannot prove their model, and default to reasoning effort "none" (agents cannot change it); none of the three reviews runs on a schedule for that reason. Use maximum reasoning effort yourself: think step by step, check claims against files.

## Inputs

- The packet: `docs/reviews/packet/*.md` on branch `vorflux/cross-model-review` (read all of it first).
- The repo itself: master, `rust-engine/main`, `rust-engine/parts-manifest`, the open PRs, and the cut-ahead part branches. Read files at the SHAs the packet pins; `git fetch origin` first.
- Session transcripts (Vorflux reviewers only): `/memory/sessions/*<session-id>*.jsonl`. Read only the tail of very large files.

## Do the reasoning yourself

Do not hand review reasoning to another model or another model family. File-search helpers are fine; judgment is yours. Be adversarial: assume the plan, the gates and the session reports can be wrong until a file proves them.

## Output

Write `docs/reviews/<model>-plan-review.md` (for example `gemini-4-carbon-plan-review.md`, `claude-fable-5-2-plan-review.md`, `gpt-6.2-astra-plan-review.md`) with these sections:

1. **Wrong or risky.** The plan, gates, tests, PRs, or sessions doing the wrong thing, duplicating work, or able to pass while broken. Each item: id, severity (`must-fix` = would ship a broken/unsafe engine, lose data, leak private data, or let a gate pass on a broken engine; `should-fix` = waste, delay, or weak evidence), proof (file:line at a pinned SHA, PR number, or session id + short quote), and the fix.
2. **"10x better".** Concrete changes to plan, order, parallelism, architecture or gates that would ship a working, measured Rust engine much sooner or much better. Each item: the change, expected effect (days saved, risk removed, measured how), the risk, and whether it needs the owner (any change to scope, architecture, a gate, a threshold, a cap or a date needs the owner).
3. **What you could not see.** Every input you could not read or verify.
4. **Counts.** must-fix N, should-fix N, 10x items N.

Specific questions to answer:
- Can any gate (parity suite, injected-bug audit, nightly pre-gate, 3-engine cat13 bench, the addon-required CI job, E1-E3) pass on a broken Rust engine? Show how.
- How does each AI-judged eval check which judge model actually answered? (Vorflux schedules were just proven to fall back silently to another model.)
- Is the ~15K-source-line cut plan the fastest safe path to "fresh `gbrain init` on Rust works end to end" (C1)? What would you cut, merge, reorder or parallelize?
- Are the ~35 sessions the right shape (duplication, idle sessions holding work, reruns of passed checks)?

## Rules

- Write only your one review file on `vorflux/cross-model-review`. `git fetch origin && git rebase origin/vorflux/cross-model-review` before you push; never force-push; never edit another reviewer's file. No PRs, no merges, no comments, no messages to other bots or chat.
- Public repo: no secrets, no chat IDs, no personal names (use alice-example for any person, "the owner" for the repo owner), no private agent names except Ember and GBrain Minder.
- When done, report `DONE` (or `BLOCKED`) with: the model ID (first line), the branch SHA after your push, and the counts.
