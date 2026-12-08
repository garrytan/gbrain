---
kind: fix
---
With the optional Rust store engine, a page purge no longer reads every page body row of the brain at each step, so purges on large brains finish faster and use less memory. To do this the Rust store keeps a new lookup, so its store format moves to 25 (a Rust shadow store moves to 26). Upgrading needs nothing: the first writable open by this build adds the lookup in one transaction. After this build opens a Rust brain or a shadow store, an older gbrain build refuses to open it (format 25, seeded 26); roll back by restoring a backup or reseeding the shadow. This change does nothing to a brain on PGLite or Postgres.
