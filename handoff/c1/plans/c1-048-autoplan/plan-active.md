<!-- /autoplan restore point: "/code/.plans/c1-048-autoplan/restore.md" -->
# C1 remaining typed boundaries

## ELI5
A new Rust brain can store notes and embeddings, but some setup and read operations still ask for SQL. We will replace only those reads that the existing typed engine can answer exactly. PGLite and Postgres will keep their original SQL text. A fresh empty database-only brain needs no shared-skill repository work. Its setup migration must record its real source incarnation and finish. MCP recall must return the same readable facts as CLI recall without exposing private facts. Output comparison will mask only generated IDs and timestamps. Search guards stay in place until the separate search PR lands. Journal and queue keep their assigned work. Every fix gets a failing test first, followed by named tests on all three arms.

## Before → after
Fresh Rust migration 0.53.0 currently refuses executeRaw/raw_sql at shared-skills/migration.ts:110. An empty database-only brain will complete its inventory using typed source reads with the real incarnation. MCP recall's listSlotRows world-floor refusal will gain an equivalent typed facts policy only where tested. Comparisons will identify exact JSON paths instead of broad regex masks.

## Why it matters
The approved C1 goal requires real fresh init, import with embeddings, search, query, get, remember and recall across CLI and MCP. This work removes the carry-owned stops without lifting safety guards or absorbing another lane.

## What caused this work
The accepted evidence-only stack fd8d01899e exposed remaining SQL reads. EMBER-c1-048 sets the implementation order and explicitly authorizes test-first typed fixes. Fresh PGLite init succeeds on carry bbda503ef3 and master 1e32a91166. Both also return exit 0 on a deliberately failed setup migration, so issue 11697 owns exit semantics; carry does not change them. Carry alone additionally stops at queue-owned migration 0.11.0 jobs smoke; do not copy or merge queue work.

## Big decisions
No unresolved product choice. Preserve raw SQL statement bytes and all source/privacy boundaries. Do not modify Rust source. Stop for a decision before about 5K source lines or if migration 0.53.0 requires shared-skills host work a database-only brain cannot do. No PR, merge, rebase, reset, amend, stash or force push. The evidence-only stack remains unchanged.

## Implementation plan
Use the source list for IDs only. Read incarnation, local_path and archived state together from readSourceState; test recreation, disappearance and failed reads before success checkpoints. Keep recall support limited to listSlotRows and representable caller visibility; test a sibling world-only refusal, explicit empty scope, grant widening and lineage. No new Rust member is needed.

1. test/init Rust subprocess regression: targeted apply-migrations 0.53.0 must complete with real source incarnation and no host work; fresh init records it complete once prior queue-owned migration is present. On carry alone preserve and report the earlier queue stop. Test-first typed fallback in src/core/shared-skills/migration.ts using listAllSources plus readSourceState for incarnation and active state; keep the SQL arm unchanged. Add parity coverage for sorted active sources, archived exclusions, empty sources and content-bearing sources requiring export. Never claim a policy read failure completed cleanly.
2. Test-first MCP recall listSlotRows world-floor facts read in src/core/rust-engine/store-members/pool-pairs.ts, with CLI/MCP readable-output parity, private/caller/source fences and lineage refusal as appropriate. Keep unsupported cases loud.
3. Exact-field comparisons for MCP get, CLI remember, CLI recall: only generated IDs and timestamps. Add tests for any other mismatch.
4. Read-only map of guarded retrieval writes on the existing probe. Port only carry-owned typed members with failing tests first; no guard lift and no PR11505 changes or copied fix.
5. Inspect embed sweep. If its typed fix exceeds about 30 lines, add a functional named-limit row in rust/README.md instead.
6. Run each changed test by name on PGLite+Rust, PG17+Rust and PG16+Rust. One light review round, at most two overall. One full verify/census on final carry head when instructed by the existing handoff. Record exact losses. No merge.

## Review record
Pending one bounded engineering review. Implementation order and ownership are explicit in EMBER-c1-048, not a new product proposal.

## Owner's words
- EMBER-c1-048: "Carry order (this replaces your A): 1. Fresh-init 0.53.0 first. First compare: run fresh init --pglite --db-only on carry and on master."
- EMBER-c1-048: "The fix is to make 0.53.0 succeed on Rust: test first (a fresh init --rust records 0.53.0 complete), then the typed fix. Also file a test-first master issue for the silent exit 0. Reference it only."
- EMBER-c1-048: "MCP recall: the listSlotRows facts read, test-first. MCP recall must match CLI recall, which already passes on Rust."
- EMBER-c1-048: "Mask only generated ids and timestamps. Any other difference is a finding with a test."
- EMBER-c1-048: "Port those typed members on carry, test-first, with no guard lift."
- EMBER-c1-048: "Embed sweep (executeRaw): it is not a C1 verb, because import embeds. Make it a README named-limit row unless the fix is about 30 lines or fewer."
