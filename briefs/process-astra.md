# Parity-gate tightening: Astra 6.3 process items 01-04 (ruling EMBER-astra63-audit-fixes-1, item 5)

Read /var/tmp/ra/briefs/common.md and /var/tmp/ra/briefs/ship.md (with "Resume notes") first, and follow them. The audit text is /var/tmp/ra/a-proc.md (ASTRA-01..04 only). Do NOT start ASTRA-05..07; they stay with Ember main.

Ember verified all four at origin/master b1ec662196 as CONFIRMED:
- 01: .github/workflows/rust-addon-required.yml:61 and :68. Both actions/checkout steps have no `ref`, so a pull_request run tests the synthetic merge, not the PR head. The PR-head pattern already exists at .github/workflows/harness-check.yml:68-83 (`ref: ${{ github.event.pull_request.head.sha }}`).
- 02: test/engine-parity/harness.ts:521 builds `reached` from calls plus declared methods. A terminal capability refusal then returns at :541 (`tally.refused++`) before the declared-but-not-called check at :549. A case can declare B, refuse on A, and B never gets a successful comparison anywhere.
- 03: test/rust-cli-parity.serial.test.ts:115-130 sorts object keys, and :141-151 allows 1e-6 relative drift on every non-integer. Key order, number spelling and whitespace drift therefore pass.
- 04: the same file at :283-290: a command whose Rust run says `Unknown engine type: "rust"` records no-engine and passes. refusedMember (:160-167) accepts an unidentified `engine_capability_missing` as 'unknown member'.

## Shape
Make two small PRs, each from current origin/master, with a plain merge (never a rebase):
1. Branch rust-engine/addon-pr-head-checkout (item 01). Change the workflow only, plus a workflow-contract test. Read /memory/knowledge/github/when-editing-github-actions-workflows.md and when-a-pr-push-fires-only-pull-request-target-workflows.md first.
   - Check out the PR head SHA on pull_request and the event SHA on push, in both checkout attempts.
   - Assert `git rev-parse HEAD` equals the expected SHA in a step.
   - The test must fail before the change.
2. Branch rust-engine/parity-gate-tightening (items 02-04), with tests first.
   - 02: a terminal refusal may excuse only the methods actually called. Keep declared methods that were never called recorded as "not compared". Then add a per-run check: every served method that any case declares must have at least one successful comparison, or a documented unsupported-option row. Write red fixtures for:
     - (a) a declared method that only appears behind an early refusal
     - (b) two cases that swap outcomes and keep the same totals
     - (c) a legitimate unsupported option next to a successful case, which must pass
   - 03: compare the raw stdout bytes and the exit code directly. Replace only the volatile values (uuid, timestamp keys, clock keys, ids, temp paths) inside the raw text, so key order, number spelling, whitespace and the final newline stay compared.
     - The 1e-6 drift may apply only to the named clock-decayed keys (salience, recency scores) that the file's comment justifies, never to every number.
     - Add negative controls in a unit test that run the comparator only: reordered keys, extra whitespace, trailing newline, 1 vs 1.0, 0.5 vs 0.5000001 on a non-clock key, a \u00e9 escape vs a literal character, omitted vs null.
   - 04: no-engine on any command after setup selected Rust fails the test. An `engine_capability_missing` refusal must name a known member, and that member must be in the documented unsupported list.
     - Add red fixtures: setup ok then no-engine, an unknown member, and a claimed command newly refused.
   - Move a pure comparator or decision function into a helper module if you need to unit-test it without the addon.

## Hard rules
- These changes only tighten gates. Change no threshold, no readiness number and no eval gate.
- If a fix turns any existing case red, on PGLite, Postgres or Rust, do NOT loosen the case and do NOT add an exception. Stop that item and report a DECISION with:
  - the count of red cases
  - their names
  - the exact diff
- Leave the item's branch pushed with the red state on a separate commit, clearly named.
- Red first: commit the failing test, then the fix. Revert each fix locally, confirm red, and restore it.
- Local checks:
  - the changed test files, run with the addon built at your head (CARGO_TARGET_DIR=/var/tmp/ra/target-gates, cargo -j 4)
  - Postgres at DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1. Its data dir is /var/tmp/ra/parity-scratch/pg/data; start it with /usr/lib/postgresql/17/bin/pg_ctl and stop it after.
  - `bun run typecheck`, `bun run check:regen-all` and `bun run verify`
- Run a fresh /ship to a real SHIP_RECEIPT for each PR branch, with run ids ship-gates-01 and ship-gates-234. If you run gstack-pregate, pass `--timeout 3600`.
- Push with gstack-ship-release push. For each branch, write title.txt, body.md (with `SHIP_RECEIPT: pending`) and receipt-cmds.sh under /var/tmp/ra/ship-gates-01/ and /var/tmp/ra/ship-gates-234/.
  - The body has the Ember line: "Ember (an agent session) opened this PR through the sandbox's GitHub login, so GitHub shows the repository owner's account as its author."
  - The body names the approval as "owner go-ahead, Dec 11 2026" and the source audit as "an outside Astra 6.3 audit".
- Do not create the PRs. Remove your target dir when you finish, and keep the disk under 85%.

## Report
For 01, 02, 03 and 04, give:
- CONFIRMED / FALSE, with file:line
- the red SHA and the fix SHA
- the revert-red result
- any DECISION: the count, the names and the diff
- the pushed head SHAs

## Notes added at dispatch (Dec 11, 11:40 PM PST)
- origin/master is now ffab42f2bb or newer. Branch from it.
- Another worker (edge-followup) may run parity tests on the same Postgres cluster. Use your own database: create `gbrain_test_gates` on port 55433 and set DATABASE_URL to it. Do not stop the cluster if another worker's postgres sessions are connected; leave it for Ember main.
- Never run `pkill -f` with broad patterns; another worker's tests share the machine.
- Receipt lesson from PR 11490: `gstack-ship-receipt write --pregate <file>` refuses with PREGATE_INCOMPLETE when the pregate's test stage did not finish. If the full pregate cannot finish within --timeout 3600, omit --pregate from receipt-cmds.sh and say in body.md that CI is the one full run.
- Use worktrees /var/tmp/ra/wt-gates-01 and /var/tmp/ra/wt-gates-234. Remove them only if Ember main says so; leave them in place at the end.
