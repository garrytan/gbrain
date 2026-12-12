**The background writer's effect pass picks the next effect to claim through a typed engine call. PGLite and Postgres brains send the same SQL as before.**

### Changed
- The effect claim's candidate read is a typed engine call, `selectClaimableEffect`: the oldest effect this host may claim now, locked for the claim's transaction. Postgres and PGLite send the same SQL text as before, byte for byte, from `src/core/engine-sql/persistence-effect-scans.ts`. A host id that is not a uuid is refused the same way Postgres refuses it.
