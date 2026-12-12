Disk rule (COORD-p7b-disk-99-1, corrected by the coordinator). Supersedes the earlier shared-target rule.

- Do NOT share one CARGO_TARGET_DIR across worktrees: a shared target can run another tree's stale test binary and look green.
- Each worktree uses its own target on the root disk:
    /code/p7b-71b   -> CARGO_TARGET_DIR=/var/tmp/p7b/target-7.1b
    /code/p7b-72    -> CARGO_TARGET_DIR=/var/tmp/p7b/target-7.2
    /code/p7b-7375  -> CARGO_TARGET_DIR=/var/tmp/p7b/target-7.35
    /code/p7b-74    -> CARGO_TARGET_DIR=/var/tmp/p7b/target-7.4
    /code/garrytan/gbrain (lead) -> CARGO_TARGET_DIR=/var/tmp/p7b/target-integ
  Set it explicitly in each cargo command line, e.g.
    flock /var/tmp/p7b/cargo.lock env CARGO_TARGET_DIR=/var/tmp/p7b/target-7.2 CARGO_PROFILE_DEV_DEBUG=line-tables-only CARGO_INCREMENTAL=0 cargo test -p gbrain-store --locked
- Always under `flock /var/tmp/p7b/cargo.lock` (one cargo job at a time).
- Never create rust/target/debug in a worktree. `bun run rust:build` still writes its release addon under <worktree>/rust/target (~0.9 GB); allowed.
- Run `cargo clean --target-dir <your target>` after each gate run and at hand-off. Also when `df -h /var/tmp` passes 85%.
- Any cargo test count you got from /var/tmp/p7b/cargo-target (the old shared folder) must be rerun in your own target: report same count, same commit.
- Check `df -h /code /var/tmp` before any build; stop and report if either is above 80%.
