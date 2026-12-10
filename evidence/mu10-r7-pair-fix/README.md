# mu10 round-7 pair-fix batch: fail-first / revert table

Fix range: `bebc7552c3402c5ed3670a0e19b805a772bcd316..` on `vorflux/mu10-delta-review`
(commits `77f3d2baf1`, `411e8e3a3d`, `69e8e59dc5`, `12a67a1dff`).
Frozen range reviewed by the round-4 pair: `eb991de85a..bebc7552c3`. Ruling: EMBER-mu-unitA-pair-fix
(supersedes the hold in EMBER-mu-unitA-neon-fix, keeps its other points).

Every MUST from both reviews is FIXED with commit + test; no entry is NOT REAL. Every evidence claim below
names its own log file in this directory, and every log was produced by the command in its header.

## Carbon MUST-1 — in-process `assertCallerSnapshotLive` rejects omitted `auth.member` (class c regression)

- FIXED: `77f3d2baf1` restores `eb991de85a`'s in-process semantics (`src/core/persistence/authority.ts`:
  `claim === undefined` returns, whatever the caller); the omitted-member refusal stays on the served wire
  (`src/core/rust-engine/served/remote-claim.ts:140`, unchanged).
- The 29 regression tests pass again unchanged (no test edited to make them pass):
  `delegated-execution.serial.test.ts` **37 pass / 0 fail** at the fix head (`fixed-delegated.log`), the
  six remaining suites **45 pass / 0 fail** (`fixed-29.log`).
- Fail-first at `bebc7552c3`: `ev-failfirst-delegated.log` **30 pass / 7 fail**, `ev-failfirst-29.log`
  **23 pass / 22 fail** (29 fails total, matching the carbon measurement).
- Revert: with only the early return reverted (`v1-authority-early-return.log`), `test/mu10-r4-claims.test.ts`
  fails C3-10 and `v1-delegated.log` shows **30 pass / 7 fail** again.
- Test edit: the C3-10 case in `test/mu10-r4-claims.test.ts` asserted the now-ruled-out in-process refusal
  (remote + omitted member refuses); per the ruling it now asserts the wire refusal and the in-process early
  return for both remote values. No other test was edited to pass.

## Carbon MUST-2 = neon MUST-1 — OAuth `allowed_operations` bypass on served whole operations

- FIXED: `411e8e3a3d` — `storedScopes` returns `stringArray(row.allowed_operations)` for an OAuth client
  (`src/core/rust-engine/served/remote-claim.ts`), so the stored list governs a frame that omits its own.
- Test: `M2 token/client: the credential's stored operation list governs served whole operations`
  (`test/mu10-r4-claims.test.ts`) covers `run_doctor`, `list_jobs`, `get_job_stats`, `request_tools` with the
  frame omitting `allowedOperations`, on every arm (the restricted credential carries read/write/admin scopes
  so the wire's scope check passes and the stored list decides).
- Fail-first at `bebc7552c3`: `ev-failfirst-claims.log` — M2 fails both kinds. Revert: `v3-stored-scopes.log` —
  M2 fails both kinds with only the `storedScopes` change reverted.

## Carbon MUST-3 = neon MUST-2 — ABA / mid-call rebind promotes a record-less frame

- FIXED: `411e8e3a3d` — the binding is read once (`:143`); the fresh `memberIdentityFor` re-read at `:167` is
  replaced by a `boundMemberNotLive` re-check plus, on record-less frames, a comparison of the record the
  store built (`own.identity`) against the once-read binding, so a rebind answers `member_mismatch` instead
  of promoting the call (`src/core/rust-engine/served/remote-claim.ts`).
- Tests: `M3-2A` (double rebind `OTHER -> OWNER -> OTHER`, deterministic one-shot hooks on the store-record
  grant re-read and the owner's live-row read) and `M3-2B` (rebind to the owner, then disable, on an unbound
  frame), both kinds, every arm.
- Fail-first at `bebc7552c3`: `ev-failfirst-claims.log` — both tests fail with the promotion returned.
  Revert: `v4-rebind-block.log` — both fail with only the `:167` block reverted.

## Neon MUST-3 — disabled member + `auth.member: null` diverges served Rust vs reference arms

- FIXED: `77f3d2baf1` — `assertCallerSnapshotLive` refuses `member_mismatch` when the credential is bound to
  a member who is not live, before any receipt lookup or parameter validation (`src/core/persistence/authority.ts`),
  the same refusal shape and precedence the served wire already had. The delegated path (omitted member) is
  untouched (early return above it).
- Test: `N3-5 token/client` — a disabled binding with a null claim answers `member_mismatch` on every arm; the
  empty `request_id` proves the refusal precedes parameter validation.
- Fail-first at `bebc7552c3`: `ev-failfirst-claims.log` — N3-5 fails (the reference arms answered `invalid_params`).
  Revert: `v2-authority-disabled.log` — N3-5 fails with only the disabled clause removed.

## Carbon MUST-4 = neon MUST-4 — guards have no discriminating tests; the claims file runs 0 times on Rust/served arms in CI

- Tests added (all in `test/mu10-r4-claims.test.ts`, every arm):
  - `:98/:100` deleted-credential re-read: `R2 token/client` — the credential is revoked/deleted between the
    claim check's two grant reads; refuses `credential_revoked`. Revert: `v5-credential-reread.log`.
  - `:114/:116` narrows clauses: `R3 token/client` — a claimed `ownerReads: true` / `hidePrivate: false` wider
    than the store record refuses `access_mismatch`. Reverts: `v6-narrows-ownerreads.log`, `v7-narrows-hideprivate.log`.
    The dead `=== undefined` clauses are deleted (tautological per both reviews: `withCallerAccess` normalizes both
    flags before the check), which also makes `7820ea6ed7`'s commit message and the code agree (neon NOTE 2).
  - `:163` audience clause: `R4 token/client` — a self-audience owner frame never carries owner reads.
    Revert: `v8-163-audience.log`.
  - `:163` stdio clause: `R5 token/client` — a stdio frame never yields owner reads (matches
    `src/mcp/dispatch.ts:1108`). Fail-first at base (`ev-failfirst-claims.log`); revert: `v9-163-stdio.log`.
  - `:167`: covered by M3-2A/M3-2B above (`v4-rebind-block.log`).
  - `:172` remotePolicy forcing: `R6 token/client` — the claimed record's absent policy never reaches the session;
    the store's policy rides along. Revert: `v10-172-remotepolicy.log`.
- CI wiring (`69e8e59dc5`): `test/mu10-r4-claims.test.ts` now runs in `.github/workflows/rust-engine.yml` as
  `mu-r4-claims` (embedded Rust arm) and `mu-r4-claims-served` (served arm), both through
  `scripts/run-with-receipt.sh rust-store ...` so the existing `require-executed-tests` step (lane `rust-store`)
  fails the job when any case skips; `rust-addon-required.yml` runs it with the Rust arm (proof `all:38`).
  `scripts/rust-engine-pool-weights.tsv` gained the two lanes (estimate 20 s each, to be refreshed from the next
  CI run). `test/scripts/rust-engine-addon-shards-workflow.test.ts` passes only with the weights present.

## Notes

- Neon NOTE 3 (audience validation): FIXED in `411e8e3a3d` — an attested actor's claimed audience is accepted only
  when it names exactly the actor's own member (`normalizePrincipals` + equality against `member:${actor.member}`),
  anything malformed or naming another principal refuses `access_mismatch`. The honest attest paths stay green
  (`ev-served-claimpath.log`: `rust-served-remote-writes.serial` 33/0, `rust-served-remote-whole-ops`,
  `rust-served-remote-doctor`, `access-qm-actor`, `auth-binding-attest-sources`).
- Neon NOTE 4 = carbon NOTE 2 (stdio ownerReads): FIXED, see R5 above.
- Carbon NOTE 1 (changelog overstates; blast radius omits the explicit-member wire requirement): FIXED in
  `69e8e59dc5` — `changelog.d/mu10-r4-unit-a.md` now states what the batch enforces and names the wire
  requirement (a served frame's principal-bearing grant carries `member` explicitly, `null` when unbound) plus
  the restored in-process semantics.
- Neon NOTE 5 (evidence summary matches its logs): this file and the logs it names were written together;
  every count above was read back from the named log.
- Carbon NOTE 4 / neon NOTE 1 (`cancel_write_request` stale-snapshot divergence): follow-up, untouched.
  `ev-managed-served.log` shows the pre-existing pair unchanged: `served-remote-write-requests.test.ts`
  **22 pass / 2 fail** on `served-env`, identical to `eb991de85a` and `bebc7552c3`.

## Arms and gates at the fix head (12a67a1dff)

- PGLite + Postgres 17: core set 9 files **108 pass / 0 fail** (`ev-arms-pg.txt`).
- Embedded Rust (addon built from the branch's `rust/`): same set **108 pass / 0 fail** (`ev-arms-embedded.txt`).
- Served env: same set plus `rust-served-nonowner-claims.serial` **109 pass / 0 fail** (`ev-arms-served-env.txt`);
  claims file alone 38/0 (`ev-claims-served-env.txt`).
- Served config (`GBRAIN_TEST_RUST_MU_ARM=config`): same set **109 pass / 0 fail** (`ev-arms-served-config.txt`).
- Managed pins (`GBRAIN_TEST_RUST_MANAGED=1`): `hidden-edit-boundaries` 4/0 and `stale-credential-binding` 5/0
  matched on embedded (`ev-managed-embedded.txt`) and served env (`ev-managed-served.txt`).
- `bun run typecheck` PASS; `bun scripts/regen-all.ts --check` all artifacts fresh;
  `bun scripts/check-master-preserved.ts --head HEAD` FAIL exactly the known A pair, 2/836
  (`marker-sql.ts` move + `openclaw-skill-plugin.test.ts` split, content preserved at the new paths);
  the #11305 hand check PASS (`test/recall-question-page-search.test.ts`, `test/context-engine-prior-suppression.test.ts`,
  `src/core/context/prior-context.ts` absent as at `ad47a64a50`);
  `cargo test -p gbrain-store --lib` **1958 pass / 0 fail**; `cargo clippy -p gbrain-store -- -D warnings` PASS.

## Environment

All runs on the Vorflux sandbox (Linux x64): Bun 1.4.5, addon `gbrain_engine.linux-x64-glibc.node` built from the
branch's `rust/` tree (`bun run rust:build`, `CARGO_TARGET_DIR=/home/ubuntu/.cache/cargo-target/wt-mu10r4`),
PostgreSQL 17 on 127.0.0.1:5432 (`DATABASE_URL=postgres://ubuntu:...@127.0.0.1:5432/gbrain_test`,
`GBRAIN_TEST_ALLOW_DATABASE_URL=1`). Revert runs re-applied one guard's revert at a time on the fix head,
ran `bun test --timeout=60000 test/mu10-r4-claims.test.ts`, and restored the file (`git checkout --`); the tree
is clean after the batch (`git status --porcelain` empty). `/code/garrytan/gbrain` untouched (master).
