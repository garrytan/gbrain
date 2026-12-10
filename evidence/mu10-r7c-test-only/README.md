# mu10 round-7c: the neon round-3 test-only MUSTs (carbon round 3 PASS)

Fix range: `15d3b42373d8716fbfe79c3b42b46af138ee3d92..8176495f1d` on `vorflux/mu10-delta-review`
(one commit, `8176495f1d` "The rebind cases fire their double rebind for real, and a garbled operation list
grants nothing"). Rulings: EMBER-mu-unitA-r3-neon-fix (2 test-only MUSTs, the production fix CLOSED) and
EMBER-mu-unitA-r3-carbon-pass (PASS, 0 MUST, push hold lifted). This round is test-only: no production code
changed (the diff is `test/mu10-r4-claims.test.ts` and one lane line in `.github/workflows/rust-addon-required.yml`).

## MUST 1 — the dead rebind-back hook (M3-2A, M3-2D)

Neon found the `liveReads === 2` rebind-back trigger dead at `15d3b42373`: `storedRecord` passes `verifiedMember`,
so `remoteCallerAccess` reads `read*MemberGrant`, not `readLiveMember`, and guard (a) throws before guard (b) reads
(`liveReads=1`, `reboundBack=false` for token and client).

- The rebind-back trigger in M3-2A and M3-2D now hangs on `readOAuthClientMemberGrant` / `readAccessTokenMemberGrant`
  (as M3-2G does), so it fires inside the store record build.
- `reboundBack === true` is asserted and the refusal is asserted as `permission_denied:member_mismatch` again
  (M3-2D had dropped the reason). The vacuous `liveReads >= 1` line is gone.
- M3-2H added: a double rebind with a claimed plain record (`claimed !== null`, the member's own record, not a
  forged owner one) — the case the guard-(a) delta must answer.

## MUST 2 — the allowed_operations fail-closed fallback had no test

M2-r3 added: `readOAuthClientWriteGrant` is patched to return `allowed_operations: 'get_page'` (a bare string,
not a string array); the frame omits `allowedOperations` and calls `list_skills`. The check must read it
fail-closed (nothing granted) and refuse `operation_not_granted`. Before `15d3b42373`'s `?? []` fallback the
same row read as unrestricted.

## Revert table (guard -> file:line -> red cases; revert runs on the PGLite arm of `8176495f1d`)

| Guard | Where | Reverted alone | Red cases |
|---|---|---|---|
| guard (a) delta (`!claimed?.actor && !claimed?.audience?.length` back to `claimed === null`) | `src/core/rust-engine/served/remote-claim.ts`, the record-vs-binding identity check | `rv-a-delta.log` | M3-2D x2 + M3-2H x2 (both claimed !== null double rebinds answer access_mismatch instead of member_mismatch) |
| the `?? []` fail-closed fallback at the stored operations read | `src/core/rust-engine/served/remote-claim.ts` storedScopes | `rv-ops.log` | M2-r3 x1 (the garbled list grants everything again) |
| the double-rebind hooks fire | asserted inside M3-2A/M3-2D/M3-2G/M3-2H | `reboundBack === true` | green when fired; the assertion fails if the hook dies again |

Every other case stayed green in both revert runs (`rv-a-delta.log`, `rv-ops.log`).

## Lane floor

`.github/workflows/rust-addon-required.yml` lane `mu10-r4-claims` proof raised `all:38 -> all:52` (19 cases x 2
kinds at the round-4 pair fix, plus the round-7 rebind cases and the round-3 additions; the file ran 52 test
blocks). `test/scripts/rust-engine-addon-shards-workflow.test.ts` and `ci-rust-addon-lane-verdict.test.ts` green.

## Green at `8176495f1d` (all 5 arms)

- `test/mu10-r4-claims.test.ts` **52/0**: PGLite+PG17 (`ev-r3-pg.txt` core set 122/0 carries it), embedded Rust
  (`ev-r3-embedded.txt`), served env (`ev-r3-served-env.txt` core set 131/0), served config
  (`ev-r3-served-config.txt` core set 123/0).
- Core set (the same 9 files) green on every arm: pg 122/0, embedded 52/0 (claims), served-env 131/0,
  served-config 123/0.
- `test/rust-parity-tally.test.ts` 8/8; delegated-execution 37/0 and the 6-file set 45/0 hold (the commit changes
  no source under them — the runs at `15d3b42373` cover this tree's identical src).

## Gates at `8176495f1d`

`bun run typecheck` PASS; `bun scripts/regen-all.ts --check` all artifacts fresh;
`bun scripts/check-master-preserved.ts --head HEAD` FAIL exactly the known A pair, 2/843
(`marker-sql.ts` move + `openclaw-skill-plugin.test.ts` split, content preserved at the new paths); the #11305
hand check PASS (the three named files absent, unchanged by this commit); the Rust tree is identical to
`15d3b42373` (test-only commit), where `cargo test -p gbrain-store --lib` ran **1958/0** and
`cargo clippy -p gbrain-store -- -D warnings` PASS this round.

## Environment

Same sandbox as `evidence/mu10-r7-pair-fix/` and `evidence/mu10-r7b-rebind-fix/`: Bun 1.4.5, the addon built from
the branch's `rust/` tree, PostgreSQL 17 on 127.0.0.1:5432 (the cluster restarted once mid-round and was brought
back with `pg_ctlcluster 17 main start`; the interrupted run was discarded and re-run). Revert runs restored with
`git checkout --`; the tree is clean after (`git status --porcelain` empty). `/code/garrytan/gbrain` untouched (master).
