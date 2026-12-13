## URGENT, outside this plan

None.

## Implementation plan
Use the source list for IDs only. Read incarnation, local_path and archived state together from readSourceState; test recreation, disappearance and failed reads before success checkpoints. Keep recall support limited to listSlotRows and representable caller visibility; test a sibling world-only refusal, explicit empty scope, grant widening and lineage. No new Rust member is needed.

1. test/init Rust subprocess regression: targeted apply-migrations 0.53.0 must complete with real source incarnation and no host work; fresh init records it complete once prior queue-owned migration is present. On carry alone preserve and report the earlier queue stop. Test-first typed fallback in src/core/shared-skills/migration.ts using listAllSources plus readSourceState for incarnation and active state; keep the SQL arm unchanged. Add parity coverage for sorted active sources, archived exclusions, empty sources and content-bearing sources requiring export. Never claim a policy read failure completed cleanly.
2. Test-first MCP recall listSlotRows world-floor facts read in src/core/rust-engine/store-members/pool-pairs.ts, with CLI/MCP readable-output parity, private/caller/source fences and lineage refusal as appropriate. Keep unsupported cases loud.
3. Exact-field comparisons for MCP get, CLI remember, CLI recall: only generated IDs and timestamps. Add tests for any other mismatch.
4. Read-only map of guarded retrieval writes on the existing probe. Port only carry-owned typed members with failing tests first; no guard lift and no PR11505 changes or copied fix.
5. Inspect embed sweep. If its typed fix exceeds about 30 lines, add a functional named-limit row in rust/README.md instead.
6. Run each changed test by name on PGLite+Rust, PG17+Rust and PG16+Rust. One light review round, at most two overall. One full verify/census on final carry head when instructed by the existing handoff. Record exact losses. No merge.

