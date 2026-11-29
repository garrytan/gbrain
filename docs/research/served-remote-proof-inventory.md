# Served remote proof inventory (multi-user lane L3b)

Date: 2026-11-29. Inputs at `0cc9709178` (rust-engine/mu-a1-guards, which is rust-engine/multiuser `83143fbb16`
plus L3's A1 commits; no `rust/` change, so the same engine addon).

A remote caller reaches a brain through `gbrain serve`, and the brain server answers the engine members in
`OWNER_IPC_REMOTE_READS` (`src/core/rust-engine/owner-ipc/routes.ts`) over owner IPC. The merge rule: each of those
answers must equal what the same read answers in process for the same remote caller. This page says which of the 283
members a served parity case already proves, and where the proof for each other member goes.

The table is [served-remote-proof-inventory.tsv](served-remote-proof-inventory.tsv): one row per member. Do not edit
it by hand: `scripts/served-remote-proof-inventory.ts` writes it.

## Counts

| Status | HAND | TYPED | Total |
|---|---|---|---|
| proven | 47 | 124 | 171 |
| unproven | 84 | 23 | 107 |
| exclusion candidate | 4 | 0 | 4 |
| held | 0 | 1 | 1 |
| total | 135 | 148 | 283 |

- Of the 171 proven members, 75 are reached through a production operation inside the case; the case does not name
  them in its `methods`.
- Exclusion candidates: `getPageTimestamps`, `getTakeEmbeddings`, `resolveSlugWithAliasDetailed`, `searchKeywordChunks`.
  No file under `src/` outside the engine implementations calls them (`searchKeywordChunks` is named only in
  `src/shadow/`), so no remote operation reaches them today. Each is a HAND read with an `a1 row` in
  `a1-hand-reads.tsv` and a row in `a1-arg-guards.tsv`. Moving a member off the list is L3's decision.
- Held: `readBeliefCoverageEvents`, until L3's g1 change lands (L3 holds a red test and a grant filter for it). The
  trace saw it answered inside a compared case; the hold comes from
  [served-remote-proof-overrides.tsv](served-remote-proof-overrides.tsv).
- Named difference (ruled 2026-11-29): `readGuestMarks` on a page id the caller may not read. Served refuses it
  (`permission_denied` `read_out_of_scope`); in process the engine member returns the marks, because engine members are
  not caller-scoped in process. The served guard is the contract, so this is recorded as a difference, not a proof. The
  proof of `readGuestMarks` is a case on readable ids only.
- Held case (2026-11-29): a remote member reads guest notes through `get_page`, `search` and `list_pages`, one of them
  soft-deleted. Both served routes answer `engine_capability_missing` for all four reads, for two causes: the guest stamp
  reads raw SQL (`src/core/guests/stamp-readable.ts:33`; the typed member comes with a trunk sync, then needs a guarded
  remote-list row), and served refuses `readGuestMarks` on a soft-deleted guest page the caller may read, which
  `loadGuestMarks` swallows (`src/core/guests/marker.ts:129-130`). The case is committed unchanged once both fixes are on
  multiuser. Both rows are in the overrides file.
- 19 unproven TYPED reads have no row in `a1-hand-reads.tsv` or `a1-arg-guards.tsv` (the `a1_status` column says
  `none`).
- On both routes, no remote read was refused, and no answered remote read came from a hook or a plain `test()`.

## Method

1. Run the served set gate (`scripts/run-rust-served-set.sh`, all 262 `served` rows of
   `test/engine-parity/rust-served-set.tsv`) on both routes, `env` and `config`, with the trace preload
   `scripts/served-remote-proof-trace.ts`. Both runs: 262 of 262 files green.
2. The preload changes no answer. It wraps each `OWNER_IPC_REMOTE_READS` member that `connectServedEngine` installs on
   the served Rust arm. For each call made while the caller is remote, it writes the member, answered or refused, and
   the name of the running test. The test name comes from an `AsyncLocalStorage` around each `test()` body, because the
   call stack loses the test frames across the owner IPC awaits.
3. A member is proven when, on both routes, a remote call of it was answered inside a `parityTest` case that the served
   arm compared with PGLite. That case is in a green served-set file, is not a multi-writer (`mwCase`) case, and is not
   in the harness's `stopped:` ledger lines in the gate log. The PGLite arm runs the same case in process with the same
   remote caller, and the harness requires the two answers to be equal.
4. The proof cell is `file:line` of that case, preferring a case that names the member in its `methods`.
5. A member that is not proven is `exclusion candidate` when no `src/` file outside the engine implementations names
   it, else `unproven`. An overrides row about the member (case `-`) with status `held` or `excluded` (with owner, date
   and reason) takes precedence. A `difference` row, or a row that names one case, adds a note and leaves the status.
6. The proposed test file for an unproven member is `test/engine-parity/served-remote-<capability class>.test.ts`, from
   the member-to-class maps in `src/core/rust-engine/members/*.ts`. The `store_members_file` column gives a finer split
   for the big classes (the pages class has 27 unproven members). The 10 pages members of rank 1 of the dated split go
   to `served-remote-pages-policy.test.ts`; the other 17 stay with `served-remote-pages.test.ts`.

Limits of the proof:

- The harness compares what the case returns. A member reached through a production operation is compared only
  through that operation's result; the trace does not measure how much of the member's answer reaches the result.
- A typed refusal on the Rust arm counts as "stopped" and the case still passes. The trace records refusals per call,
  and stopped cases do not count, so a refusal cannot read as a proof.

## Notes

- `local-only.tsv` holds 1,436 data rows at `0cc9709178` (469 of them `ruling A default`); the 1,437 count given for
  it is likely a line count that includes the header.
- `OWNER_IPC_REMOTE_DENY` holds 62 members, `OWNER_IPC_REMOTE_SIDE_WRITES` 2. They are outside this inventory.

## Rerun

```bash
for route in env config; do
  d=/var/tmp/served-proof-$route; rm -rf "$d"; mkdir -p "$d"
  env -u DATABASE_URL GBRAIN_TEST_RUST_ENGINE_ADDON=<addon> GBRAIN_TEST_RUST_ADDON_REQUIRED=1 \
    SERVED_PROOF_TRACE_DIR="$d" RUST_SERVED_SET_LOG_DIR="$d" \
    RUST_SERVED_SET_RUNNER="bun test --timeout=120000 --preload ./scripts/served-remote-proof-trace.ts" \
    bash scripts/run-rust-served-set.sh "$route"
done
bun scripts/served-remote-proof-inventory.ts --ref <commit> --overrides docs/research/served-remote-proof-overrides.tsv \
  --trace env=/var/tmp/served-proof-env --trace config=/var/tmp/served-proof-config \
  --out docs/research/served-remote-proof-inventory.tsv
```

Each gate run took about 7.5 minutes with 4 jobs. Without `--trace`, the tool gives a static reading only (cases that
name the member and set a remote caller); it marks those rows `static lead`, not proven.
