**On a Rust brain in managed mode, a write outside the sync coordinator's scope is now refused, as on Postgres.**

### Fixed
- The Rust store now runs the same check as Postgres's `managed_writer_guard` trigger. On a managed brain, a write must name its source in `gbrain.write_sources`, declare the git protocol for a git-canonical source, and carry the topology flag for a source change. A refused write gets the trigger's message, table, constraint and detail, so callers see the same error on both engines.
- A write that passed a sync drain lease check is refused with `lease_lost` once that lease is gone. A lease check inside a savepoint that rolls back no longer refuses later writes in the same transaction.
- A page saved again with only its origin, dates or chunks changed, a body manifest in another source, an embedding-only update of an older fact, and an owner's tier decision on a take with the default tier now get the same answer as on Postgres.
- PGLite and Postgres brains are not affected.
