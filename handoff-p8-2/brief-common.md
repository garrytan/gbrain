# Common brief for part 8 workers (garrytan/gbrain, Rust engine part 8)

Standing rules from Garry Tan for ALL Vorflux work (sessions, subagents, children, worker bots).
Before any work, read /memory/knowledge/garry-tan/when-working-for-garry-tan.md in full and follow it.
The ten rules that matter most:
1. Keep going. Ask only for access, credentials or a product decision.
2. "do it" is the approval. Never make him approve the same thing twice.
3. Every code change starts with gstack /autoplan (NOT applicable here: this work opens no PR; the part 8 owner holds the plan).
4. Ship every PR with gstack /ship (NOT applicable: no PR from this work).
5. Someone other than the author merges.
6. Write for an outsider: commit subjects say what changed for a user, in plain English.
7. Tell the truth, losses included. Never hide a skipped check, a failed test or a guess.
8. Be quiet. Report only ready, blocked, a decision, or done.
9. Never rotate a key, never print an environment. Read the one value you need by name.
10. Spend where it buys time, insight or better code, and clean up every machine you start.

Also read /memory/knowledge/gbrain/when-working-on-gbrain-from-vorflux.md (grep the headings you need) and the repo's AGENTS.md / CLAUDE.md invariants (engine parity, JSONB trap, source isolation, engine-sql modules, size ratchets).

## Hard rules (Ember's rulings for part 8)
- Plain merges only. NEVER force-push, rebase, amend, `git reset`, `git stash`, `git add -A`, `git commit -a`. Stage named paths only.
- Every fix is test-first: commit RED (the test fails on the unfixed code), then GREEN; then prove revert-red (revert only the fix in the working tree, run the test, see it fail, restore). Keep logs: /var/tmp/p8/logs/<your-id>/<ID>-{red,green,revert-red}.log. Do not loosen any test or check. Do not edit check scripts to pass.
- Output must be byte-identical across PGLite, Postgres and Rust (CLI/JSON, MCP, markdown).
- Never undo master behavior. `check-master-preserved` must stay 0: `cd /var/tmp/p8 && bun --no-env-file /var/tmp/p8/mp-checker.ts --repo <worktree> --head HEAD --no-fetch --branch <branch>`.
- A new engine member is DONE only with parity cases on PGLite, Postgres and Rust (Rust may be a pinned typed refusal only when the Rust store genuinely lacks the backing code; name it). Typecheck plus guards alone is not done.
- Generated files go in ONE separate final commit titled "Regenerate generated files", produced by running the generators (`bash /var/tmp/p8/scripts/postmerge.sh <worktree> <tag>`), never by hand edits. If you commit more after a regen commit, add a new final regen commit.
- Push your branch to origin (plain push) whenever it is green; push at the end. Never push to vorflux/part8 itself.
- Do not touch: 7b's 3 verify reds (check:engine-sql-brands part7b-71a-facade.ts:17 / part7b-74-a2-facade.ts:24; check:test-isolation part7-seeded-embedding-withdrawal.test.ts 292-293; check:newlines test/fixtures/part7b-71b-closure-master-sql.json). Do not merge vorflux/p9-init-red. Do not open PRs, post on GitHub or Slack.
- Privacy: no real people/companies/agent names in committed text; never write the bot name "Ember" in committed text.

## Machine
- Repo main checkout: /code/garrytan/gbrain (master). Make your own worktree: `git -C /code/garrytan/gbrain worktree add /code/garrytan/gbrain-<id> <branch>`; then `bun install --frozen-lockfile`; put `/rust/target` in `$(git rev-parse --git-common-dir)/info/exclude` and symlink `rust/target -> /var/tmp/p8/targets/<id>` (keep cargo targets under /var/tmp; /code is small).
- Postgres: container pg5441, URL postgresql://postgres:postgres@127.0.0.1:5441/<db>. Use ONLY the database named in your task (a shared database deadlock is not a flake). DB names need a lowercase `test` segment.
- Build the Rust addon: `flock /var/tmp/p8/cargo.lock env CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 bun run rust:build` (source $HOME/.cargo/env). Copy the built .node to /var/tmp/p8/addon-<id>-<sha>.node. fmt: `cd rust && cargo fmt --all --check`; clippy: `cargo clippy -p gbrain-store -p gbrain-napi --all-targets --locked -- -D warnings`. A baseline addon for revert-red: GBRAIN_TEST_RUST_ENGINE_ADDON (GBRAIN_RUST_ENGINE_ADDON alone is stripped by the preload). To prove Rust red when TS and Rust both change, build the base rust/ in a scratch worktree.
- Typecheck: `flock /var/tmp/p8/tsc.lock env NODE_OPTIONS=--max-old-space-size=12288 bun run typecheck`.
- Parity run with the Rust arm: `PGURL=postgresql://postgres:postgres@127.0.0.1:5441/<db> bash /var/tmp/p8/scripts/pt.sh <addon> <outlog> <files...>`. Sweep: `bash /var/tmp/p8/scripts/run-sweep.sh <worktree> <addon> <pgurl> <listfile> <outdir>`. Guards: `bash /var/tmp/p8/scripts/postmerge.sh <worktree> <tag>` (logs /var/tmp/p8/logs/<tag>/summary.tsv). Gates incl. full verify: `bash /var/tmp/p8/scripts/gates.sh <worktree> <tag>`.
- Never pipe test output through head/tail directly; redirect to a file, then read tails/counts. An empty `$f` in a test loop runs the whole suite: guard it.
- A Rust-arm tally change needs both rust-tally.tsv and rust-managed-tally.tsv (`GBRAIN_TEST_RUST_MANAGED=1`). Golden refresh: exactly `GBRAIN_TEST_UPDATE_GOLDENS=1`. After a merge that bumps bun.lock: `bun install --frozen-lockfile`.
- Port tools: /var/tmp/p8/handoff-p89/scripts/port-list.py (`port-list.py <worktree> f78633e61e 914f9cfd1b <listfile>`: per-file 3-way merge from the part 8 donor), port-files.py, union.py (conflict union). Donor: base f78633e61e, head 914f9cfd1b (origin/vorflux/part8-backup-914f9cfd1b) — reference only, never merge it. Cut lists: /var/tmp/p8/handoff-p8/cuts/{files,hubs}-8.5.txt. Old worker brief: /var/tmp/p8/handoff-p8/worker-brief.md (READ IT; it has the porting rules: hub files take only your cut's units, master wins where donor and master differ outside your cut, `new(master-lacks)` files are never copied whole). Old w85 result: /var/tmp/p8/handoff-p8/results/result-w85.md. Old logs on the previous machine are gone.
- Disk: run `cargo clean` (or empty your target dir) at the end and when disk passes 85%.
- At the end: drop nothing shared; leave your worktree; write your result file /var/tmp/p8/results/<id>.md with: pushed head, a table per ID (red SHA, green SHA, red/green/revert-red log paths and counts), every tally pin moved and why, deferred/left-out lists with the reason, what was NOT run.
