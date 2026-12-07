**With the managed-swap switch on, `gbrain engine swap --to rust` now carries a managed brain's managed mode to the Rust store, so the brain is still managed after the swap.**

### Added
- Engine swap of a managed brain (opt-in: `GBRAIN_SWAP_MANAGED=1` or config `engine.swap.managed`, off by default). Before the write fence, the run turns on change tracking for the managed-mode tables (`persistence_brain`, the source bindings, the deletion review holds and the rest) and copies them to the Rust store in batches that a `--resume` continues. Behind the fence it copies only the rows that changed, then checks every table's row count and every changed row's digest against the old engine. The brain's mode record is copied last, after the final reconcile. Any difference refuses the swap with the fence kept, and the old engine keeps authority. A run killed after its pre-copy resumes and finishes on PGLite and Postgres.
- The Rust store names the tables it takes in a managed carry plan. A store whose plan misses a managed-mode table refuses the swap with `managed_storage`.

### Changed
- The `managed_storage` refusal text with the switch off now says the switch is off, instead of saying the swap cannot carry managed mode. An unmanaged brain's swap, plan and output are unchanged, and a fresh or unmanaged Rust store keeps storage format 25.

### Known limits
- A change-tracking trigger that the table owner or a superuser disables and enables again inside one transaction leaves no trace, so the writes made while it was off are not carried. The swap does not defend against a table owner who does this.
- A managed brain swapped to Rust records storage format 26. An older build of gbrain opens it, reads it and writes to it.
