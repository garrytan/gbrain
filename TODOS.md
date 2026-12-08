# TODOS

Active work is tracked in [GitHub Issues](https://github.com/garrytan/gbrain/issues). The historical 10,190-line backlog moved to [`internal/archive/TODOS.md`](internal/archive/TODOS.md).

## CI-pinned active items

The two entries below stay here because automated CI guards validate them at the repo root (`.github/nightly-known-red.tsv` via `.github/workflows/nightly-watch.yml`, and `scripts/scale/watchdog.ts`).

- [ ] **P2 — Refresh diverged-publish child waits 0 s for the push lock (#8975).** **What:** a refresh whose checkout diverged publishes through a child that runs `commit-push` with `GBRAIN_PUBLISH_LOCK_WAIT_SECONDS=0` (`publishInChild` in `worktree-refresh.ts`), so a refresh tick racing another committer refuses `push_unconfirmed` instead of waiting its turn. The busy-agent soak cell's mode (h) shows it as an informational red, parked by its `.github/nightly-known-red.tsv` row. **Fix:** give the child the normal push-lock wait, then delete the known-red row. **Effort:** S. **Priority:** P2.
- [ ] **P2 — PGLite bulk-embedding cost at 20k+ chunks.** **What:** per-batch `vectors` time grows from 2.1 s to 6.3 s across 40 batches of 500 pages on PGLite (173 s total vs 56 s on Postgres); tracked by `scripts/scale/watchdog.ts` (X5). **Fix:** monitor the 50k promotion runs and profile `gbrain embed` if batch times keep climbing. **Effort:** M. **Priority:** P2.

## Served remote read follow-ups (filed 2026-12-01, lane L3b)

- [ ] **P2 — listVersionReasonWriters: add a version-to-page member (SQL + Rust parity).** **What:** a remote caller gets no writer for a replaced page version (src/core/rust-engine/served/remote-arg-scope.ts:612), on purpose, because no member maps a version id to its page or source. Named difference in internal/docs/research/served-remote-proof-overrides.tsv; test/engine-parity/served-remote-page-versions.test.ts pins it. **Fix:** add the version-to-page member with SQL and Rust parity, answer the writers of the versions the caller may read, then drop the difference row. On the Dec 9 hardening list. **Owner:** L3. **Effort:** S.
- [ ] **P2 — readOwnerOnlySourceConfig: no fix planned.** **What:** a remote caller reads only the owner-only mark of a source config (src/core/rust-engine/served/remote-arg-scope.ts:562), on purpose: source config is host configuration, and the only product caller (access/owner-only.ts sourceIsOwnerOnly) reads only isOwnerOnlySourceConfig, so product output is identical. The difference row in internal/docs/research/served-remote-proof-overrides.tsv stays as the proof; test/engine-parity/served-remote-sources.test.ts pins it. **Owner:** L3.

## Agent output control-character follow-ups (filed 2026-11-28)

- [ ] **P3 — c0-c1-legacy-error-text (owner: lane LM): C0 and C1 control characters in legacy error message and suggestion text.** **What:** `bidiInert` (src/core/agent-output.ts) escapes only bidi controls in an error envelope's `message`, `suggestion` and `why`, while `inertText` escapes the full C0, DEL, C1 and bidi set (`CONTROL_RE`). So a raw C0, DEL or C1 character in an `OperationError` message, suggestion or why reaches the CLI's `Error [code]:`, `Fix:` and `Why:` lines unescaped. Filed from lane LM slices 6-8. **Next:** audit the producers of those fields; then either widen `bidiInert` to the `CONTROL_RE` set for those fields (with a fail-first test that sends a C0, a DEL and a C1 character through each line) or sanitize at each producer. **Effort:** S. **Priority:** P3.
## Open bugs pinned by a skipped test

Each entry below names a `test.skip` that fails today and passes once the bug is fixed; un-skip that test in the fix.

- [ ] **P1 — A held sync lock reaches agents as internal_error.** **What:** while a source's sync lock is held (for example by an owner that died mid connector run, until its TTL lapses), a connector run (`LockUnavailableError`) and a sync (`SyncLockBusyError`) reach MCP callers as `internal_error` ("server-side failure, report it"), so the agent reports a bug instead of waiting and retrying. Pinned by the skipped test "a held sync lock reaches agents as the retryable sync_in_progress code" in `test/persistence-crash-robot.test.ts`, which still fails (`internal_error`, not `sync_in_progress`). History: `internal/archive/TODOS.md`. **Fix:** map both errors to the registered `sync_in_progress` (retryable) with the holder, its age and the retry-after in `why`/`fix`, then drop the crash robot's `KNOWN_DEFERRALS` entry and un-skip the test. **Effort:** S. **Priority:** P1.
