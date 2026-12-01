**On a Rust brain in managed mode, a fact saved before trust tiers existed can be written back without a change again, as on Postgres.**

### Fixed
- A fact stored before trust tiers existed has an empty tier, and the store writes it back with the tier `unknown`. The managed write guard compared the two as different and refused the write as outside the sync coordinator's scope. The guard now reads an empty tier as `unknown` on both the old and the new row, the same tier the store reads it as and the Postgres column default.
- Only the empty tier changes. A real tier change, a content change and any other tier text are still compared as stored, so a write that changes a tier is still refused outside the coordinator's scope.
- PGLite and Postgres brains are not affected.
