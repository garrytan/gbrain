# Content Pipeline

**Purpose:** X/Twitter ingestion, content processing, channels, bundles, and RAG architecture.
**When to read:** Before ANY work on X/Twitter ingestion, content processing, channels, bundles, or RAG.
**Last updated:** 2026-04-27

> This is the authoritative source for content pipeline architecture. CLAUDE.md links here.

## Per-newsroom independence (2026-04-27)

Every layer of the pipeline belongs to exactly one newsroom — no shared state across newsrooms.

| Layer | Scope | Notes |
|---|---|---|
| `ContentSource` | Per-newsroom (`newsroom_id NOT NULL`, except `writing_sample`) | Same source URL ingested by GL and RA = two rows. Composite unique on `(source_url, newsroom_id)`. Writing samples are user-scoped, not newsroom-scoped (separate partial unique on `source_url`). |
| `ContentBundle` | Per-newsroom (`newsroom_id NOT NULL`) | Bundle's newsroom must match its root content source's newsroom (validated). Cross-newsroom merges are rejected by `merge_target_same_newsroom` validation + `BundleMergeService` defense-in-depth check. |
| `XPostIngestion` | Per-newsroom join on `(x_post_id, newsroom_id)` | XPost remains a single row keyed on `tweet_id`; XPostIngestion holds per-newsroom pipeline state (`processing_step`, `content_bundle_id`, `post_id`). ProcessJob dual-writes XPost columns + XPostIngestion row during the transition. |
| `Post` | Per-newsroom (`newsroom_id NOT NULL`, pre-existing) | One Post per (bundle, newsroom). |

**Fan-out at ingestion (Stage 3).** `XIngestionJob` iterates `x_account.newsrooms` and enqueues one `ProcessJob` per `(xpost, newsroom)` pair. Concurrency keys are namespaced (`"#{newsroom_id}:#{conversation_id}"`) so GL and RA can process the same conversation in parallel. Accounts with no subscriptions fall back to a single GL run for legacy compatibility.

**Newsroom resolution at generation (Stage 4).** `PostGenerationService` resolves the target newsroom in this order: explicit `newsroom:` kwarg → `bundle.post.newsroom` (regeneration) → `bundle.newsroom` (canonical) → `ArgumentError`. The old `Newsroom.default` fallback was removed because it silently misrouted RA bundles into GL.

**Prompt + worthiness parameterization.** `PostPromptBuilder` and `PostWorthinessEvaluator` read `newsroom.outlet.site_name` and `newsroom.editorial_focus` (audience description, include/exclude topics, tone notes, worthiness threshold) instead of GL-hardcoded copy. Each newsroom's editorial rubric travels with its data — adding RA cases is a YAML/seed operation, no code changes.

**Cost penalty:** ~$10/mo for duplicate Firecrawl crawls and embeddings when both newsrooms subscribe to the same X account. Accepted at N=2-3 newsrooms in exchange for total brand isolation. If the cost grows materially, dedup at the fetch layer (cache by URL with TTL) is the lever.

## X Sync Pipeline (v0.14)

Two tasks: `x:ingest` (fetch + process) and `x:reingest` (re-process existing posts).

> **Commands and flags:** See [MAINTENANCE.md](../MAINTENANCE.md#x-twitter-sync)

```
Stage 1: FETCH TWEETS
   └── Fetch tweets from X API (full archive search)
   └── Cache in x_posts table

Stage 2: CLASSIFY (3-state: worthy/not_worthy/unclear)
   └── Batch classify 15 tweets per LLM call
   └── Returns: true (political), false (not), null (unclear)
   └── Saves confidence level: high/medium/low

Stage 3: INGEST (CONCURRENT by conversation_id)
   └── XIngestionJob groups tweets by conversation_id
   └── Enqueues ProcessJob per XPost → low queue
   └── Workers process XPosts in parallel:
       ├── ThreadIngestionService.process_post() handles each tweet
       ├── Recursive: threads, quotes, URLs crawled inline
       └── Creates ContentBundle after all content processed

Stage 3.5: VIDEO TRANSCRIPTION (optional)
   └── Transcribe videos using OpenAI Whisper API
   └── Non-blocking - runs after ingestion complete
   └── Skip with: skip_transcribe=true

Stage 4: GENERATE POSTS
   └── For each unevaluated bundle:
       ├── PostWorthinessEvaluator checks civic relevance
       └── If worthy → PostGenerationService creates draft post
```

Quick ref: `bin/rails x:ingest`, `bin/rails "x:ingest[2026-01-01]"`, `skip_fetch=true`, `sequential=true`, `REINGEST_PUBLISHED=1`

### Two Sync Modes

| | `x:ingest` (BACKFILL/DEBUG) | Hourly Cron (`XIngestionJob`) |
|---|---|---|
| **Use case** | Backfill from a date, debugging | Production - runs automatically |
| **Fetches** | ALL tweets since specified date | Only NEW tweets since `last_tweet_id` |
| **Politics filter** | Yes - batch classifies (15/call) | Yes - same filter for @garrytan |
| **Speed** | Slow but verbose logging | Fast (only new tweets) |

### Debug Flags

| Flag | What it does |
|------|-------------|
| `skip_fetch=true` | Skip Stage 1-2 (uses cached XPosts, no X API calls) |
| `skip_transcribe=true` | Skip Stage 3.5 (video transcription via Whisper API) |
| `full_reingest=true` | Delete all processed data in date range and re-ingest from scratch |
| `inline_generate=true` | Generate posts inline after each bundle (Stage 4 catches remaining) |
| `sequential=true` | Run Stage 3 sequentially with full logging (default is concurrent) |

## Recursive Ingestion (v0.11)

- `process_post()` - Entry: bundle creation + thread detection
- `ingest_tasks()` - Content: media, URLs, quotes (no bundle creation)

**Key Behaviors:** Reposts -> reposted tweet is bundle root. Quotes -> full recursive call. Thread items -> `ingest_tasks()` only. URLs -> crawled inline (YouTube/PDF detected automatically).

**State Tracking:**
```ruby
@processed_tweets = {}        # tweet_id → ContentSource
@processed_urls = {}          # url → ContentSource
@processed_conversations = Set.new  # conversation_ids
```

**Why ingest unclear?** Borderline tweets might be relevant — let PostWorthinessEvaluator make the final call with full bundle context.

**Why filter before ingesting?** Saves resources by not downloading articles, images, and running OCR for non-political tweets (~60% of content).

## ContentMedia Types

| media_type | Description |
|------------|-------------|
| photo | Tweet/article images |
| video | Tweet videos (Whisper transcribed) |
| youtube | YouTube videos (transcript in extracted_text) |
| pdf_page | Individual PDF page images |
| pdf_chart | Extracted charts/graphs from PDFs |

## ContentSource Types

| source_type | Description |
|-------------|-------------|
| tweet | X/Twitter posts |
| article | Web articles via Firecrawl |
| blog_post | Our own published posts |
| pdf_document | PDF documents via Mistral OCR |
| youtube_video | YouTube videos with transcripts via Supadata |
| uploaded_image | Manually uploaded images for posts |
| instagram_post | Instagram posts/reels/IGTV via oEmbed |
| tiktok_video | TikTok videos via oEmbed + Supadata transcript |
| threads_post | Threads posts via oEmbed |

## Channel Classification (v0.10)

Replaces binary worthiness with channel assignment:
- `channel_id` = real channel -> `garrylist_worthy: true`
- `channel_id` = "ignored" -> `garrylist_worthy: false`
- `channel_id` = nil + classified_at set -> unclear, still ingest

**Scopes:**
```ruby
XPost.worthy         # garrylist_worthy = true
XPost.not_worthy     # garrylist_worthy = false
XPost.unclear        # garrylist_worthy = nil AND classified_at != nil
XPost.should_ingest  # worthy OR unclear (excludes only not_worthy)
XPost.with_channel   # has a channel_id assigned
XPost.ignored        # classified into "ignored" system channel
```

## Concurrent Processing (v0.10)

**Queues:** `realtime` (user-facing, 5 threads) and wildcard `*` (everything else, 10 threads, priority-sorted). See `config/queue.yml` and `app/jobs/priority.rb`.

**Fan-out:** XIngestionJob fans out to ProcessJob per XPost (uses conversation_id as concurrency key)

**Bulk throttling:** Backfill fan-out jobs (`x:ingest` with date range, `x:reingest`) route through `BulkJob`, which uses SolidQueue's `limits_concurrency` to cap parallel bulk work at 2 (configurable via `BULK_CONCURRENCY` env). This is a semaphore — independent of worker thread count. Higher-priority jobs on the wildcard pool still run first (priority-sorted dequeue). `RagSyncJob` runs with a lower priority, no wrapper needed.

**Race safety:** DB unique indexes + `rescue ActiveRecord::RecordNotUnique`

## Error Recovery (v0.11)

**Status Tracking:** `ContentMedia.processing_status`, `ContentSource.crawl_status`, `ContentBundle.completeness_status`

**Fields:** `last_error`, `error_count` (max 3), `last_attempted_at`. Config in `config/constants.yml`

## Key Files

| Area | Files |
|------|-------|
| Recursive Ingestion | `app/services/thread_ingestion_service.rb`, `app/services/content_bundle_builder.rb`, `app/services/content_bundle_formatter.rb` |
| Post Generation | `app/services/post_generation_service.rb`, `app/services/post_worthiness_evaluator.rb` |
| Channel Classification | `app/services/x_post_classifier_service.rb`, `app/models/x_post.rb`, `app/models/channel.rb` |
| Jobs | `app/jobs/x_ingestion_job.rb`, `app/jobs/tweet_ingestion_job.rb`, `app/jobs/generate_post_from_bundle_job.rb` |
| Config | `config/recurring.yml`, `config/queue.yml` |

## Idempotent Re-ingest Principle

**Goal:** Get MORE content, never LOSE, no duplicates.
- Check existence before creating (`url_exists?`, `content_media.exists?`)
- DB unique indexes as safety net
- `rescue ActiveRecord::RecordNotUnique` to find existing

## RAG Architecture Principle

**RAG is for FINDING objects, not storing them.**

RAG is NOT the source of truth — it's just a pointer. Never duplicate mutable data (titles, images, metadata) into RAG just for convenience.

**Correct pattern:** RAG stores text chunks + embeddings + minimal ID references. RAG returns pointers to real objects (e.g., `post_id` in metadata). Rendering loads the actual domain object and uses its current data — never stale copies.

**RAG Sync Warning:** Never follow links within content when syncing to RAG (prevents infinite loops where Post A links to Post B links back to Post A). BlogPostRagService extracts plain text only.
