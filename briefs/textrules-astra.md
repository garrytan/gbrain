# Text-rules module: fix two Astra 6.3 must-fix findings (ruling EMBER-astra63-audit-fixes-1, item 2)

Read /var/tmp/ra/briefs/common.md first and follow it. Use your own worktree at /var/tmp/ra/wt-textrules with CARGO_TARGET_DIR=/var/tmp/ra/target-textrules (yours only) and cargo -j 4. One other worker runs at the same time. Keep the disk under 85%, and remove your target dir when you finish.

Branch: rust-engine/text-rules-module, pushed head b0696ee3b29209fa5beb302d55e3f60cf647b19f (ask B2). This branch has no PR by design. Recreate the worktree from origin. Plain-merge current origin/master first, never a rebase. If the merge conflicts in a way that is not mechanical, stop and report.

The audit text is in /var/tmp/ra/a-text.md (sections ASTRA-001 and ASTRA-003). Ember confirmed both at b0696ee3b2.

## ASTRA-001: facts warnings print numbers unlike JavaScript
- facts.rs:2587-2590 formats `superseded by #N` with `js_number_plain`.
  - For 1e21 (from the digits 1000000000000000000000), JS prints `#1e+21`, but Rust prints the plain digits.
  - For 123456789012345680000, JS prints `123456789012345680000`, but Rust prints `123456789012345683968`.
- text_rules.rs tests at about :258-280 pin these wrong spellings. They also pin `js_number(-0.0) == "-0"`, but JS `String(-0)` is "0".
- Fix test first:
  1. Generate independent fixtures with real JavaScript: run `bun -e` with `String(n)` over at least -0, 0, 1e-7, 1e-6, 1e20, 1e21, 1.5e21, 123456789012345680000, 5e-324, 1.7976931348623157e308, 0.1+0.2, -1e-7, NaN, Infinity, -Infinity and 101.5. Include a shortest-decimal tie: find the case the branch docs name, or pick one where two shortest digit strings round-trip, for example 9007199254740993 or 2^-1074 neighbours.
  2. Commit the fixture table with the script that made it, so anyone can rerun it.
  3. Write the Rust tests against that table and commit them red: they must fail on the current code.
  4. Then implement ONE ECMAScript Number::toString formatter in the shared text-rule module (Number::toString, ECMA-262 section 6.1.6.1.20). Use Rust's shortest round-trip digits, for example from `format!("{:e}")`. Apply the JS rules: exponent form when the exponent is >= 21 or <= -7, `e+`/`e-`, -0 prints "0", and NaN, Infinity and -Infinity print as JS does.
  5. Route both js_number and js_number_plain call sites through that one formatter, or delete the extra copies. Correct the wrong expectations; never loosen one.
  6. Add a parser-to-insertFacts differential case at the TS level if the branch has a parity file for facts. Use the full digit string for 1e21 and a fresh expired row, and compare the full ordered warnings array byte for byte.
  7. Keep the int4 lookup guard and the single write transaction.
- Also check every other caller of the old helpers, including vectors.rs js_number, against the table.

## ASTRA-003: searchVector offset=1e21 returns [] instead of a refusal
- vectors.rs:463-489 `resolve_offset` lets 1e21 saturate to usize, and the search returns []. The SQL engines refuse.
- Fix test first:
  1. Capture the real refusal first, with code and message, from PGLite and from Postgres. Use searchVector with a valid embedding, limit 20 and offset 1e21, on an empty store and on a small populated store. Also try the boundaries: offset 2^31-1 and 2^31, 2^63-1 and 2^63, and Number.EPSILON.
  2. A local Postgres 17 cluster exists. Its data dir is /var/tmp/ra/parity-scratch/pg/data, on port 55433 (`DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1`). Start it with /usr/lib/postgresql/17/bin/pg_ctl if it is down, and stop it when you finish.
  3. Write the cases red, as TS parity cases (preferred) or Rust tests with the captured texts.
  4. Then return the matching StoreError: validate the raw offset and the computed candidate limit before conversion.
  5. Do NOT add a blanket int4 cap where the SQL statement form takes bigint. Do not treat saturation as valid.

## Rules
- Red first: commit the failing tests, then the fix. For each fix, revert it locally, confirm the test goes red, and restore it.
- A failing parity case is a finding. Never loosen a case to make it pass.
- Local checks:
  - `cargo test -j 4 -p gbrain-store --lib text_rules`, plus the facts and vectors tests you touched
  - `cargo clippy --workspace --all-targets -j 4 -- -D warnings`
  - the targeted TS parity files on PGLite, Postgres and Rust
  - `bun run typecheck` and `bun run check:regen-all`
- Push with a plain `git push` (no force) to origin rust-engine/text-rules-module. No /ship is needed on this branch: it has no PR.
- Write commit messages in plain English for an outsider. Do not use real names.

## Report
For ASTRA-001 and ASTRA-003, give:
- CONFIRMED / ALREADY-FIXED / FALSE, with file:line at the new head
- the red SHA and the fix SHA
- the revert-red result
- the captured PGLite and Postgres refusal texts
- the final pushed head SHA

List any other formatter differences you found as findings.
