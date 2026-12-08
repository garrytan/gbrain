**The Rust store can now take a managed brain's managed-mode tables during an engine swap. Nothing calls it yet, so no command changes in this release.**

### Added
- Rust store calls for a managed engine swap. They copy the managed-mode tables (`persistence_brain`, the source bindings, the deletion review holds and the rest) from the old engine in batches, store a digest per row, delete or clear rows that changed, and report each table's row count and digest. The finish step rebuilds what derives from the carried rows, checks them, adopts the brain's identity and raises the Rust store's write fence in the same write. A second finish returns the same answer. The engine swap code that calls these steps comes in a later change.
- The Rust store refuses a jsonb number that it cannot hold exactly (`1.50`, `18446744073709551617`) with `carry_json_inexact`, and a seed timestamp text that is not ASCII now reads as no timestamp instead of risking a crash.

### Changed
- The store crate boundary check now allows one more pair in the planned direction: `persistence` -> `seed` (ops -> sync), which the managed carry needs to read seed rows. Two pairs that no code uses any more (`generations` -> `seed` and `link_queries` -> `seed`) leave the list, so the frozen set goes from 685 pairs to 684.
- A fresh or unmanaged Rust store is unchanged and keeps storage format 25.

### Limits
- Native carry refuses publication-enabled managed state before changing identity or raising its fence. Native restore refuses carried authority and notifier execution state without changing either. No managed-swap caller or abort command ships in this cut.
- Managed shared-skill activation on Rust waits for its raw-SQL steps to be ported. Native managed publication requires fresh current-owner registration; host-ID equality is not authentication.
- Final validation checks checkpoint parents without retaining all request/effect payloads. Native effect allocation refuses the signed sequence ceiling, and recovery JSON null and missing required request columns refuse atomically.
