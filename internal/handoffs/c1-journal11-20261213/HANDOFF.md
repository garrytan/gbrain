# HANDOFF: EMBER-journal-11 to its successor (Rust journal write lane 12)

TL;DR: branch `vorflux/c1-journal` is at `b9441de0f62e9871d47cf4f81b9ab527b86f76b6`, pushed fast-forward from `b0a0bca6ed`, no force.
Item 5 (writer status on Rust) is done and gated. Next is order item 2 (part7b-74-b-callers sizing), then 3, 4, 5.

We learned that `gbrain sources writer status` on Rust now prints the whole report with no host id, and with a host id it
stops first at `listHostConsumers` (consumer-heartbeat.ts:161, another lane's read). You should take order item 2 next and
keep `listHostConsumers` named as the next writer-status stop, not fix it in the journal lane.

## Commit in this lane

| Commit | What |
|---|---|
| b9441de0f6 | Item 5: eight typed members (readWriterDiagnosticRows, readWriterStatusRows, listOnboardingSources, listBlockingEffectRows, listActiveWorktreeRefreshRows, listStalledCatchupRows, listParkedGroupRows, listWriterVersions), SQL in engine-sql/writer-status.ts, doctor-persistence.ts, writer-versions.ts; Rust adapters in store-members/writer-status.ts; crate adds pinned_count per effect group and fast_import_active_count. 44 files +964/-174 (src+rust 26 files +493/-146). |

## Gate at b9441de0f6 (exact tree 74852f2abba4d019d51aa58f0bafeb680cc3799d)

- Tree hash same at gate start, gate end and commit.
- Gate: 184 files (150 + 5 + 14 + 15 extras = the 12 lane-10 extras, c1-writer-status, persistence-diagnostics,
  persistence-mode-fail-closed-6482): 2861 pass, 0 fail, 6 skip, 1 todo, no nonzero file.
- Guards: 18 files, 624 pass, 0 fail. `bun run verify`: 111 pass, 0 fail, 1 skip (moved-skills self-skip only).
- typecheck, check:silent-read-catches, check:regen-all (26 artifacts fresh, includes build-adapter-digests --check and
  build-rust-engine-status --check), check:engine-raw-sql-ratchet, check:module-size, check:function-size,
  check:engine-sql-ratchet: all rc 0.
- Targeted: c1-writer-status 7/0 (PGLite and Postgres 5 served each; Rust 4 equal, 1 typed refusal);
  part5-rule409-reachable-guards 2/0 alone and 40/0 in one process with c1-writer-status and the two diagnostics files;
  crate `cargo test -p gbrain-store --test writer_status` 5/0.
- Evidence: `evidence/i5/` (gate summary, mutants script and output, runners, owner-question outputs).

## SQL byte identity

c1-writer-status case 1 renders every statement through the new engine-sql functions and pins each sha256 and its
parameters against the text the b0a0bca6ed callers sent (15 statements, all SAME). The shared-skills read in
administration.ts is unchanged at the same site. ACTIVE_REFRESHES_SQL spells out the active state list (the
engine-sql-dynamic guard refuses an interpolated list); case 1 pins it to ACTIVE_REFRESH_STATES_SQL's text.

## Mutants (revert to b0a0bca6ed, tree /var/tmp/wt-mut, DB gbrain_test_mut, addon d938fc48)

All killed except gm11 (expected survivor: the two diagnostics test doubles answer the old raw path and the new typed
member the same rows, so diagnostics.ts at b0 passes them by design). m6 (members-map only) is killed by the digest
and status checks, not by tests. Final-tree runs: gcontrol 40/0; gm5 (administration.ts -> b0) 1/1; gm10 (drop
'recovery_required' from the inlined state list) 6/1; fm1 (diagnostics.ts -> b0) 6/3; fm9 (engine-sql/writer-status.ts
-> b0) 1/8. Earlier round m1-m8 all killed. Test hashes (sha256 prefix): c1-writer-status 48b777dfb6a0,
part5-rule409-reachable-guards 3bb260e66a7e, persistence-diagnostics be7f7fd6e156, persistence-mode-fail-closed-6482
bc90c13838a9, runner run.sh 4f75f696affe.

## Digests and addon

- Adapter source digest 34cbe9f1 -> 539ea527 (members/persistence.ts eb9624ec -> e0dc48bd, store-members/index.ts
  3a6eb0a0 -> 0a0e9b20, new store-members/writer-status.ts 2fd628e0). PRIVACY FLAG, inside the one evidence-epoch reset.
- Addon sha 11542af2e1e2... -> d938fc4819277dfd85c914aca6efd04a0baf7c5fd0aa4af7f4b57f331b0d0834 (crate change).
- Status page 1524/1726 -> 1532/1734; persistence_journal 266/297 -> 274/305.

## Findings to carry

- Writer status on Rust with a host id stops at listHostConsumers via hostConsumersReport (administration.ts:366).
  Swallowed refusals inside catches: ownerActivity (diagnostics.ts:169), listHostConsumers (diagnostics.ts:186),
  readSourceMovement/readLivePassRows, cleanupRetiredManagedMarkers.
- Trunk finding: trunk `takeOptions('readWriterDiagnosticRows', opts, [])` refuses includeImportCounts, which trunk
  diagnostics always passes. This lane keeps the counts inside the member result.
- Statement order on the SQL arms: ownerActivity now runs after the diagnostics batch; topology reads early with the
  bindings. The legacy-locks Rust branch and the managedServed gate removal are in b9441de0f6.
- SQL-arm quirks pinned in the test: Postgres BigInt for the `f.*` bigint refresh columns (PGLite number, Rust text);
  parked worktree_ids give a NULL element as the text 'NULL'.
- part5-rule409-reachable-guards was order-dependent (a host.json from an earlier test in the process gave a host id);
  it now runs the no-host case under an empty GBRAIN_HOME and pins the host-id stop at listHostConsumers.

## Owner questions (answered, no fix work)

1. take-proposals.test.ts (from 19d3b83478) fails the same 3 cases at b0a0bca6ed and at b9441de0f6 (10 pass, 3 fail
   both): "takes propose --accept promotes the proposal into a take on its page; a second accept refuses", "an accept
   whose take cannot be written releases its claim; a fresh claim with no take yet is not taken over", and the tally
   "the Rust arm compares 6 cases and stops on a typed refusal in 6" (got refused 4).
2. 'refused unlabelled' is journal-side. The terminal OperationError is built by persistence/service.ts:444
   writeResponse from the terminal write_request row (error_code + error_message); the receipt keeps no `detail`, so
   `member=executeRaw capability=raw_sql` is lost. Stack: writeResponse <- pendingAwareResponse (page-mutations.ts:228)
   <- submitPageMutation <- promoteProposalViaTakesAdd (take-proposals.ts:185). The labelled executeRaw refusal is
   caught earlier on the same run. Inherited (present at b0).
3. extract-takes-fs-refused-write.test.ts:108 passes at the head: 3/0 at b0a0bca6ed and 3/0 at b9441de0f6.

## Next (order from the brief)

2. SIZE part7b-74-b-callers (LOW). 3. SIZE RENEW-SWALLOW-2 (measure, DECISION). 4. Item 4 effect path only after carry's
embed --stale reads land. 5. Census item 6: forget-prepare.ts:111, journal.ts:1224 first.

## Lane state

Compaction count at rotation: 6. No subagents used. Model: Claude Opus.

## Machine notes

Runners in `evidence/i5/runners/` (ROOT /code/garrytan/gbrain, addon /var/tmp/addons/gbrain_engine.d938fc48.node).
`full.sh` runs gate (184), guards, the seven checks, verify, and the tree hashes. Extras go to gate.sh as arguments.

## Named limits (carry forward)

Everything in `../c1-journal10-20261213/HANDOFF.md`, plus: writer status with a host id stops at listHostConsumers;
take-proposals Rust arm (inherited, the unlabelled terminal from writeResponse); privacy flag 34cbe9f1 -> 539ea527.
