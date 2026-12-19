**Classify live, abandoned, and unknown-liveness worktree refreshes in doctor and write-refusal diagnostics.**

### Fixed
- Report all active worktree refreshes in `gbrain doctor --json` (`worktree_refresh_stuck`) instead of hiding refreshes younger than 15 minutes, classifying live active or slow refreshes (wait and inspect only, never prescribing `--resume`), provably abandoned refreshes on the owner host (dead holder with free lock, structured `--resume` fix), `recovery_required` refreshes, and unknown-liveness remote refreshes without inferring abandonment from age alone.
- Enrich `worktree_refreshing` write refusals outside database transactions with non-blocking owner-host lock liveness so `gbrain remember` and page writes distinguish live refreshes, orphaned refreshes, and unknown-liveness refreshes while preserving retryable refusal contracts and default-off `persistence.refresh_barrier`.
- Add dual-engine PGLite and PostgreSQL regression tests covering slow live refreshes, abandoned refreshes, `ON_MAIN_NOT_INDEXED` catch-up windows, and single searchable fact verification across `query`, `search`, `entity`, and `recall`.
