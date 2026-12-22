**Automatic background reconciliation, segmented fence-only authority carry, and recovery hardening for durable fact extraction.**

### Added
- Quiescent background reconciliation in `MinionWorker` (`queue === 'default'` with `facts-absorb` registered) and `PersistenceConsumer` maintenance upkeep so queue wipes recover automatically while respecting shutdown, pause markers, and paused effects.
- Deterministic per-window batch and completion keys for managed segmented multi-window fact extraction alongside atomic segmented `## Facts` fence-only authority carry for `extract_facts`, `forget`, `forget_fact`, `retire_connector_facts`, and `relink_facts`.
- PostgreSQL row-level-security visibility check in `gbrain doctor --only facts_extraction_health` detecting when RLS silently hides `page_extraction_state`, `guest_sources`, or `guest_marks` rows from `SELECT`.
- Dual-engine PGLite and PostgreSQL 16 verification suite (`test/derived-facts-slice-1c.test.ts`) covering segmented confinement, multi-window self-fence convergence, background reconcile quiescence, stranded and dead-job retry guards, resurrection resets, RLS probing, and rolling-upgrade compaction safety.

### Fixed
- Restrict `add_timeline_entry` non-body authority carry to inline pages so segmented pages never carry unconfined authority across timeline mutations.
- Reset stale `covered_*`, `failure_budget_spent`, and held state when a soft-deleted page is resurrected via `put_page`, using the pre-apply locked snapshot with zero extra publication SQL statements.
- Preserve `last_attempted_revision` across non-body writes on held pages so drift discovery skips them while operator retry unholds cleanly and accepts carried non-body revisions.
- Clear uncommitted dispatch markers on `revision_conflict` when no provider batch was submitted, stamp extractable-hash continuity across unmanaged non-body scope changes, and skip held, reconciling, covered, or live-leased pages in automated stranded recovery and dead-absorb retry.
- Guard write-receipt compaction and housekeeping against pre-migration schemas without aborting transactions or adding SQL statements on migrated brains, and surface durable-reconcile errors from facts drain and cycle drain.
- Reconcile Cut C post-crash retries against committed or in-progress managed facts completion receipts with same-owner retry takeover, and discover segmented per-window batches in doctor refusal inspection.
- Hash page derivation-privacy and reader-list frontmatter into `computeFactsPolicyHash` with carried-origin visibility enforcement in managed facts preparation, clear segmented dispatch markers on mid-window deferral and `revision_conflict` retries, and allow live-revision held-row retries after carried non-body writes.
