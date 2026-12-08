**A slot history on a Rust-engine brain now ends a stint at a later unslotted report of a move, the way PGLite and Postgres do.**

### Fixed
- The read that finds an unslotted conversation fact reporting a move, a job change or a similar transition is now a typed engine member, `readUnslottedTransitionRows`, on all three engines. PGLite and Postgres send the same statement as before; the Rust engine answers it from its own store.
- On a Rust brain, slot ends and slot history used to skip this read, so a stint ended at a later slotted fact instead of at the unslotted report. They now end where PGLite and Postgres end them, and the known difference for this case is removed.
