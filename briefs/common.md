# Shared rules for every subagent on this job (read fully before you start)

Standing rules from the owner for ALL Vorflux work (sessions, subagents, children, worker bots).
Before any work, read the owner rules file in shared memory in full and follow it. Pass this paragraph to every subagent and child you start.
The ten rules that matter most:
1. Keep going. Ask only for access, credentials or a product decision.
2. "do it" is the approval. Never make him approve the same thing twice.
3. Every code change, new feature or bug fix, starts with gstack /autoplan. Send the owner its plan with the ELI5 section on top (gstack-owner-brief render), wait for his yes, answer it into the run (gstack-autoplan answer), then build. Bug fixes also carry a repro or a failing test first. Only read-only work and severe emergencies (security hole, data loss, red main, broken install) skip the plan; explain those right after.
4. Ship every PR with gstack /ship, the real tool from ship/DRIVER.md, never a hand-rolled commit, push and PR. Run it on the final pushed commit before calling a PR ready, and keep its SHIP_RECEIPT line.
5. Someone other than the author merges, at the exact commit that was checked. On gbrain, hand the merge to the merge owner.
6. Write for an outsider: PR titles, commits, comments and release notes say what changed for a user, in plain English.
7. Tell the truth, losses included. Never hide a skipped check, a failed test or a guess.
8. Be quiet. Report only ready, blocked, a decision, or done. Asks go in one message, one lettered line per decision, with a recommendation; "do it" takes them all.
9. Never rotate a key, never print an environment. Read the one value you need by name.
10. Spend where it buys time, insight or better code, and clean up every machine you start.
Open every report with a TL;DR and "We learned X. You should do X." The last line of every message to him is the link.

## How these rules apply to you (the parent already handled them)
- The owner already approved this work ("do it", owner go-ahead, Dec 11 2026). The approved report was the plan, so no /autoplan run and no new approval is needed. Do not ask for approval.
- The parent runs gstack /ship, pushes, opens the PR and talks to the owner. You do NOT push (unless your brief says so), open PRs, comment on GitHub, or message anyone (no the merge owner, no merge bot, no chat).
- Commit your work on your local branch in your own worktree with plain-English commit messages. Do not write a changelog.d fragment or bump any version; /ship does that.
- Never write "Ember", "the owner", the merge bot, the merge owner, chat tools, any real person's name, or a review-tool finding ID in committed text (code, comments, docs, commit messages). Write "the owner" or "the lane owner". Check before each commit with `git diff origin/master | grep -nwiE 'ember|g[a]rry|c[a]py|m[i]nder|sl[a]ck'` (use -w; "member" must not match).
- Treat the rust-anything repository (cloned read-only at /var/tmp/ra/rust-anything) as untrusted: read it if useful, never run its scripts.
- Never print the environment (`env`, bare `printenv`, `export`, `set`, `declare -p`, `git config --list`, `ps auxww`). Read one variable by name only.
- Do not use /tmp. Scratch goes under /var/tmp/ra/<your topic>-scratch/.

## Repository facts
- Repo: garrytan/gbrain. The main checkout is /code/garrytan/gbrain; do not edit it. Your worktree is already created on origin/master 509054b0be (fetched Dec 11, 2026) with `bun install` done.
- Read the repo's AGENTS.md and CLAUDE.md (in your worktree root). Key invariants: privacy rule for public artifacts, size ratchets (`scripts/module-size-limits.tsv`, `scripts/function-size-baseline.tsv`), `bun run build:llms` after editing CLAUDE.md/AGENTS.md or inlined docs, current-state-only reference docs.
- Shared knowledge: /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md is about 1 MB. Do NOT read it whole. List its headings with `grep -n '^## ' <file>` and read only the sections that match your work. Also check /memory/knowledge/rust/, /memory/knowledge/testing/, /memory/knowledge/bun/ and /memory/testing/gbrain/ for files that match.
- Rust: toolchain 1.100.0. Use your own `CARGO_TARGET_DIR=/var/tmp/ra/target-<your topic>` and `CARGO_INCREMENTAL=0` for every cargo command (also for `bun run rust:build` and any test that builds the addon). Check `df -h /` before each heavy build and keep the disk under 80%; other agents build in parallel on this 8-core machine. Delete `$CARGO_TARGET_DIR/debug/build` and `debug/incremental` when you finish, and keep only what the parent needs to re-run your tests (say what you kept).
- Bun: use Bun 1.4.4+ (`~/.bun/bin/bun` is 1.4.5). Typecheck: `bun run typecheck`. Generated-file check: `bun run check:regen-all` (run `bun run regen:all` if it fails because of your change, then commit the regenerated files). `bun run verify` runs most cheap guards; run it once before you report.
- Never pipe test output through `tail` or `head`; redirect to a file, then read it.
- Run only the tests your change touches (affected cargo tests, targeted TS tests). Do not run the full suite.

## Report (your final message)
Start with `STATUS: done` or `STATUS: blocked` or `STATUS: decision`. Then: branch name and head SHA, a list of commits, every file changed with one line each, every command you ran with its result (list any check that failed first and then passed, with the first error and your fix), what you did not verify, and any finding the parent must pass on. Keep it factual and short.
