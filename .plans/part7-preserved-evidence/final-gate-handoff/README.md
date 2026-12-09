# Final local-gate handoff

Tested commit: `a0cc36747adedf18b1dcbd53c203316684a0835e`.

This directory contains the sanitized final-gate runner and every captured local runner log. Connection strings and credentials have been redacted. Run only against newly provisioned, disposable test services:

`GBRAIN_GATE_REPO=<detached final-SHA worktree> GBRAIN_GATE_DATABASE_URL=<isolated PostgreSQL URL> GBRAIN_GATE_PGBOUNCER_E2E_URL=<isolated PgBouncer URL ending prepare=false> bash .plans/part7-preserved-evidence/final-gate-handoff/run-final-gates.sh a0cc36747adedf18b1dcbd53c203316684a0835e`

The runner deliberately omits typecheck and verify because main owns every-cut validation. Do not regenerate Rust tally fixtures or modify product/test code from this handoff.

## Captured outcomes

- Test, serial, and slow lanes were intentionally stopped by rotation scheduling and each returned 143; they are incomplete, not assertion-pass results.
- Rust build passed.
- Required-addon negative proof reached the database URL guard before the expected addon guard because the runner omitted `GBRAIN_TEST_ALLOW_DATABASE_URL=1` for that isolated command. This is a runner-environment evidence failure, not a product conclusion.
- First 20 ordinary Rust parity files executed their Rust comparisons, then failed the common missing-row contract in `test/engine-parity/rust-tally.tsv`. Fixtures were not regenerated.
- Focused E2E `engine-sql-prepare-parity.test.ts` passed direct PostgreSQL and transaction-mode PgBouncer, four tests on each backend.
- Main's every-cut typechecks passed. Verify reported 88 pass, 22 fail, 1 skip per cut after standalone typecheck; consult main's outcome TSVs for the named checks.
