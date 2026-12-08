# Owner IPC source-placement draft

Status: READY AS DRAFT ONLY. No source placement is applied to the repository. The p16.4 merge is a hard stop: after the plain merge, discard this draft if upstream already supplies it; if any proposed source has a different upstream receiving cut, request a decision and do not override it.

## Inputs and scope

- Read-only repository baseline: `99504087d2`, branch `vorflux/p17-second-lane`.
- Exact merged source G: `b8820dcf10`, verified against `/var/tmp/p17-g-baseline`.
- Starting isolated snapshot: copy of `/var/tmp/p17-cut-8.7`; originals untouched.
- Only existing pinned TypeScript units move. No new product code, test edits, Rust edits, protected branches, commits, pushes, PRs, or session messages.
- Both target files are ordinary tests, not engine-parity files. Their scratch texts equal exact G byte for byte.
- Do not treat this placement as a repair for missing-store-read commands, general owner-ipc failures, shadow-follow, or shadow-write-compare. Those remain outside this authorization.

## Exact proposed receiving files and cuts

Machine-readable ledger: `/var/tmp/p17-owner-moves.tsv` (19 rows, columns `path,key_json,old,new`). Every row moves **9.3 -> 8.7**.

| Receiving source file | Units moving to 8.7 |
|---|---|
| `src/core/rust-engine/owner-ipc/server.ts` | 12: `OwnerServerOptions.forwardedOperations`; `PendingCall.seq`; `PendingCall.lane`; `orphanAhead`; `Lanes`; `laneDequeue`; `queuedCount`; `writerHeldCount`; `takeInTurn`; `runnableCall`; `ownerServerLimits`; `serveOwnerEngine` |
| `src/core/rust-engine/owner-ipc/election.ts` | 3: `ElectOptions.createStore`; `ElectOptions.onLock`; `electOwner` |
| `src/core/rust-engine.ts` | 2: `RustEngine._openAdmitted`; `RustEngine._openVerified` |
| `src/core/rust-engine/owner-ipc/confirming-reads.ts` | 1: `OWNER_IPC_WHOLE_OP_CONFIRMING_READS.runOperation` |
| `src/core/rust-engine/owner-ipc/client.ts` | 1: `missingOnRustOwner` |

Server, election, and client are whole-file rows at 9.3 in the baseline. Hubify them with official `ukeys2.ts`/`unitsOf`+`collapseSet`: default every differing key to its existing 9.3, then apply only the listed rows. Client's other differing unit, `installOwnerClient`, stays at 9.3. Existing shell and confirming-read hubs remain hubs. No whole file moves.

## Why this is the minimum valid closure, not merely the minimum green runtime patch

A 9-unit runtime-only subset passes both target files, 29/0 and 20/0, but is invalid TypeScript (18 source diagnostics). It consists of server `laneDequeue`, `queuedCount`, `takeInTurn`, `runnableCall`, `ownerServerLimits`, `serveOwnerEngine`; election `electOwner`; shell `_openAdmitted`; confirming table `runOperation`.

Single-unit dropout of the original 17-unit candidate established:

| Removed unit | Forwarded writes pass/fail | Shell pass/fail / status |
|---|---:|---|
| server `laneDequeue` | 3/28 | 20/0 |
| server `queuedCount` | 23/6 | 20/0 |
| server `takeInTurn` | 3/26 | 20/0 |
| server `runnableCall` | 3/26 | 20/0 |
| server `ownerServerLimits` | 0/9 | 9/11 |
| server `serveOwnerEngine` | 7/22 | 20/0 |
| election `electOwner` | 29/0 | timeout, no final test summary; not a pass |
| shell `_openAdmitted` | 29/0 | 18/2 |
| confirming `runOperation` | 26/3 | 20/0 |

The remaining 10 receiving units are necessary closure or paired guards:

1. Six type units (`forwardedOperations`, `seq`, `lane`, `Lanes`, `createStore`, `onLock`) are named by those moved functions. Bun erases them, but tsc rejects their absence.
2. `_openVerified` matches `_openAdmitted`'s new two-argument call. Without it, tsc reports TS2554 and the existing method drops embedding/create-missing parameters.
3. `writerHeldCount` must consume `Lanes`, not the old array. The new server passes its lane map to it; keeping the old helper leaves a mismatched signature and broken writer-held observation.
4. `orphanAhead` must use admission sequence with the new scheduler. Exact G fairness cases fail with the old function (three fairness failures), then pass 4/0 with the paired unit. This prevents later writers starving an already-admitted confirming read.
5. One client unit must enter the hub to select G's shared `../../peer-cred.ts` import. With the baseline whole client, `serve-cli-socket-off` fails 2/1 because owner import eagerly loads `cli-socket/peer-cred.ts`. Hubifying but moving no differing unit keeps the whole master shortcut, so does not fix it. The smaller G unit is `missingOnRustOwner` (1 graph-formula source line), not `installOwnerClient` (larger and unrelated capability restoration). Final `serve-cli-socket-off` is 3/0.

Dropout details are in `/var/tmp/p17-owner-ablation/results.tsv`. Counts above include incidental unhandled errors when Bun reported them. No exhaustive combinatorial minimum over arbitrary unsafe/incomplete programs is claimed; this is the narrow dependency-closed, typed, existing-G placement with the adjacent import/fairness obligations retained.

## Evaluated hypotheses

- **A G implementation bug in the two target files:** discarded. Fresh standalone G receipts are 29/0 and 20/0, and an exact-source placement without new logic recovers both.
- **Stale ordinary test text:** discarded. The initial 8.7 target files already hash exactly to G. No target test changes were needed.
- **Late server operation advertisement/dispatch and confirming advice:** accepted. Old server does not honor the forwarded-operation selection and lacks the lane-based implementation needed by G's server body; `runOperation` advice arrives late. Server-body dropout restores 7/22; confirming-row dropout leaves 26/3.
- **Late owner acquisition/open ordering:** accepted. Old shell opens outside the new `onLock` protocol. `_openAdmitted` dropout restores shell 18/2. Its new call needs G election, its option declarations, and `_openVerified` signature/body together.
- **Client capability-restoration change is required for these targets:** discarded. Final candidate keeps `installOwnerClient` at 9.3 and both pass. The small `missingOnRustOwner` move is required only to activate the existing-G shared import while preserving the warm-socket-off guard.
- **Only runtime-failing units need to move:** discarded. The 9-unit runtime subset passes the targets but emits 18 source-only TypeScript diagnostics and leaves mismatched helper/types.
- **The earlier `leaveRole` deletion must move:** discarded. Final `_openAdmitted` no longer calls it; preserving the existing later deletion leaves source tsc and target/guard receipts green.

## Verified focused evidence

Final candidate: `/var/tmp/p17-owner-final-plan.json`.
Official materialization: `/var/tmp/p17-owner-official-final`, using the unchanged official baseline `cut.ts` in isolated clone `/var/tmp/p17-owner-cut-repo`.

Command shape:

```
CUT_TYPESCRIPT=/code/garrytan/gbrain/node_modules/typescript/lib/typescript.js PATH=/var/tmp/p17-tools/git-inst/bin:$PATH bun docs/handoff/parts-cutter/cut.ts 8.7 --out /var/tmp/p17-owner-official-final --plan /var/tmp/p17-owner-final-plan.json
P17_OWNER_TEST_ROOT=/var/tmp/p17-owner-official-final python3 /var/tmp/p17-owner-run.py official-final test/rust-owner-forwarded-writes.test.ts test/rust-engine-shell.test.ts test/serve-cli-socket-off.test.ts
```

Official cutter: copied-source blob check 3501/3501; 14 rebuilt hubs; 270 absent; bounded-list check 0 findings. All five receiving source paths are byte-identical between this official tree and the copied/rebuilt scratch that supplied the supplementary guard receipts.

| File/check | Cut / arm | Result |
|---|---|---:|
| `rust-owner-forwarded-writes.test.ts` | official candidate 8.7 / PGLite | 29/0 |
| `rust-engine-shell.test.ts` | official candidate 8.7 / PGLite | 20/0 |
| `serve-cli-socket-off.test.ts` | official candidate 8.7 / process-only | 3/0 |
| `rust-owner-ipc-limits.test.ts` | identical-source scratch 8.7 | 14/0 |
| `rust-owner-ipc-peer.test.ts` | identical-source scratch 8.7 | 10/0 |
| `rust-owner-ipc-confirming-reads.test.ts` | identical-source scratch 8.7 | 9/0 |
| `rust-owner-read-policy.test.ts` | identical-source scratch 8.7 | 4/0 |
| exact G `rust-owner-ipc-orphans.test.ts`, filter `a read held behind running writes` | identical-source scratch 8.7 | 4/0, 13 filtered |
| source-only tsc, same compiler config except include `src` | final candidate 8.7 | exit 0; peak 3.47 GiB |

Every heavy test/compiler command ran through `/var/tmp/p17-limit.py`, under the 9 GiB process-tree watchdog. No full test suites. Full-project tsc was attempted but could not finish within memory: default Node heap OOM, Bun watchdog kill, explicit 7 GiB Node heap OOM. The source-only check above is green; it is not misreported as full-project tsc.

Adjacent inventory boundaries: `rust-owner-ipc-read-classes` and `rust-owner-clients` were absent at baseline cut8.7 (no matched tests, not green). Exact G orphan full file remained 11/6 before the paired fairness move: three late extract-rollup classification/note failures plus three fairness failures. Only the fairness subgroup is claimed repaired. General owner-ipc and missing-store outcomes remain outside this task and are not accepted by the green target receipts.

## Final cut byte identity

Official baseline `/var/tmp/p17-owner-last-before` and official 19-row candidate `/var/tmp/p17-owner-last-final`, both cut9.4, are byte-identical for all 20,657 non-.git files. Sorted path/SHA256 manifest digest: `8a09ce4f377cbd8319428832541abb27a16b022bb7ea3ca6e946da8538e86a30`.

Both official cut9.4 builds report 3756/3756 copied files matching source blobs, zero rebuilt hubs, bounded-list check zero. Only the worktree-administration `.git` files differ and are excluded. Receipt: `/var/tmp/p17-owner-last-identity.json`.

## A1 and post-p16.4 obligations

Measured using the exact `generator/analyze.ts` changed-lines multiset formula on these 19 unit texts: **167 source lines transferred**. Unit ledger: `/var/tmp/p17-owner-a1-units.tsv`. This is not a regenerated graph/placement receipt. Existing graph.json/placement.json are not present on this machine. Whole-file nodes cannot simply retain their full mass while new hub rows are charged again: server/election/client must be hubified with residual whole-file weights/calibration retained correctly. Do not publish final merged-PR A1 from this estimate alone.

After p16.4, before applying/committing:

1. Re-read every proposed source placement. Drop already-supplied moves; stop for a decision if upstream chooses another cut. Do not overwrite upstream source placement.
2. Rebuild candidate on merged p16.4 plus the separately owned test-only plan overrides, not this old plan wholesale.
3. Regenerate graph/unitNode/pr_of accounting and residual source weights, per-cut and merged-PR A1/raw additions. Keep every merged PR below 15,000 A1; raw additions above 17,000 require a decision.
4. Regenerate only legitimate existing per-cut guard/metadata artifacts: module-size measured limits, silent-read baselines, relevant import/orphan inventories, uncalled rows/smokes and generated source/export goldens. Do not raise limits or weaken guards to hide regressions.
5. Re-materialize 8.7, 9.3, and 9.4 with official cutter; re-run blob, bounded, stale-cut-base, late-member/count/guard checks as required by the merged plan. Re-check full-project tsc with the session's accepted memory strategy.
6. Re-run these focused target/paired guards under PGLite; run appropriate Rust checks only under the main lane's addon/source-cut policy. This draft does not claim a Rust-arm result.
7. Re-prove full cut9.4 byte identity for source placement alone before and after the accepted moves. Current identity applies only to baseline 99504087d2 versus this draft.

No source change has been applied or committed. The current draft remains conditional on p16.4.
