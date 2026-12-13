## Problem

`gbrain init` returns exit code 0 when a setup migration fails. Automation cannot use the exit code to tell a complete setup from an incomplete setup.

Reproduced on master `1e32a911667f843c13bf292b08332520c7e78e05` and a separate earlier branch with PGLite. Normal fresh `init --pglite --db-only` completes migration `0.53.0` on both trees.

## Reproduction

Use an isolated HOME, not an existing brain:

```bash
mkdir -p /var/tmp/gbrain-init-exit-repro/.gbrain/migrations/pending-host-work.jsonl
HOME=/var/tmp/gbrain-init-exit-repro bun --no-env-file src/cli.ts init --pglite --db-only --no-embedding --non-interactive --json
printf 'exit=%s\n' "$?"
```

The directory deliberately blocks the setup migration's `pending-host-work.jsonl` file write. The JSON reports `first_value.setup_migrations.failed: "migration_failed"` and pending setup migrations. Init still returns 0. The normal successful init control returns 0 with no pending setup migrations.

## Test-first acceptance

1. Add an isolated fresh-init subprocess test with the blocked host-work file fixture.
2. Assert that setup failure remains visible in JSON and stderr.
3. Assert the chosen nonzero exit code for failed setup, while successful init remains exit 0.
4. Prove the test fails before the fix.
5. Keep intentionally deferred host-file work distinct from failed setup.

`finishFirstRun` currently reports the failure without propagating an exit status (`src/commands/init-first-value.ts:132-139`). This is a separate master change. The Rust capability work should not change init exit semantics on its branch.
