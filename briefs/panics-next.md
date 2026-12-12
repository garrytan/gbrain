# store-panics next step (decided 02:06 UTC Dec 12)
- Option B: fresh /ship run id ship-panics-3 after abandoning ship-panics-2 (allowed from 02:58 UTC). No owner docs exception (do not record one in the owner's name).
- Keep the hand-checked changelog note; new run's docs audit must read it.
- Title (truthful; old panic was caught by napi as internal_error): "A Rust brain reports a damaged page record as a typed store error during link walks".
- Start only when a worker slot frees (max 2 workers).
