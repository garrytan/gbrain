# Text-rules Astra fixes onto master (ruling EMBER-text-rules-landing-1, owner go-ahead, Dec 11 2026)

Read /var/tmp/ra/briefs/common.md and /var/tmp/ra/briefs/ship.md (with "Resume notes") first and follow them. Background: /var/tmp/ra/a-text.md (outside Astra 6.3 audit, text-rules section) and the finished work on branch rust-engine/text-rules-module (worktree /var/tmp/ra/wt-textrules, head 75bd3b3f7b). Probe scripts and captured engine outputs from that work are in /var/tmp/ra/textrules-scratch/.

## Goal
One small PR from current origin/master (ffab42f2bb or newer) that applies ASTRA-001 and ASTRA-003 to master's EXISTING code, WITHOUT the text_rules module move (that move stays on rust-engine/text-rules-module for a later crate-split PR; do not touch that branch).

- Branch: rust-engine/text-rules-astra-fixes. Worktree: /var/tmp/ra/wt-textfix. CARGO_TARGET_DIR=/var/tmp/ra/target-textfix, cargo -j 4.
- ASTRA-001: master has two number-printer copies that disagree (facts.rs js_number_plain prints 1e21 as plain digits; vectors.rs js_number prints -0 as "-0"; shortest-digit tie cases). Make master use ONE ECMAScript Number-to-String formatter (place it where master's code layout fits, no new module tree), delete the other copy. Keep the JS number fixture generator (rust/scripts/js-number-fixture.ts), its fixture json, and its freshness test.
- ASTRA-003: resolve_offset in master's vectors.rs. Same refusals and error codes as PGLite and Postgres 17 (the walk form vs bigint form, captured texts on the text-rules branch).
- History: cherry-pick or re-apply the red commits first (03a1abb046 for 001, f345e4cd11 for 003), each its own commit, so red-then-green shows; then the fixes. Keep the three-engine parity cases (PGLite, Postgres, Rust).

## Gaps that must be fixed in the same PR (test first)
1. Source-scoped vector search with offset >= 1073741724 returns [] on Rust while PGLite and Postgres refuse. The offset is caller-supplied, so this is data-reachable. Add a red three-engine parity case, then return the same refusal and error code as the reference engines. Work out exactly when the SQL engines pick the walk form for a scoped search (capture it; do not guess). If matching it needs a design change (for example the store must estimate the scope's share of pages), STOP and report DECISION with evidence instead of shipping.
2. check_query "\"{value}\" is out of range for type vector" message gap (PGLite gave 22000 "infinite value not allowed in vector" for 1e39 / 3.5e38). Determine whether any public method (CLI, MCP op, engine interface reachable from TS) can reach it. If reachable: capture PGLite and Postgres 17 output, add a red case, fix. If unreachable: give the proof (call graph / the validation that blocks it, with file:line) for the PR body as a named loss.
3. hnswIterativeScan 'off' and pgvector < 0.8: not modelled; name it in the body as a loss (master Postgres uses pgvector >= 0.8).
If any fix needs a design change, report DECISION, not ready.

## Re-pinned unit tests
Changing an existing pinned expectation is allowed only as a correction to engine truth. For EACH changed pin, record for the PR body: the old pinned text, the captured PGLite and Postgres 17 output, and the exact command that captured it. If an old pin matched a real engine and the new one does not, that is a loosening: revert it.

## Hard rules
- Red first, then fix; revert each fix locally, confirm red, restore.
- Never loosen an existing case, never add an exception. If a fix turns an existing case red on any engine, stop and report DECISION with the count, names and diff.
- Under 15K source lines in the diff (count with git diff --numstat, excluding the fixture json if you must, and say so).
- Postgres: cluster at port 55433, data dir /var/tmp/ra/parity-scratch/pg/data, /usr/lib/postgresql/17/bin/pg_ctl. Use your OWN database `gbrain_test_textfix` (create it); DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test_textfix GBRAIN_TEST_ALLOW_DATABASE_URL=1. Another worker (edge-followup) uses the same cluster: never stop it while other sessions are connected; never `pkill -f` broad patterns.
- Do not touch /var/tmp/ra/wt-edge-followup, wt-gates-*, or their target dirs.

## Before ready (all at the FINAL head)
- Full parity suite (test/engine-parity/ plus the vector/number parity tests) on all three engines, with the addon built at the final head.
- Affected cargo tests, clippy -D warnings, `bun run typecheck`, `bun run check:regen-all`, `bun run verify`.
- A fresh /ship (run id ship-textfix-1) to a real SHIP_RECEIPT naming the final head. Pregate with --timeout 3600. If the pregate test stage cannot finish, omit --pregate from receipt-cmds.sh (receipt write refuses PREGATE_INCOMPLETE otherwise) and say CI is the one full run.
- Push with gstack-ship-release push (plain, no force). Write title.txt (plain English, no version), body.md (with `SHIP_RECEIPT: pending`), and receipt-cmds.sh (with `<PR>` placeholder) under /var/tmp/ra/ship-textfix/. Body must contain:
  - "Ember (an agent session) opened this PR through the sandbox's GitHub login, so GitHub shows the repository owner's account as its author."
  - "owner go-ahead, Dec 11 2026" and that the source is "an outside Astra 6.3 audit".
  - The re-pinned tests table, the named losses, a changelog.d fragment reference, Blast radius lines.
- Do NOT create the PR, post comments, or message anyone. Remove target dir at the end (keep the worktree). Disk under 85%.

## Report
ASTRA-001, ASTRA-003, gap 1, gap 2: CONFIRMED/FALSE with file:line, red SHA, fix SHA, revert-red result; any DECISION; captured engine texts; diff line count; final pushed head SHA; the checks run with pass counts.
