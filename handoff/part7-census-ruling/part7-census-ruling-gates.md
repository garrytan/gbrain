# Part 7 census ruling — final local gate report

## Status

**PARTIAL.** Final SHA `a0cc36747adedf18b1dcbd53c203316684a0835e` was tested in an isolated detached worktree. Rotation ended before the complete local test and parity matrix could finish. No production, dependency-manifest, test, fixture, or Part 6 held-fence source changes were made by gate execution.

## Scope and hold

- Part 6 capability/RLS inventory remains **HELD_NOT_RERUN**.
- No held Part 6 test file was edited or explicitly filtered. Ordinary test discovery was left natural; the full unit/serial/slow lanes were interrupted before completion.

## Environment

- Used only disposable PostgreSQL 16 with pgvector and a transaction-mode PgBouncer.
- The isolated database was verified with `en_US.utf8`, `vector`, and `pg_trgm` before focused E2E.
- The detached final-SHA worktree, containers, and network were removed after evidence preservation. No final-gate process remains.
- Raw local logs remain under `/var/tmp/gbrain-part7-withdrawals-gates/a0cc36747adedf18b1dcbd53c203316684a0835e/` for main archival.

## Local gate results

| Gate | Result | Evidence / detail |
|---|---:|---|
| Service preflight | Initial exit 1, repaired | Initial extension creation was rolled back when an unsupported `SHOW lc_collate` shared its transaction. Recreated `vector` and `pg_trgm` only in the disposable DB; direct and PgBouncer readiness then verified. |
| `bun run test` | Interrupted, exit 143 after 126s | Intentionally stopped for the rotation window. Log contains only `error: script "test" exited with code 143`; no assertion verdict. |
| `bun run test:serial` | Interrupted, exit 143 after 1,195s | Intentionally stopped for the rotation window. Log ends `Terminated` and `error: script "test:serial" exited with code 143`; no assertion verdict. |
| `bun run test:slow` | Interrupted, exit 143 after 40s | Intentionally stopped for the rotation window; no assertion verdict. |
| `bun run rust:build` | Passed, exit 0 in 284s | Native addon built successfully. |
| Required-addon negative proof | Environment-invalid, runner exit 70 | The test reached the database URL guard before addon loading because this isolated command omitted `GBRAIN_TEST_ALLOW_DATABASE_URL=1`. This does not establish an addon-guard product failure. |
| Ordinary Rust parity | 21 attempted: 19 completed exit 1, 2 interrupted exit 143 | Every completed file first ran its Rust/PGLite comparison, then failed the common missing-row check in `test/engine-parity/rust-tally.tsv`. Example `access-flag`: `1 equal to PGLite`, then missing tally row. Fixtures were not regenerated. |
| Managed Rust parity / extra Rust parity | Not run | Broad parity loop stopped after the repeated common tally-fixture blocker. |
| Focused backend-matrix E2E | Passed | `test/e2e/engine-sql-prepare-parity.test.ts`: direct PostgreSQL 4 passed/0 failed; PgBouncer 4 passed/0 failed. Counts matched and were nonzero. |
| Full E2E matrix | Not run | Rotation window consumed by the interrupted broad lanes and Rust investigation. |

## Every-cut checks supplied by main

All cuts 7.1–7.5 passed standalone typecheck. Each cut’s verify run reported **88 pass, 22 fail, 1 skip** after standalone typecheck. Exact named non-pass results are retained in `/var/tmp/p7-ruling-{71..75}-verify-details/outcomes.tsv` and are not classified or fixed in this rotation.

The shared non-pass verify inventory for each cut is:

- Fail: `check:orphan-modules`, `check:error-codes`, `check:rust-engine-status`, `check:postgres-lanes`, `check:source-config-leak`, `check:doc-history`, `check:docs-repo-paths`, `check:openclaw-plugin`, `check:module-size`, `check:function-size`, `check:silent-read-catches`, `check:engine-raw-sql-ratchet`, `check:engine-kind-branches`, `check:core-world-reads`, `check:derived-census`, `check:page-body-readers`, `check:chunk-visibility`, `check:engine-sql-dynamic`, `check:pglite-fresh-schema`, `check:structural-manifest`, `check:regen-all`, `check:guard-self-test`.
- Skip: `check:moved-skills`.

## Preserved handoff evidence

Existing local commits on `vorflux/part7-handoff` contain redacted runner instructions and captured gate logs:

- `13c74e47cdfddd70411500319d8c2685e0f9d069`
- `09ee3fe023ddff73aa9def3c73147468ff6af9db`

Connection strings and credentials were redacted from those committed logs. This report refresh makes no handoff-branch changes.
