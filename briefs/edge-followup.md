# 11476 follow-up: Astra 6.3 should-fixes F1-F9 (ruling EMBER-astra63-audit-fixes-1 item 3)

Read /var/tmp/ra/briefs/common.md and /var/tmp/ra/briefs/ship.md (with Resume notes) first and follow them. PR 11476 merged to master as 6eb120f7b9 (Dec 11, 10:13 PM PST). Do not touch branch rust-engine/parity-edge-inputs.

Cut a new branch rust-engine/parity-edge-followup from current origin/master. Use worktree /var/tmp/ra/wt-edge-followup, with CARGO_TARGET_DIR=/var/tmp/ra/target-edge (yours only) and cargo -j 4. The audit text is /var/tmp/ra/a-11476.md (F1-F9; F10 and F11 are notes, so fix them only if trivial). The test file is test/engine-parity/edge-inputs.test.ts. The Rust attendance code is rust/crates/gbrain-store/src/link_queries.rs (about :667-701).

Items:
- F1: settle() and attendanceVerdict() keep only the message. Compare the error identity too: constructor name, `code` and `message`.
- F2: pin this file's Rust comparison counts (compared, refused, diverged) with a per-file assertion. Use the harness tally if one is exposed.
- F3: add parity cases for a BOM-padded or NEL-padded page `type`, and for `legacy_type` on source and note pages.
- F4: stop sorting where the engine contract defines an order (listFactsByEntity order, getLinks order). Keep a sort only where the comment proves the order is collation-defined, and cite the reason.
- F5: `units()` takes only the first code unit of each code point, so astral characters lose their low surrogate. Use charCodeAt over every index. Add lone surrogates to the page title, body and timeline loop.
- F6: add a NaN frontmatter case. Read signed zero back with Object.is, not JSON text.
- F7: the 1 MiB boundary cases compare stored bytes and content (a hash of compiled_truth), not only the length and mode.
- F8: the attendance cases check the resulting links (getLinks or getBacklinks) and that a refusal leaves preexisting edges unchanged.
- F9: the page-write refusal path must not skip the declared getPage. Call it on every path, or declare methods per path.

Rules:
- Tests first: commit each new or tightened case red where it exposes a difference, then the fix. When a case shows a real engine difference, that is a finding. Never loosen a case. If you cannot fix a difference inside a narrow scope (the TS adapter or one Rust function), stop and report it as a DECISION with the case names and the observed outputs per engine. Do not add a divergence row without that decision.
- When a tightened case passes on the first run because the engines already agree, it is not red. Record it as "tightened, already equal", and show that the old weaker form would also have passed a planted bug, for example by mutating one engine's output locally.
- For each item, report CONFIRMED / ALREADY-FIXED / FALSE with file:line evidence, the red SHA, the fix SHA and the revert-red result.
- Run the file on all three arms: PGLite, Postgres (DATABASE_URL=postgresql://postgres@127.0.0.1:55433/gbrain_test GBRAIN_TEST_ALLOW_DATABASE_URL=1; data dir /var/tmp/ra/parity-scratch/pg/data; start and stop it with /usr/lib/postgresql/17/bin/pg_ctl) and Rust (build the addon at your head).
- Also run: cargo tests for anything Rust you touch, clippy -D warnings, bun run typecheck, check:regen-all and verify.
- Add a changelog.d fragment.
- Run a fresh /ship to a real SHIP_RECEIPT, with run id ship-edge-1. Pass `--timeout 3600` to any pregate. Push with gstack-ship-release push.
- Write title.txt (plain English, no version), body.md (with `SHIP_RECEIPT: pending`, the Ember sandbox-login line, "owner go-ahead, Dec 11 2026", "an outside Astra 6.3 audit", and the per-item table) and receipt-cmds.sh under /var/tmp/ra/ship-edge/.
- Do not create the PR.
- Remove your target dir at the end, and keep the disk under 85%.
