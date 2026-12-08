# Lane 4 handoff — multi-user extract_entities privacy lane (session retired 2026-12-08)

Successor: run everything from the worktree `/var/tmp/mu-l4/wt` (branch `vorflux/m8-m9-extract-stubs`).
`CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/mu-l4-wt` (warm, ~65 GB; one dir per worktree, never /code).
Addon: `/var/tmp/mu-l4/addon.node` (rebuilt from the merged tree). Postgres: docker container `parity-pg`, `postgresql://postgres:postgres@localhost:55432/gbrain_test` (`GBRAIN_TEST_ALLOW_DATABASE_URL=1`; never parallel — wrap with `flock /var/tmp/mu-l4/pg.lock`). bun 1.4.4: `export PATH=/var/tmp/bun144/bun-home/bin:$PATH TMPDIR=/var/tmp/mu-l4/tmp`. Ship env: `. /var/tmp/mu-l4/ship-env.sh` (note: it exports `CARGO_TARGET_DIR=/var/tmp/mu-l4-target`, stale — override it).

## Branches (exact SHAs)

- `vorflux/m8-m9-extract-stubs` origin AND local worktree: `94dbed94931b11a001e9374c7664f0193bfdd681`. All lane work is pushed. No PR (held for the combined multi-user ruling).
- This backup branch `vorflux/mu-l4-handoff`: this commit (adds only `HANDOFF-L4.md`).
- `vorflux/handoff-mu-l4` origin: `851877b02e327078e34181dac70514559044a01a` (the long handoff under `handoff/mu-l4-HANDOFF.md`, sections 0–0g; worktree `/var/tmp/mu-l4/handoff`, detached). Read it for full history; this file is the retirement state.
- Review base: `origin/rust-engine/multiuser` `397ed0a8b015` at retirement; the lane merged trunk `56c112bb61` at `542986f6ad`. Do not push to rust-engine/multiuser; open no PR. Both wait on the lane owner's combined multi-user ruling with trunk 4's session.ts merge and L3b's fixes.

## Where the /ship run stands

Review is COMPLETE; the receipt is NOT written. `gstack-ship-release finish` never completed its full pregate: the lanes check timed out twice at the 600 s per-process default (last file `test/access-ungranted-member-writes.test.ts`; the first run also contended with a cold cargo rebuild into the new target dir; the second was killed by the retirement ruling). No `SHIP_RECEIPT`/`GSTACK_RESULT` line exists. The run dir is `/var/tmp/mu-l4/ship7` (passes 1–3 logged; pass 3 = read-only full review, its one CRITICAL refuted; docs audit current at `3be03fd764`). Finish logs: `/var/tmp/mu-l4/finish{5,6,7,8}.log`.

- Review loop: 3 passes, fixed 7, deferred 7, noted 27, scope frozen. Outside voice `gpt-6.2-astra` (openai) bound on every pass; Claude seat not run (quota).
- Ruled edits recorded per the lane owner's EMBER-L4-ruled-note ruling (owner-ref `VFL4-1:10537525`): `a-c406e6c36aaf` (member-write-rechecks.test.ts) and `a-0eacb9871b27` (extract-entities-managed.test.ts) for the test-only fixture rename `94dbed9493` (runtime value byte-identical; clears the credential scan).
- Prior recorded rulings include: plan `a-75ff3b16d012`; `LANE-4:0059-PST` `a-dfa194992ad7`; rule-D 3:36 `a-b9c703c81a91`; targeted 3:52; docs 4:02; plus many ruled notes (`a-6520dfb9176c`, `a-fa9307f3d6e7`, `a-fba3de6c211a`, ov#12 note and others) — the approvals file is `~/.gstack/projects/garrytan-gbrain/approvals/vorflux-m8-m9-extract-stubs-24ddc9aaa1.jsonl`.
- Pregate at `94dbed9493`: preflight green except secrets = warn (3 MEDIUM non-credential: 1 legal.named_criticism, 2 pii.email in test fixtures — advisory only); lanes incomplete (timeout). Store-boundary check exits 0; docs audit current.

## Finish counts (best evidence, not a receipt)

- At `0cfe54a2f7` (before the fixture rename): targeted lane 287 pass / 0 fail across 15 files (each file alone on PGLite + Postgres + Rust); Postgres battery 8 files 119/0; Rust single-user 85/0; Rust multi-user (GBRAIN_RUST_MULTIUSER=1) 91/0; coverage 6/0; shadow-adapter-identity 29/0; typecheck clean.
- After the round-1 review fixes (head `3be03fd764`): extract-entities-review-fixes 13/0, enrichment-service 24/0, extract-entities-managed 60/0, member-write-rechecks 57/0, store-boundary guard 22/0; typecheck clean.
- Evidence root: `/var/tmp/mu-l4/evidence/a1-followup/` (pre-/post- per finding).

## The two DECISION items, as ruled (EMBER-L4-ruled-note)

- Receipt-lookup collision (derived-gate.ts:69; review ids outside-voice#4.3 / targeted#3.2): **NAMED LIMIT**, Dec 15 follow-up. The receipt lookup drops the timeline entry's source; two same-day rows with one page/date/summary but different sources can attach a flag's receipt to the later row. Judged NOT a must-fix: the gate verdict is computed before the write and no enforcement path consumes a receipt to admit a write, so no honest false pass; it is audit-record attribution only. It goes in the PR body as a named limit. A fix widens the typed read's key through the SQL engine, the Rust store member and the signature goldens (not TS-only).
- Hidden-vs-missing creation oracle (enrichment-service.ts:435; targeted#1): **NAMED LIMIT** for the PR body — the documented known limit stands (a remote caller's name whose page it cannot read is skipped as page_not_found; a missing page gets a new page; the caller can tell the cases apart). Uniform refusal for unresolved names is a product change; do not change it now.

## Open items

1. Write the receipt: rerun finish when the machine is idle (exact next command below). If the lanes check times out again at the 600 s per-process default, that default comes from the BASE branch's `.gstack/pregate.json` `timeout_s` (trunk-owned; finish does not forward `--timeout`), so take it to the lane owner — do not edit the base policy.
2. After the receipt: update the long handoff (section 0g+) and the PR body with the two named limits above, the F5 residual (owner-only derived edge, Dec 15) and the changelog; then READY.
3. Item (b) — one publication per name — is due Wed Dec 9, 6 PM PST, unchanged (derivation internal + refuse caller derivation with a test; remove the guard; Minder's read; a different-family review).
4. Dec 15 follow-ups in the changelog: F6 (partially: CHECK_FAILURES widened in d05388a9fb), F9 (fixed 897b5c3ccc), the F5 residual, the receipt-lookup collision, and the other dated limits in changelog.d/vorflux-m8-m9-extract-stubs.md.
5. `test/access-ungranted-member-writes.test.ts` runs long (~600 s) — the successor may need it quieter or the lane owner's ruling on the timeout.

## df -h (at retirement)

`/` 290G, 163G used, 128G free (57%). `/code` 15%. Cleaned per the disk orders: both `/var/tmp/mu-l4-target` (per-crate cargo clean: 91G→236M) and `/var/tmp/l4r-target` (removed), go/bazel/playwright caches, r2 scratch, red-wt worktree (its 65-line leftover diff saved to `/var/tmp/mu-l4/evidence/a1-followup/red-wt-leftover.diff`).

## Exact next command for the successor

```bash
cd /var/tmp/mu-l4/wt
. /var/tmp/mu-l4/ship-env.sh
export PATH=/var/tmp/bun144/bun-home/bin:$PATH CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/mu-l4-wt
/home/ubuntu/.local/share/gstack/bin/gstack-ship-release finish \
  --base rust-engine/multiuser \
  --reviewed-tree 8101dc691dd83015b819abbe51eff30d35ac0e13 \
  --reviewed-base 56c112bb610dc37cc69fdfc3da78c39ebb1f9157 \
  --docs-post /var/tmp/mu-l4/ship7/docs-release/mu-l4-docs-ship7d-post.json \
  --docs-result /var/tmp/mu-l4/ship7/docs-release/mu-l4-docs-ship7d-result.json \
  --docs-rechecked --step-timeout 10800 \
  --lane targeted=bash /var/tmp/mu-l4/lane-targeted.sh \
  --trailer review-run: ship7-0cfe54a2f7
```

No more commits on the lane are authorized after `94dbed9493` (the lane owner's rule). If finish asks for a change, stop and reply DECISION. Reply protocol: READY / BLOCKED / DECISION / DONE, one line per ask with a recommendation; the last line of every report is the branch link.
