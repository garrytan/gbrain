# Actual Rust embed --stale: first raw boundary

## TL;DR

Actual isolated `embed --stale --yes --json` exits 1 on its first `executeRaw`: `src/core/embedding-readiness.ts:14`, inside `countArchivedEmbeddingWork`, called unconditionally from `src/commands/embed.ts:1722` / `:1728`. This is not a missing-provider or stale-data failure. A complete semantics-preserving fix does not fit approximately 30 lines using existing BrainEngine typed members. Native Rust methods already exist, but several lack the TypeScript engine contract/adapters and the callers still issue SQL. No Rust change is established as necessary.

## Reproduction and scope

- Repository `/code/garrytan/gbrain`, branch `vorflux/c1-carry`; recorded HEAD `4e06364da3b5a676caeb17752bf3b9cf81fb6060`.
- Created one fresh Rust brain entirely under `/var/tmp/c1/embed-first-boundary/fresh-rust-home` with `env -i`, explicitly isolated HOME, no env-file loading, existing development addon and deterministic local-only OpenAI-compatible endpoint.
- `init --rust --non-interactive --json --embedding-model openai:text-embedding-3-small --embedding-dimensions 1536 --skip-embed-check`: exit 0, with the existing fresh-setup migration failure warning.
- `import <scratch input root> --fresh --allow-noncanonical-root --json`: exit 0; imported 3 pages / 3 chunks, zero errors.
- Actual `embed --stale --yes --json`: exit 1, `engine_capability_missing`, needs `raw_sql`.
- Independent typed reads afterwards: 1 source, 0 archived sources, 3 sealed pages, 3 vectors of width 1536, matching identity, 0 stale chunks.
- The trace preload wraps RustEngine's existing `executeRaw` / `executeRawDirect` and forwards the identical arguments to the original implementation. It does not replace results, bypass capability checks or change SQL.
- No owner brain was accessed. No repository files were written by this investigation. Captured diff-before/diff-after are byte-identical (SHA-256 `f91c32278f7f3082977f8c74effbebbb6efde304411b7f11c0c73c283009f7ba`). Repository state did change concurrently before that captured interval; existing edits were left alone.

## Exact observed call chain

```
RustEngine.executeRaw [preload wrapper forwards original call]
  countArchivedEmbeddingWork (src/core/embedding-readiness.ts:14:30)
  reportArchived (src/commands/embed.ts:1722:27)
  embedAllStale (src/commands/embed.ts:1728:9)
  embedAll (src/commands/embed.ts:1340:18)
  withChunkStatisticsRefresh (src/core/search/projection-statistics.ts:170:21)
  src/commands/embed.ts:741:15
```

The live stale path calls `reportArchived()` before projection readiness, before `countChunklessPagesWithContent`, and before the `countStaleChunks` zero-work shortcut (`embed.ts:1868+`). Even a healthy empty-backlog brain therefore fails. The invalid assumption is that the outer command's `checkCapability(engine, 'chunks')` suffices although this helper unconditionally needs `raw_sql`.

First raw parameters: `[null,"openai:text-embedding-3-small:1536",false,false]`.

Exact SQL bytes are preserved, without a trailing newline, in `embed-raw-001.sql`: 858 bytes; SHA-256 `44a4a1de505a2723fe290626b20579d1fe7581323da765c305ee3669fb7a5c40`.

```sql
SELECT count(*)::int AS n FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE s.archived AND p.deleted_at IS NULL
      AND NOT (COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
      AND ($1::text IS NULL OR p.source_id=$1)
      AND (($4::boolean AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision)
        OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND (c."embedding" IS NULL
          OR c.embedded_text_hash <> md5(c.chunk_text)
          OR ($2::text IS NOT NULL AND (p.embedding_signature <> $2 OR ($3::boolean AND p.embedding_signature IS NULL)))))
        OR ((p.compiled_truth <> '' OR p.timeline <> '' OR (p.body_storage = 'segmented' AND p.body_bytes > 0)) AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'quarantine')
          AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id)))
```

## Hypotheses evaluated

1. **A shared migration produces the embed error — rejected as first embed cause.** Init separately warns about migration failure and embed prints a migrations-pending notice, but actual embed's first raw stack is directly in its archived-work preflight, not migrations.
2. **Wrong vector width / unavailable embedding provider — rejected.** Local import succeeded; typed reads confirm the configured 1536-wide model identity and every stored vector's 1536 width. The failure occurs before embedding work despite zero stale chunks.
3. **An earlier image/catalog/statistics call is first — rejected for this invocation.** Global raw interception observed only one embed raw attempt, with the archived-work stack. The `withChunkStatisticsRefresh` frame is the drain wrapper, not a statistics SQL call; its post-drain refresh is never reached.
4. **Unconditional SQL archived-work count hits unsupported raw_sql — accepted.** The actual runtime trace plus preserved SQL/parameters establishes the exact statement and caller. Archived source count is zero, so the failure is command orchestration, not archived rows requiring restoration.
5. **Rust lacks the archived/projection/drift native operations — rejected.** On the same loaded addon, `countArchivedEmbeddingWork`, `countEmbedPendingProjections`, `listEmbedPendingProjections`, `listEmbedProjectionRepairPages`, `ensureConfig`, and `invalidateContentDriftChunks` are native functions; all six corresponding properties are undefined on the actual engine. Rust implementations and store docs exist.
6. **One approximately 30-line substitution yields a complete typed fix — rejected.** First archived count has no existing BrainEngine member. Following calls in `embedding-readiness.ts` independently use raw count/list/repair queries (lines 37, 50, 57, 100), and `content-drift-sweep.ts:106-107` plus `engine-sql/chunks.ts:644+` still use raw cursor locking and bounded invalidation. Existing `countPendingProjectionPages` has retrieval scope rather than embed stale/signature semantics; `countStaleChunks` excludes archived work and cannot count archived pages/chunkless or unsealed work. Existing broad invalidators do not preserve bounded cursor, budget, ownership and atomic progress semantics. A no-op special case would merely hide the first failure. Adding proper TS contracts, SQL-preserving wrappers, adapter registration/access classification, caller conversion and parity/regression tests is broader than this allowance. Rust/native changes are not presently justified.

## Recommended exact named limit (proposal only)

Add under `rust/README.md` → `## Named limits`, adjacent to the embedding/import limitations:

> - `gbrain embed --stale --yes --json` refuses on a Rust brain (`engine_capability_missing`, `raw_sql`), even when all chunks are already embedded. Its archived-work preflight (`countArchivedEmbeddingWork` in `src/core/embedding-readiness.ts`) still calls `executeRaw` before the zero-stale shortcut; projection recovery and the content-drift cursor also retain SQL-only callers. The corresponding native store methods are not yet exposed through the TypeScript engine. Ordinary inline-page import can write vectors, but is not a replacement for the stale drain, archived-work accounting, projection recovery or drift repair.

Do not recommend `embed --stale` as the workaround. The fresh import evidence only proves inline import embeds these three pages; it does not prove a complete stale-drain alternative. `rust/docs/store/embed-stale-work.md` currently overstates end-to-end command coverage and names a parity test that is absent in this checkout; the README limitation should make the native-versus-typed distinction explicit.

## Evidence files

All paths start `/var/tmp/c1/embed-first-boundary/`:

- `probe.sh`: standalone fresh-brain reproduction.
- `trace-raw.ts`: exact-argument global raw-call interceptor, with scratch-only connect guard.
- `embed.stderr`, `embed.exit`: actual runtime stack and exit 1.
- `embed-raw.jsonl`: raw statement, parameters, database identity and full stack.
- `embed-raw-001.sql`: first raw statement's exact bytes.
- `init.stdout`, `init.stderr`, `init.exit`; `import.stdout`, `import.stderr`, `import.exit`: setup evidence.
- `verify-state.ts`, `verify-state.stdout`, `verify-state.stderr`, `verify-state.exit`: matching width, no archived sources, zero stale chunks and native/typed availability proof; final exit 0.
- `status-before.txt`, `status-after.txt`, `diff-before.patch`, `diff-after.patch`, `head.txt`: preserved worktree evidence.
- `launcher-attempt-1/`: initial Bun argument-placement attempt printed CLI help; excluded from all reproduction claims. Corrected invocation uses `bun run --no-env-file --preload=... <script>`.

We learned the end-to-end command fails in a TypeScript raw-SQL preflight despite existing native primitives and a fully embedded fresh brain. You should document this exact named limit now, or authorize a separately planned, tested TypeScript-only bridge across the whole helper family rather than a first-error shim.

https://github.com/garrytan/gbrain/blob/4e06364da3b5a676caeb17752bf3b9cf81fb6060/src/core/embedding-readiness.ts#L9-L27
