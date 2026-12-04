**Move internal working artifacts out of `docs/`, archive the 926 KB `TODOS.md` backlog, and add a one-screen `docs/README.md` map.**

### Changed
- Moved 1,210 internal working-artifact files (about 253,000 text lines and one archive) from `docs/eval/`, `docs/designs/`, `docs/research/`, `docs/test-audit/`, `docs/fix-wave-notes/`, `docs/plans/`, `docs/superpowers/`, `docs/incidents/`, `docs/issues/`, `docs/proposals/`, and `docs/v0.38-smoke-test-report.md` into `internal/docs/` while leaving only the three CI-pinned or error-registry-pinned files (`docs/test-audit/2026-10-04/expected-deltas.tsv`, `docs/designs/BELIEF_LEDGER.md`, and `docs/designs/GIT_CANONICAL_MEMORY.md`) in place for follow-up waves.
- Added an internal-artifact exclusion guard in `scripts/build-llms.ts` so `llms.txt` and `llms-full.txt` never include moved internal artifacts, updated doc cross-links and repo guards to point at `internal/docs/`, and indexed `docs/README.md` in `llms.txt`.
- Archived the 10,190-line (926 KB) historical `TODOS.md` backlog to `internal/archive/TODOS.md` and replaced root `TODOS.md` with a short pointer retaining only the two CI-pinned active items.
- Added `docs/README.md` as a one-screen documentation map with reading orders for new users, agent and MCP setup, operators, and contributors.
