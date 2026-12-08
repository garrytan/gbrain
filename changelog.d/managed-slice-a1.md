**With the managed-swap switch on, `gbrain engine swap --to rust` now carries a managed brain's managed mode to the Rust store, so the brain is still managed after the swap.**

### Added
- Engine swap of a managed brain (opt-in: `GBRAIN_SWAP_MANAGED=1` or config `engine.swap.managed`, off by default). Before the write fence, the run turns on change tracking for the managed-mode tables (`persistence_brain`, the source bindings, the deletion review holds and the rest) and copies them to the Rust store in batches that a `--resume` continues. Behind the fence it copies only the rows that changed, then checks every table's row count and every changed row's digest against the old engine. The brain's mode record is copied last, after the final reconcile. Any difference refuses the swap with the fence kept, and the old engine keeps authority. A run killed after its pre-copy resumes and finishes on PGLite and Postgres.
- The Rust store names the tables it takes in a managed carry plan. A store whose plan misses a managed-mode table refuses the swap with `managed_storage`.
- `gbrain engine swap --to rust --abort` gives up a run that has not moved authority (planned, checkpointed, fenced or verified): it drops the write fence, removes the carry's change tracking, lifts the fence on the Rust store and sets the run record aside, so the brain keeps its current engine and takes writes. A managed run that refuses behind the fence now names `--abort` as the way out. Run `gbrain engine shadow reseed` before the next swap.
- A managed brain that turns on shared publication while a live source with a local path has no registered owner is now listed in the plan and refused `shared_publication_unadopted` before the fence, instead of stopping behind it.

### Changed
- A managed run that finds the git-canonical sources of the primary and the Rust store differ now refuses before the fence. A run resumed against a re-seeded shadow store starts its pre-copy over. The carry's change tracking is removed before the run is reported finished (a failure keeps the run at its last state and a `--resume` finishes it), and a failback removes it too. A relation the carry copies whole is checked against the store's digest, and the carry reads the changed rows by typed key with row-level security off.
- The `managed_storage` refusal text with the switch off now says the switch is off, instead of saying the swap cannot carry managed mode. An unmanaged brain's swap, plan and output are unchanged, and a fresh or unmanaged Rust store keeps storage format 25.

### Known limits
- The Rust store refuses a jsonb number it cannot hold exactly (`1.50`, `18446744073709551617`) with `carry_json_inexact`. A row that gets one after the pre-copy is first seen behind the fence, where the run refuses and `--abort` is the way out.
- The git-canonical check before the fence reads the primary's own sources; a store copy that differs is found behind the fence.
- A change-tracking trigger that the table owner or a superuser disables and enables again inside one transaction leaves no trace, so the writes made while it was off are not carried. The swap does not defend against a table owner who does this.
- A managed brain swapped to Rust records storage format 26. An older build of gbrain opens it, reads it and writes to it.
