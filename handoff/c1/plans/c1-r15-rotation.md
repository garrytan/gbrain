# C1 carry r15 rotation notes (2026-12-14 ~22:30 PST)

r15 replaced r14. Briefs: 14695 (r15, order at line 40), 14696 (r13 base; items 3-6 at lines 45-52, INIT at lines 53-59, "Not carry's" at line 33). Latest ruling EMBER-c1-149; next is EMBER-c1-150. Gates, Rule409 commands, machine notes and standing rules are unchanged from c1-r14-rotation.md, c1-r13-rotation.md and c1-r12-rotation.md; read all three.

## Heads at rotation
- origin vorflux/c1-carry = d69e66ccea (tree 89bd867a54). Item 6 ACCEPTED (EMBER-c1-149). Nothing new on carry since.
- origin vorflux/c1-carry-handoff = this commit.
- Read only: part 8 preserve 3014436d18 (origin vorflux/part8-preserve-760e06551d), journal 882832852e. Do not touch PR 11505.
- Local only, never push: vorflux/c1-carry-a (d69e66ccea), vorflux/c1-scratch-merge, vorflux/c1-b-case, vorflux/c1-p8-scratch (de58e72f02), vorflux/c1-p8j-scratch (9f77fb2d58). Delete them with the branch tool (bash `git branch -D` is blocked).

## Open items
- INIT (EMBER-c1-149 ask a): all items classified (M) on a LOCAL scratch; none needs a part 8 file edit. DECISION sent as report22. Carry builds nothing until Ember rules.
- E (init --rust then apply-migrations, no partial 0.53.0 rows): depends on part 8 (withoutRustDeferred, '0.53.0:inventory'). Part 8's test "apply-migrations after init defers 0.53.0 every run" covers it on the scratch.
- 4c(a) content-drift: Rust `embed --stale` still warns "content-drift sweep (all) FAILED ... raw_sql" (content-drift-sweep.ts:106 lockState). Named byte difference in 06-embed-stale.out (state failed, checked 0). Unchanged on every head; do not build the page-embedding lease.
- Held: routing-federation.ts:189/:257, core-health.ts:604. Part 7b holds until Dec 19 19:49 PST; part 8 is stopped (bake-off).

## Scratch merge recipes (worktree /var/tmp/c1/wt-p8)
1. Carry + part 8: from d69e66ccea, `git merge 3014436d18` (24 conflicts; part 8 carries master to 83014ab14e, so this is also a master merge). Resolutions:
   - v0_28_0.ts C1's side; rust-fresh-skip.ts delete '0.28.0:backfill', keep '0.22.4:audit' and '0.11.0:smoke'; test/rust-init-fresh-migrations.test.ts backfill `complete` with "extract-takes scanned 0 pages; 0 had fenced takes; upserted 0 rows".
   - init-rust.ts merged: one race guard (carry's "This open did not create it", extended by part 8 d3fe63bece throughOwner). test/rust-init-concurrent.test.ts keeps both tests.
   - facts-recall.ts part 8; facts-trust.ts carry ORDER BY + part 8 jitOff; embedding-readiness.ts carry + resolveWriteEmbeddingColumnFromEngine; get-page-projection.ts imports merged; facade-members.ts readPageSizeRows via unscopedExecutor(refuseAborted(exec)).
   - cross-entity-duplicate.ts carry typed side + imports (boundedReads, ClaimPhaseClock, withReadDeadline). LOSS: master c643da363d SQL not ported to engine-sql/cross-entity-duplicate.ts.
   - fact-relevance.ts carry typed side. LOSS: part 8 jitOff raw versions dropped.
   - timeline-projection.ts part 8 (`id: Number(row.id)`); part8-83.ts carry policy + `await refuseUnmodelledLineage(brain, 'readSourcesNotReadable', policy)`; shadow/evidence.ts union + resolveAliases line.
   - rust-cli-parity.serial.test.ts carry runSetup + `if (rustArm === 'on') await stampOnce();`, both blocks.
   - pregate-allowlist-cache-keys.test.ts carry (RISK: CENSUS pin vs part 8's _classification.json, not run).
   - rust-addon-required.yml and serial-files.tsv union; structural-suites.tsv carry; engine-raw-sql-baseline.tsv part 8; pregate.json, RUST_STORE_CRATE_BOUNDARIES.md, status.md, rust/README.md carry; generated files `--ours` then regen.
   - Commit ec1fca7484 (tree 612bb1e4af). Then de58e72f02 (tree 35ef3eb612): dedupe stale-apply compared on Rust, pin 3->4, rustKnownGap removed.
2. + journal: on branch vorflux/c1-p8j-scratch from de58e72f02, merge /code/c1-scratch a3ff253948 (8 conflicts: link-extraction.ts rethrowEngineRefusal then rethrowInterruptedLinkRead; facts-trust-reads.ts imports without checkPgIntegers; evidence.ts union; part7 tests journal side; module-size-limits.tsv journal; engine-raw-sql-baseline.tsv HEAD; plugin `--ours`), then `git merge --no-ff 882832852e` (clean), regen -> 7f2af8b3e7. Typecheck then failed once (access-identity.ts:53 storeNativeCached not imported); fixed in 9f77fb2d58 (tree 4bb3678359), typecheck rc=0.
3. Each scratch: `bun install --frozen-lockfile` (wt-p8 needs a real node_modules, else regen fails on js-yaml), `bun run regen:all`, digests, coverage, then `cargo build --release -p gbrain-napi --target x86_64-unknown-linux-gnu --target-dir /var/tmp/c1/target-scratch`. Addons: /var/tmp/c1/addon-p8.node 5e74384e...4f81, /var/tmp/c1/addon-p8j.node b1266602...bcc0.
4. Arms on the scratch: `C1_ADDON=<addon> bash /var/tmp/c1/arm-p8.sh <arm> <absolute log> <files...>` (stamps HEAD/TREE/addon). Probes: /var/tmp/c1/i/probe-p2.sh (TAG, ENGINES, ADDON, REPO, INIT_EXTRA) and probe-e2.sh (+INSPECT=/var/tmp/c1/i/inspect-p8.ts). Compare Rust with `init --pglite --db-only`: init --rust is always database-only.

## Logs (/var/tmp/c1/i/)
p8-merge.log (in /var/tmp/c1), p8-regen.log, typecheck.log, clippy.log, build.log, dedupe-{pglite,pg17,pg16,rust}.log, mig-{rust,pg17,pglite}.log, mig-lane-pg17-rust.log, tally-rust.log, tally-pgldb.log, p8j-merge2.log, p8j-merge3.log, p8j-regen.log, build-j.log, typecheck-j.log (rc=2), typecheck-j2.log (rc=0), clippy-j.log, j-{rust,pg17,pglite}.log, probe-p8j-rust.log, probe-p8j-db.log, probe-e-p8j2-rust.log, probe-e-p8j2-db.log. Probe outputs: /var/tmp/c1/i/<TAG>-out-<engine>, /var/tmp/c1/e/<TAG>out-<engine>.

## Gates (last on carry d69e66ccea, /var/tmp/c1/d/final-run.log)
Census 2808/5 (known 5), +2 Rust page-purge cases run separately: 2/0. Rule409 absence 2/0, reachable pg17 2/0, pg16 2/0. Full gate: `bash /var/tmp/c1/d/final.sh`. Run census and Rule409 fresh on the exact pushed head.

## Keep
Worktrees /var/tmp/c1/hwt, wt-trial, wt-gates, wt-p8, /code/c1-scratch (a3ff253948); pg17 database c1v1a; the local branches above; both scratch addons.
