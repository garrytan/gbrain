# Exact-owner inherited reproduction packets

Completed December9, 2026, 2:31AM PST. No inherited source edits or fixes.

| Packet | Exact-owner verdict | Evidence |
|---|---|---|
| 5.1a belief-purge raw SQL | **Reproduces on owner head: yes**, via additional production-caller probe. Original85 test blocked. | PGLite/Postgres return false; Rust typed empty-ledger control succeeds, then actual sourceHasBeliefEvents refuses executeRaw. Twice. |
| 5.9 markTransactionReadOnly SQLSTATE25001 | **Reproduces on owner head: blocked**, not no. | Original87 test runs but requested member is absent; TypeError before intended assertion. Twice. |
| 7.2 fact relevance/source pages | **Reproduces on owner head: blocked**, not no. | Exact owner7 native source fails cargo compilation twice; no exact addon can be loaded. Caller migration is already present, but source inspection is not a native replay. |

## Isolation, provenance, and safety

- `timeout 90 git fetch origin refs/heads/vorflux/part5-pr:refs/remotes/origin/vorflux/part5-pr refs/heads/vorflux/part7-2-facts:refs/remotes/origin/vorflux/part7-2-facts` succeeded. Both refs verified exact SHA before worktree creation.
- Owner5 `54a7a72451f683fd828a0ec0196ddaa0eededb93`: `/code/garrytan/gbrain-owner-repro-5`, local branch `vorflux/parts89-owner-repro-5`.
- Owner7 `8419114806c64a4e62e2c05b4b30b6430990ce3d`: `/code/garrytan/gbrain-owner-repro-7`, local branch `vorflux/parts89-owner-repro-7`.
- Neither owner has Parts8/9 ancestry: all eleven current cut heads and checked initial late-cut roots return false from `git merge-base --is-ancestor`. Receipt: `/var/tmp/parts89-successor/owner-repro-ancestry.json`. Owners were not merged into Parts8/9.
- Both use symlink to cut82 node_modules. Owner5 bun.lock identical; owner7 removes gskills/fast-xml-parser entries only, without changing shared versions. No materially different tested versions; no lock/install changes.
- Only absent **test files** copied: owner5 belief-purge-ledger from committed85 and transaction-settings from committed87; owner7 refusal-swallows-lane4 from committed93. Owner7 owner-fact-reads and remote-access-matrix already exist and are byte-identical to committed93. Hashes, source heads and exact-copy checks: `/var/tmp/parts89-successor/owner-repro-test-provenance.json`. No helper or source file copied.
- Supplement `/code/.plans/parts89-owner5-purge-caller-repro.ts` is explicitly a new external diagnostic, not an original inherited test. It imports only exact-owner files and existing helper; makes no inherited source/test edit.
- All test commands serialized via `/var/tmp/parts89-db-tests.lock`; isolated runner creates blank HOME/GBRAIN_HOME and strips inherited credentials/env, invokes Bun with --no-env-file. Only scratch PostgreSQL127.0.0.1:55489/parts89_enus_test, collation/ctype en_US.utf8, fresh disposable test DBs. No configured gbrain CLI/config or production environment.
- No commits, pushes, merges, pin relaxations, PR/CI/GitHub/review comments, shipping or contacts. Final `git diff --exit-code HEAD -- src rust` clean in both worktrees. Only disclosed untracked test copies and ignored build/dependency artifacts.

## Exact builds

`flock /var/tmp/parts89-heavy.lock python3 /code/.plans/parts89-build-owner-repros.py` serializes both owner builds. For each owner, script copies cut82 cache with `cp -a --reflink=auto` (not hardlinks) into `/var/tmp/parts89-successor/cargo-gbrain-owner-repro-N`, then runs:


```bash
python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner-build5 -- cargo clean --manifest-path rust/Cargo.toml --release --target x86_64-unknown-linux-gnu -p gbrain-store -p gbrain-napi
python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner-build5 -- cargo build --manifest-path rust/Cargo.toml --locked --release --target x86_64-unknown-linux-gnu -p gbrain-napi -j2
```


```bash
python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner-build7 -- cargo clean --manifest-path rust/Cargo.toml --release --target x86_64-unknown-linux-gnu -p gbrain-store -p gbrain-napi
python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner-build7 -- cargo build --manifest-path rust/Cargo.toml --locked --release --target x86_64-unknown-linux-gnu -p gbrain-napi -j2
```

Owner5 finished release build in6m20s, copied libgbrain_napi.so to required addon path, and validated using `python3 /code/.plans/parts89-addon-receipt.py /code/garrytan/gbrain-owner-repro-5` (revalidated after tests):
```text
{
  "head": "54a7a72451f683fd828a0ec0196ddaa0eededb93",
  "sourceDigest": "907be85af69ddd71a1a8ca2eb32978cbae1616fe3eb62533c6730a383e206379",
  "engineBuild": "907be85af69ddd71a1a8ca2eb32978cbae1616fe3eb62533c6730a383e206379",
  "addonSha256": "476c7eb0c098937f4887339d6c11b8cda45a3479130aa78fe7ea1f78f44a78aa",
  "addon": "/code/garrytan/gbrain-owner-repro-5/rust/target/addon/gbrain_engine.linux-x64-glibc.node"
}
```

Owner7 failed exit101 before addon publication. Rechecked same isolated cargo build under heavy lock with label owner7-build-recheck; exit101 again. This is a source compilation blocker, not host/resource failure. No addon borrowed from another head. Logs `build-owner-repro-7.log` and `build-owner-repro-7.attempt2.log` under evidence directory below.

## Packet1 — 5.1a belief-purge raw SQL

### Original85 test: blocked by exact-owner compatibility

`test/engine-parity/belief-purge-ledger.test.ts:32` imports absent persistence/purge-path-members.ts. Target cases :98 (redactPurgedKeys call116/assert119) and :124 (redactCarryingFields call139/assert149-151). Exact executed command, twice, both exit1:


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner-repro-5 --postgres --addon /code/garrytan/gbrain-owner-repro-5/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/belief-purge-ledger.test.ts
```


```text
bun test v1.4.5 (a7733435c)

test/engine-parity/belief-purge-ledger.test.ts:

# Unhandled error between tests
-------------------------------
error: Cannot find module '../../src/core/persistence/purge-path-members.ts' from '/code/garrytan/gbrain-owner-repro-5/test/engine-parity/belief-purge-ledger.test.ts'
-------------------------------


 0 pass
 1 fail
 1 error
Ran 1 test across 1 file. [116.00ms]
```

No arm opened; no yes/no verdict inferred from missing import. No helper copied to force compatibility.

### Existing owner test control: direct typed ledger works

Owner-existing `test/engine-parity/belief-purge-ledger-direct.test.ts:35,60,78,96`, unchanged. Exact command run twice, both exit0:


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner5-supplement --postgres --addon /code/garrytan/gbrain-owner-repro-5/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/belief-purge-ledger-direct.test.ts
```


```text
(pass) belief ledger redaction is source filtered and idempotent [226.59ms]
(pass) belief carrier field rewrites preserve and rechain predecessor hashes [134.84ms]
(pass) belief purge inventory reads page streams and missing version positions [150.65ms]
(pass) purge carrier visibility stays closed for an owner caller on an owner-only page [139.39ms]
[pglite arm] test/engine-parity/belief-purge-ledger-direct.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[postgres arm] test/engine-parity/belief-purge-ledger-direct.test.ts: 4 served, 0 typed refusals, 0 capability exclusions
[rust arm] test/engine-parity/belief-purge-ledger-direct.test.ts: 4 equal to PGLite, 0 stopped on a typed refusal, 0 expected divergences

 4 pass
 0 fail
 82 expect() calls
Ran 4 tests across 1 file. [4.50s]
```

This proves these direct typed ledger cases agree; it does not prove production purge callers use them. Fixture has its own documented native append/source/history bypass; observed purge members are typed.

### Additional exact-owner production-caller reproduction: yes

Diagnostic `/code/.plans/parts89-owner5-purge-caller-repro.ts:27-31`: fresh default source; assert typed ledger read has zero rows; call actual `src/core/belief/purge.ts:55-56 sourceHasBeliefEvents`, expected false. Exact command twice (attempt3/4), both exit1:


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner5-caller --postgres --addon /code/garrytan/gbrain-owner-repro-5/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file run /code/.plans/parts89-owner5-purge-caller-repro.ts
```


```text
  Setting up brain schema (v349)...
PASS pglite typed listBeliefCarrierEvents('default', 0) => []
PASS pglite production sourceHasBeliefEvents('default') => false
  Setting up brain schema (v349)...
  v142: takes.embedding resized to vector(1024); existing take vectors cleared
  344 migration(s) applied
PASS postgres typed listBeliefCarrierEvents('default', 0) => []
PASS postgres production sourceHasBeliefEvents('default') => false
PASS rust typed listBeliefCarrierEvents('default', 0) => []
FAIL rust production sourceHasBeliefEvents('default') expected false
{"name":"OperationError","code":"engine_capability_missing","message":"This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran."}
OperationError: This brain's engine does not support executeRaw yet (it needs the raw_sql capability), so nothing ran.
    at opError (/code/garrytan/gbrain-owner-repro-5/src/core/ops/contract.ts:206:17)
    at refuse (/code/garrytan/gbrain-owner-repro-5/src/core/rust-engine.ts:899:29)
    at sourceHasBeliefEvents (/code/garrytan/gbrain-owner-repro-5/src/core/belief/purge.ts:56:26)
    at /code/.plans/parts89-owner5-purge-caller-repro.ts:30:28
```

Arms: PGLite PASS false, PostgreSQL PASS false, Rust FAIL typed raw_sql refusal; typed empty-ledger control PASS on all three. **Reproduces on owner head: yes** for production belief-purge raw-SQL caller. Original85 full test remains blocked, and no claim of a corrupt purge output or complete purge execution is made.

Root cause: fact purge `src/core/facts/purge.ts:555` and page purge `src/core/persistence/page-purge.ts:211,216,481` call sourceHasBeliefEvents; helper still dispatches raw executeRaw despite typed ledger operations already being served. Other purge helpers still contain raw calls too. This is a caller migration defect, not a direct native-ledger mismatch. The inherited85 declaredButNotCalled guard (PGLite, harness438) independently names redactPurgedBeliefKeys and carrier rewrite/read members, but is not an owner5 runtime assertion.

Diagnostic attempts1/2 were invalid control assertions: Node deepStrictEqual rejected PostgreSQL Result(0)[] prototype versus plain[], before completing probe. Discarded; external diagnostic only changed to a length assertion, then attempts3/4 above consistently reached real Rust caller refusal. No production or test helper source changed.

## Packet2 — 5.9 markTransactionReadOnly SQLSTATE25001

Original87 test `test/engine-parity/transaction-settings.test.ts:237-252`, marker call243, expected SQLSTATE assertion250. Exact unchanged test copied; full suite command run twice, both exit1:


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-5 --label owner-repro-5 --postgres --addon /code/garrytan/gbrain-owner-repro-5/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/transaction-settings.test.ts
```


```text
238 |     methods: ['transaction', 'markTransactionReadOnly', 'putPage', 'getPage'],
239 |   }, async (engine) => {
240 |     await engine.putPage('snap/kept', { type: 'note', title: 'Kept', compiled_truth: 'body' });
241 |     const failed = await engine.transaction(async (tx) => {
242 |       const before = (await tx.getPage('snap/kept'))?.title ?? null;
243 |       await tx.markTransactionReadOnly();
                     ^
TypeError: [pglite] tx.markTransactionReadOnly is not a function. (In 'tx.markTransactionReadOnly()', 'tx.markTransactionReadOnly' is undefined)
      at <anonymous> (/code/garrytan/gbrain-owner-repro-5/test/engine-parity/transaction-settings.test.ts:243:16)
      at async endWhenDone (/code/garrytan/gbrain-owner-repro-5/src/core/page-state/transactions.ts:203:22)
      at async <anonymous> (/code/garrytan/gbrain-owner-repro-5/src/core/pglite-engine.ts:1398:20)
      at async <anonymous> (/code/garrytan/gbrain-parts89-82/node_modules/@electric-sql/pglite/dist/chunk-HDIMFN25.js:8:1746)
(fail) engine parity: transaction-local settings > a write after markTransactionReadOnly refuses with read_only_sql_transaction and leaves nothing [55.10ms]
```

**Reproduces on owner head: blocked**, not no. Target case stops on PGLite missing marker member; PostgreSQL and Rust target case do not run. Owner5 has no engine-sql/git-gap-census.ts, no marker member, and regression merge6aea53b810 is not its ancestor. No exactly equivalent existing owner marker test found; direct beginSnapshotRead is a different contract and is not substituted as proof.

Full original87 suite on owner5:11pass/3fail; PGLite13served, PostgreSQL13served, Rust8equal/3typed stops. Two other failures are owner-harness caught-refusal contracts for snapshot behavior, not evidence of the requested marker25001 failure. Do not summarize those as this packet reproducing.

Original cut87 (not owner5) log `/var/tmp/parts89-successor/parity-87-transaction-settings.test.ts.log` does show:


```text
error: [pglite] SET TRANSACTION ISOLATION LEVEL must be called before any query
     length: 126,
   severity: "ERROR",
     detail: undefined,
       hint: undefined,
   position: undefined,
 internalPosition: undefined,
 internalQuery: undefined,
      where: undefined,
     schema: undefined,
      table: undefined,
   dataType: undefined,
 constraint: undefined,
       file: "guc.c",
    routine: "call_enum_check_hook",
      query: "SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
     params: [],
 queryOptions: undefined,
       code: "25001"

      at Oe (/code/garrytan/gbrain-parts89-82/node_modules/@electric-sql/pglite/dist/chunk-ACJ7KGEC.js:1:17620)
      at parse (/code/garrytan/gbrain-parts89-82/node_modules/@electric-sql/pglite/dist/chunk-ACJ7KGEC.js:1:13757)
      at /code/garrytan/gbrain-parts89-82/node_modules/@electric-sql/pglite/dist/index.js:3:281689
      at unknown:1:1
      at unknown:1:1
      at unknown:1:1
      at unknown:1:1
      at unknown:1:1
      at unknown:1:1
      at execProtocolRawSync (/code/garrytan/gbrain-parts89-82/node_modules/@electric-sql/pglite/dist/index.js:3:274446)
(fail) engine parity: transaction-local settings > a write after markTransactionReadOnly refuses with read_only_sql_transaction and leaves nothing [61.25ms]
```

The original earlier log was replaced concurrently by the parent rerun. Earlier read captured Expected25006/Received25001; current log instead exposes the same underlying25001 SQL error directly. Original assertion/stack shape changed; owner5 blocked verdict did not change.
On cut87, PGLite fails before later arms. Cause supported by actual diff: merge `6aea53b8107248d091034f171be1456416479b93` changes GIT_GAP_CENSUS_SQL.readOnly from SET TRANSACTION READ ONLY to SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY. Test242 already reads a page, so marker243 attempts isolation change after query, giving25001 before intended later write gives25006. Minimal late-cut source candidate: `src/core/engine-sql/git-gap-census.ts` readOnly constant; do not add absent source/member to owner5 merely to manufacture a repro.

## Packet3 — 7.2 relevance and fact-source raw SQL

**Reproduces on owner head: blocked**, not no. No exact native replay possible: exact owner7 cargo fails exit101 twice. First compiler diagnostics, verbatim:


```text
error[E0432]: unresolved import `crate::trust::withdrawals::withdrawals_of_with_v2`
  --> crates/gbrain-store/src/facts/entity_dated.rs:31:5
   |
31 | use crate::trust::withdrawals::withdrawals_of_with_v2;
   |     ^^^^^^^^^^^^^^^^^^^^^^^^^^^----------------------
   |                                |
   |                                no `withdrawals_of_with_v2` in `trust::withdrawals`

error[E0425]: cannot find function `withdrawals_of_with_v2` in module `crate::trust::withdrawals`
   --> crates/gbrain-store/src/facts/doctor.rs:639:35
    |
639 |     Ok(crate::trust::withdrawals::withdrawals_of_with_v2(
    |                                   ^^^^^^^^^^^^^^^^^^^^^^ not found in `crate::trust::withdrawals`

error[E0277]: the size for values of type `str` cannot be known at compilation time
  --> crates/gbrain-store/src/facts/entity_dated.rs:86:10
   |
86 |     for (subject, _) in withdrawals_of_with_v2(read, &row.source_id, &row.visibility, &row.fact)? {
   |          ^^^^^^^ doesn't have a size known at compile-time
   |
   = help: the trait `Sized` is not implemented for `str`
   = note: all local variables must have a statically known size

error[E0277]: the size for values of type `str` cannot be known at compilation time
  --> crates/gbrain-store/src/facts/entity_dated.rs:86:25
   |
86 |     for (subject, _) in withdrawals_of_with_v2(read, &row.source_id, &row.visibility, &row.fact)? {
   |                         ^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^ doesn't have a size known at compile-time
   |
   = help: the trait `Sized` is not implemented for `str`
   = note: only the last element of a tuple may have a dynamically sized type

Some errors have detailed explanations: E0277, E0425, E0432.
For more information about an error, try `rustc --explain E0277`.
error: could not compile `gbrain-store` (lib) due to 4 previous errors
```

Root cause traced past symptom: tip `8419114806c64a4e62e2c05b4b30b6430990ce3d` adds entity_dated.rs and imports withdrawals_of_with_v2 at31; doctor.rs639 also calls it. Exact owner trust/withdrawals.rs exposes withdrawals_of at183 (current/v1 hashes), but no withdrawals_of_with_v2 definition. E0277 str-size errors cascade from unresolved helper. Not fixed, no helper/source copy, no fallback addon, no falsely green SQL-only run.

Intended original cases: owner-fact-reads.test.ts147/155 (recall query output), refusal-swallows-lane4.test.ts75-85 (applyFactSourcePages at82/assert85), remote-access-matrix.test.ts328/342 (recall page arm) and276/315 (edge/fact recall). Owner7 first/third files existed byte-identical; only refusal file copied. Commands prepared but **not executed** because exact native build failed:


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner-repro-7 --postgres --addon /code/garrytan/gbrain-owner-repro-7/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/owner-fact-reads.test.ts
```


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner-repro-7 --postgres --addon /code/garrytan/gbrain-owner-repro-7/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/refusal-swallows-lane4.test.ts
```


```bash
flock /var/tmp/parts89-db-tests.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner-repro-7 --postgres --addon /code/garrytan/gbrain-owner-repro-7/rust/target/addon/gbrain_engine.linux-x64-glibc.node -- timeout 360 bun --no-env-file test --timeout 120000 test/engine-parity/remote-access-matrix.test.ts
```

Arms: PGLite NOT RUN, PostgreSQL NOT RUN, Rust BLOCKED at compile. No pass/no-repro outcome inferred. Original cut93 assertion at refusal-swallows-lane4.test.ts85, verbatim (NOT owner7 replay):


```text
error: [rust] expect(received).toEqual(expected)

  {
-   "added": [
-     "conversations/orchard-call",
-   ],
+   "added": [],
    "none": [],
    "sources": [
      "conversations/orchard-call",
      "notes/acme-example-notes",
    ],
  }

- Expected  - 3
+ Received  + 1
 (the case had caught 1 typed refusal(s) before this)
      at <anonymous> (/code/garrytan/gbrain-parts89-93/test/engine-parity/refusal-swallows-lane4.test.ts:85:17)
      at async checkRustArm (/code/garrytan/gbrain-parts89-93/test/engine-parity/harness.ts:874:32)
      at async <anonymous> (/code/garrytan/gbrain-parts89-93/test/engine-parity/harness.ts:719:21)
(fail) engine parity: the lane 4 refusal-swallow reads > the facts arm adds a matched fact's source conversation, never the fact's own entity page or a note [414.61ms]
```

Source-only observation (not replay): exact owner7 already includes `73c7d9012815ac9e38317418d658917f2fde89ca`, which removes lacksRawSql relevance gate, uses listFactSourcePages/readAdmittedPageRefs/listTypedClaimFactsAtPages and rethrows typed capability refusals via rethrowCapabilityMissing/unlessRefused. Cut93 source reintroduces the raw gate and raw catch paths; original master commit e821edba7f06110eef35e9f55b58cd1f547f63c6 introduced raw gate and is present in late-cut history. Thus do not call cut93 issue inherited from current owner7 absent replay.

Minimal Parts8/9 caller repair candidates, no edits made: port **relevant hunks, not whole head/commit**, of73c7d901 to `src/core/ops/facts.ts` (remove raw_sql gate, preserve later cleanQuery/operator logic), `src/core/search/facts-arm.ts` (restore typed source/page/claim reads and refusal rethrows, preserve later exclusions). Owner7 source compilation prerequisite needs an owner-authorized coherent withdrawal-v2 helper, not a test pin relaxation. Swallowed refusals are correctness bugs, never gaps or acceptable clean misses.

## Hypotheses evaluated

1. Wrong addon/head or Parts8/9 contamination: discarded for owner5; exact sourceDigest==engineBuild, exact SHA receipt, clean src/rust, isolated target, negative late-cut ancestry checks. Owner7 never received an addon, so cannot claim validated runtime there.
2. Native belief-ledger storage is broken: contradicted for four exercised direct cases (twice all3engines4equal/0stop), not globally disproved. Real production sourceHasBeliefEvents raw caller failure accepted twice on exact5.
3. Original85 test can replay as-is on exact5: discarded; import missing before arms. Repaired-helper approach rejected by authorization; original test verdict blocked.
4. Marker25001 is inherited from exact5: not established, blocked by absent member. Later-cut isolation-level change accepted as cut87 cause, not owner5 proof.
5. Owner7 currently has raw relevance/source-page callers: contradicted by exact source migration already present; runtime no-repro hypothesis remains unverified because exact native build fails.
6. Owner7 native failure is transient/cache/resource fault: contradicted by repeated deterministic E0432/E0425 with exact missing symbol and clean source. Accepted underlying missing withdrawal-v2 source dependency.
7. Swallowed refusal in cut93 is an intentional capability gap: rejected; original case catches one typed refusal and returns empty added list instead of expected conversation. Correctness bug, regardless of owner7 compile blocker.

## Evidence inventory (working material, not downloads)

All logs/receipts under `/var/tmp/parts89-successor/`: `build-owner-repro-{5,7}.log`, `build-owner-repro-7.attempt2.log`, `addon-owner-repro-5.json`, `owner-repro-5-{belief-purge-ledger,transaction-settings,direct}.attempt{1,2}.log`, `owner-repro-5-caller.attempt{1,2,3,4}.log`, `owner-repro-results.json`, `owner-repro-inputs.json`, `owner-repro-test-provenance.json`, `owner-repro-ancestry.json`. Test-wait job stopped after deterministic owner7 build failure; no active compilation cancelled. Parent build/test jobs not touched.

Recheck command (exit101 again):
```bash
flock /var/tmp/parts89-heavy.lock python3 /code/.plans/parts89-run-isolated.py --repo /code/garrytan/gbrain-owner-repro-7 --label owner7-build-recheck -- cargo build --manifest-path rust/Cargo.toml --locked --release --target x86_64-unknown-linux-gnu -p gbrain-napi -j2
```
