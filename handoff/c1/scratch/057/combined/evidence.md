# EMBER-c1-057 scratch merge doctor evidence

- Actual carry commit: `5d22070b2d95363e265f9ddc0301d8397338b8bb`
- Queue remote ref: `origin/vorflux/c1-queue`
- Verified queue commit: `3410366f7996ac5baae4ac65efe28f339350de82`
- Scratch merge: clean, uncommitted, detached worktree `/code/c1-057-combined`
- Combined tree SHA: `4919d1e9c2f0a69b3c8f952df58e545b600ede75`
- Intended merge parents: `5d22070b2d95363e265f9ddc0301d8397338b8bb` and `3410366f7996ac5baae4ac65efe28f339350de82`
- Full queue diff inspected before merge/execution: `/var/tmp/c1/057/combined/queue-vs-carry.diff` (1,809,206 bytes, SHA-256 `ab7eb1c699719058b6fdbba07da623348a4448cf80217f56caa918e6a7c5144c`).

## Isolated fresh Rust comparison

Both arms used fresh HOME directories, `TMPDIR=/var/tmp`, `GBRAIN_RUST_ENGINE_ADDON=/var/tmp/addons/c1-merge-dfa5.node`, no owner-brain/provider credentials, then `init --rust --no-embedding --non-interactive --json` followed by normal `doctor --json`.

| Tree | Init | Normal doctor | `minions_migration` |
|---|---:|---:|---|
| actual carry | 0; reports `migration_failed`, four pending setup migrations | 1 | `fail`: `MINIONS HALF-INSTALLED (partial migration: 0.11.0). Run: gbrain apply-migrations --yes` |
| combined scratch | 0; all five setup migrations applied, none pending | 0 | absent from full report, which is expected when there is no finding |

Supplemental `doctor --only minions_migration --json` on the completed combined fresh brain exited 0 and returned one `ok` check: `No finding: this check does not apply to this brain right now.`

## Preserved evidence

- Combined normal run: `/var/tmp/c1/057/combined/{rust-init.stdout,rust-init.stderr,rust-doctor.stdout,rust-doctor.stderr,summary.json}`
- Actual-carry normal run: `/var/tmp/c1/057/carry/{raw/rust-init.stdout,raw/rust-init.stderr,raw/rust-doctor.stdout,raw/rust-doctor.stderr,summary.json}`
- Supplemental target run: `/var/tmp/c1/057/combined-only/{raw/stdout,raw/stderr,runner.stdout}`
