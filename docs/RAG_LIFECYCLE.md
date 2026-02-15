# RAG Lifecycle

How content flows into vector search and stays current.

## Sync Pipeline (`rag:sync`)

Runs daily via `RagSyncJob`. Identifies and queues work — does NOT embed inline.

```
rag:sync
  │
  ├─ Step 1: Clean orphaned blog_post sources
  │    (published post deleted/slug changed → remove stale ContentSource)
  │
  ├─ Step 2: Sync published blog posts
  │    (BlogPostRagService.sync_all — has its own content_hash)
  │
  ├─ Step 3: Queue ChunkContentJob for worthy sources
  │    ContentSourceJudge.sources_needing_chunks
  │      → worthy + has raw_content + no chunks
  │      → BulkJob → ChunkContentJob → ContentIngestionService.ingest
  │        (content_hash decides: skip or re-chunk)
  │
  ├─ Step 4: Queue ChunkMediaJob for un-indexed media
  │    ContentMedia with extracted_text + worthy source + no chunks
  │      → BulkJob → ChunkMediaJob → ContentMediaIndexer.index_one
  │
  ├─ Step 5: Remove chunks from non-worthy sources
  │    (ContentSourceJudge.sources_with_orphaned_chunks)
  │
  └─ Step 6: Remove orphaned chunks (no source)
```

## Realtime Triggers

Content gets chunked immediately when worthiness changes:

```
XPost classified worthy
  → ContentSource.garrylist_worthy = true
    → after_commit callback
      → ChunkContentJob (low queue)
        → ContentIngestionService.ingest
```

```
XPost classified NOT worthy
  → ContentSource.garrylist_worthy = false
    → after_commit callback
      → ChunkContentJob (low queue)
        → destroys existing chunks
```

## ContentIngestionService.ingest

Single authority for "should I embed this source?"

```
ingest()
  │
  ├─ return false if raw_content blank
  ├─ return false if NOT garrylist_worthy
  │
  ├─ compute new_hash = SHA256(raw_content)
  ├─ if content_hash == new_hash AND chunks exist
  │     → return true (skip — unchanged)
  │
  ├─ destroy old chunks (content changed)
  ├─ chunks = ContentChunk.chunk_text(raw_content)
  ├─ embeddings = EmbeddingService.embed_batch(chunks)
  ├─ create chunks with embeddings (atomic)
  └─ update content_hash + last_embedded_at
```

## ContentChunk.search

Vector similarity search with quality filters.

```
search(query)
  │
  ├─ embed query via EmbeddingService
  ├─ nearest_neighbors (cosine distance, fetch 3x limit)
  │
  ├─ FILTER: distance <= threshold (1.0 cosine, permissive)
  ├─ FILTER: non-published blog posts excluded
  ├─ DEDUP:  group by content_source_id, keep closest
  ├─ LOG:    distances for threshold tuning
  │
  ├─ optional: re-rank by affinity_score
  └─ return first(limit)
```

## Queue Architecture

```
high  ← user-facing (chat, web requests)
low   ← background (ChunkContentJob, ChunkMediaJob, realtime triggers)
bulk  ← throttled backfill (BulkJob wrapper, 2 concurrent slots)
```

Workers poll `low` before `bulk`, so realtime chunking gets priority.

## Key Files

| File | Role |
|------|------|
| `app/services/content_ingestion_service.rb` | Chunk + embed sources (content_hash authority) |
| `app/services/content_media_indexer.rb` | Chunk + embed media extracted_text |
| `app/services/content_source_judge.rb` | Queries for sources needing/having orphan chunks |
| `app/jobs/chunk_content_job.rb` | Wraps ContentIngestionService for job queuing |
| `app/jobs/chunk_media_job.rb` | Wraps ContentMediaIndexer for job queuing |
| `app/models/content_chunk.rb` | `chunk_text` class method + `search` with threshold/dedup |
| `lib/tasks/rag.rake` | `rag:sync`, `rag:stats`, `rag:verify`, `rag:search` |
| `config/constants.yml` | `rag.distance_threshold`, `chunking.chunk_size/overlap` |
