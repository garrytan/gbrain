# EMBER-c1-057 scratch merge doctor evidence

- Actual carry commit: `5d22070b2d95363e265f9ddc0301d8397338b8bb`
- Queue remote ref: `origin/vorflux/c1-queue`
- Verified queue commit: `3410366f7996ac5baae4ac65efe28f339350de82`
- Scratch merge: clean, uncommitted, detached worktree `/code/c1-057-combined`
- Combined tree SHA: `4919d1e9c2f0a69b3c8f952df58e545b600ede75`
- Intended merge parents: `5d22070b2d95363e265f9ddc0301d8397338b8bb` and `3410366f7996ac5baae4ac65efe28f339350de82`
- Full queue diff inspected before merge/execution: `/code/.generated_artifacts/c1-057-queue-vs-carry.diff` (1,809,206 bytes, SHA-256 `ab7eb1c699719058b6fdbba07da623348a4448cf80217f56caa918e6a7c5144c`).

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

## Final-head verification attempt

The later final head `a406a0de4698899103a2c807de9a94d63c86dcac` changes no migration-sensitive paths from the earlier carry head. Its authorized scratch-only merge with the same queue commit `3410366f7996ac5baae4ac65efe28f339350de82` stopped on one unresolved conflict in `plugins/gbrain-context-engine/index.js`. No merge tree was created, no doctor command ran, and no conflict resolution was attempted. Preserved conflict evidence: `/var/tmp/c1/057/final-combined/{merge.stdout,merge.stderr,merge-conflicts.txt,unmerged-index.txt,plugin-conflict.diff}`.

## Final canonical scratch merge result

- Final parent: `a406a0de4698899103a2c807de9a94d63c86dcac`
- Queue parent: `3410366f7996ac5baae4ac65efe28f339350de82`
- Canonically resolved combined tree SHA: `0ef9be06cd8980d1f29503bf31b0da600192eda1`
- The sole conflict was `plugins/gbrain-context-engine/index.js`. The official `bun scripts/generate-openclaw-context-engine-plugin.ts` generator wrote it; it had no conflict markers and reproduced byte-identically on a second run. Only that generated file was staged to resolve its conflict; no hand edit or ours/theirs checkout was used.
- Fresh isolated Rust init succeeded with five setup migrations applied and none pending. The single normal `doctor --json` run exited 0 with 315 checks, overall `warnings`, and zero `minions_migration` rows.
- Raw final run: `/var/tmp/c1/057/final-combined-canonical/{rust-init.stdout,rust-init.stderr,rust-doctor.stdout,rust-doctor.stderr,summary.json,doctor-result.json}`.

## Later final-head scope verification

Final head `48a7dbe469cdd75a59d419cc164e5a1d087e9e78` differs from `a406a0de4698899103a2c807de9a94d63c86dcac` only in three TypeScript test files. All non-test production paths are byte-identical between those commits. Therefore no new scratch merge or doctor run was required: the verified combined proof remains exactly tree `0ef9be06cd8980d1f29503bf31b0da600192eda1`, with parents `a406a0de4698899103a2c807de9a94d63c86dcac` and `3410366f7996ac5baae4ac65efe28f339350de82`.

## Final final-head scope verification

Final head `af36671a241ebe757cf3afe9bccc9a7433e19f83` remains production-byte-identical to `a406a0de4698899103a2c807de9a94d63c86dcac`; its delta is test-only. No new scratch merge or doctor execution was required. The canonical combined proof remains pinned to parents `a406a0de4698899103a2c807de9a94d63c86dcac` and `3410366f7996ac5baae4ac65efe28f339350de82`, tree `0ef9be06cd8980d1f29503bf31b0da600192eda1`.
