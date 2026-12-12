---
kind: fix
---
On a Rust brain, a page written without a content hash now gets the same hash PGLite and Postgres give it. The hash is computed before the text reaches the Rust store, over the text as JavaScript holds it, so two pages that differ only in a lone surrogate half no longer hash alike. For every other page the hash is unchanged. A page whose text holds a lone surrogate half and that was purged on a Rust brain before this change is recorded under the old hash, so writing the same text again is no longer matched by that purge record. The Rust engine is optional and opt-in, and no such page is known to exist.
