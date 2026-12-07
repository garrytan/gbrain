**Three test files no longer fail on hosts with an older Git, a bun under /usr/bin, or a long temp directory path.**

### Tests
- `test/effect-git-secret-gate.test.ts`: the fake Git now answers `maintenance --detach` itself instead of passing it to the real Git, which refuses that flag before Git 2.47. The test still fails if the product stops sending `--detach`.
- `test/setup-codex-bare-path.test.ts`: when the host has `bun` in `/usr/bin` or `/bin`, the "bare system PATH" is a temporary directory that links every system tool except `bun` and `bunx`, each once (`/bin` is often a link to `/usr/bin`). CI, which has no system bun, uses `/usr/bin:/bin` as before.
- Doctor JSON goldens: the receipt-storage byte count (`used_bytes`, "holds N reserved bytes") depends on the temp-home path length, so the golden normalizer now masks it. The check's own tests still pin how the bytes are counted.
- `TODOS.md` lists the open bug "A held sync lock reaches agents as internal_error" again (it moved to the archive while its skipped pin test in `test/persistence-crash-robot.test.ts` still fails), and the test's comment points at it.
