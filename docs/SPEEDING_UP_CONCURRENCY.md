# Speeding Up Tweet Ingestion with Concurrency

## Current Architecture

```
Hourly Cron
    │
    ▼
XSyncAllJob
    │ (for each XAccount)
    ▼
XIngestionJob ─────────────────────────────────────┐
    │                                              │
    │ fetch_user_tweets() → [tweet1, tweet2, ...]  │
    │                                              │
    └── for each tweet (SEQUENTIAL) ───────────────┘
            │
            ▼
        ThreadIngestionService.ingest_tweet_with_context()
            │
            ├── process_single_tweet (create, ingest, media, OCR, score)
            ├── process_reposts → fetch original → its thread → its quotes
            ├── process_quoted_tweets (recursive, depth 3)
            ├── fetch_and_process_thread (API call, process each)
            ├── crawl_all_urls → Firecrawl each → ingest → og:image → OCR
            └── ContentBundleBuilder.build()
```

### The Problem

If Garry tweets 10 times in an hour, we process them **sequentially**. Each tweet tree can take 30-120 seconds:
- X API calls: ~1-5s each (thread fetch, quote fetch)
- Firecrawl: ~3-10s per URL
- Media download: ~1-2s each
- OCR: ~2-5s per image
- LLM scoring: ~2-5s per source
- Embedding generation: ~1-2s per source

**Worst case:** A thread with 5 tweets, 3 quoted tweets, and 4 linked articles could take 2+ minutes. Multiply by 10 tweets = 20+ minutes per sync.

## Proposed Architecture: Per-Tweet Job Queues

```
Hourly Cron
    │
    ▼
XSyncAllJob
    │
    ▼
XIngestionJob
    │ fetch_user_tweets() → [tweet1, tweet2, ...]
    │
    └── for each tweet (PARALLEL) ─────────────────┐
            │                                      │
            ▼                                      │
        TweetIngestionJob.perform_later(tweet_id)  │
            │                                      │
            └──────────────────────────────────────┘
                    (SolidQueue processes N workers)

TweetIngestionJob (synchronous within job)
    │
    ├── Fetch tweet from X API (if not in payload)
    ├── ThreadIngestionService.ingest_tweet_with_context()
    ├── PostWorthinessEvaluator.evaluate()
    └── GeneratePostFromBundleJob.perform_later() (if worthy)
```

### Key Insight

Each tweet tree is **largely independent**. We can process them in parallel with N SolidQueue workers. The jobs are synchronous internally (no race conditions within a tree), but parallel across trees.

## Race Conditions & Mitigations

### Scenario 1: Two tweets quote the same tweet

Tweet A and Tweet B both quote Tweet C.

```
TweetIngestionJob(A)              TweetIngestionJob(B)
        │                                 │
        ▼                                 ▼
find_by_url(C) → nil              find_by_url(C) → nil
        │                                 │
        ▼                                 ▼
   create!(C)                        create!(C)
        │                                 │
        ▼                                 ▼
    SUCCESS                    RecordNotUnique! (unique index)
```

**Current protection:** `source_url` has a unique index.

**Mitigation:** Wrap creates in rescue block:

```ruby
def find_or_create_content_source(url, attributes)
  ContentSource.find_by_url(url) || ContentSource.create!(attributes.merge(source_url: url))
rescue ActiveRecord::RecordNotUnique
  ContentSource.find_by_url(url)
end
```

### Scenario 2: Two tweets link to the same article

Same pattern as above. Both try to crawl, both try to create.

**Mitigation:** Same rescue pattern. The "loser" just finds the existing record.

**Optimization:** Before crawling, check `url_exists?`. This is already done but there's still a race window. The rescue handles it.

### Scenario 3: Two tweets are in the same thread

Tweet A is tweet #1 in a thread, Tweet B is tweet #5 in the same thread. Both trigger `fetch_and_process_thread()`.

**Current behavior:** Both fetch the full thread, both try to create all tweets.

**Mitigation:**
1. Same rescue pattern on creates
2. Existing records get updated with thread_position if missing
3. No wasted work except the duplicate API call

**Optimization:** Could add a lock around thread processing per `conversation_id`:

```ruby
def with_thread_lock(conversation_id)
  Rails.cache.fetch("thread_lock:#{conversation_id}", expires_in: 5.minutes, race_condition_ttl: 10.seconds) do
    yield
    true
  end
end
```

But this adds complexity. Duplicate API calls are cheap compared to the simplicity benefit.

### Scenario 4: Duplicate media downloads

Two jobs try to download the same og:image.

**Current protection:** `content_media.exists?(original_url: url)` check before download.

**Mitigation:** Same race window, same rescue pattern on ContentMedia create.

## Implementation Plan

### Phase 1: Per-Tweet Jobs (Parallel Processing)

1. **Create TweetIngestionJob**
   - Takes `x_account_id` and `tweet_id` (or full tweet payload)
   - Runs ThreadIngestionService synchronously
   - Triggers post generation if worthy

2. **Update XIngestionJob**
   - Fetch tweets
   - Queue TweetIngestionJob for each
   - Update `last_tweet_id` after queueing (not after processing)

3. **Add RecordNotUnique rescues**
   - `process_single_tweet`: rescue on ContentSource.create!
   - `crawl_linked_url`: rescue on ContentSource.create!
   - `create_tweet_link`: already uses find_or_create_by!

### Phase 2: Deduplicate Expensive Operations

4. **URL crawl deduplication**
   - Before Firecrawl, double-check `url_exists?` right before the call
   - Use Redis/cache lock for in-flight crawls: `crawling:#{url_hash}`
   - If lock exists, wait and retry find

5. **OCR deduplication**
   - OCR results stored on ContentMedia
   - Check `ocr_completed_at` before running
   - Already idempotent

### Phase 3: Background Sub-Jobs (Optional)

Split the tree into smaller parallel units:

```
TweetIngestionJob
    ├── CrawlUrlJob(url1)  ─┐
    ├── CrawlUrlJob(url2)   │ parallel
    ├── CrawlUrlJob(url3)  ─┘
    │
    └── after_all_crawls_complete:
            └── BuildBundleJob
```

**Tradeoff:** More complexity, harder to debug, coordination overhead. Only worth it if URL crawling is the bottleneck.

## Configuration

### SolidQueue Workers

```yaml
# config/solid_queue.yml
production:
  workers:
    - queue: default
      threads: 5  # Main queue
    - queue: tweet_ingestion
      threads: 10  # Parallel tweet processing
    - queue: post_generation
      threads: 2   # LLM-heavy, don't parallelize too much
```

### Rate Limit Awareness

X API has rate limits. If we queue 100 TweetIngestionJobs, they'll all try to fetch threads/quotes simultaneously.

**Mitigations:**
1. **Jitter:** Add random delay to job execution (0-30s)
2. **Rate limit queue:** Separate queue with 1 worker for X API calls
3. **Smart retry:** On rate limit, requeue with exponential backoff

## Metrics to Track

- `tweet_ingestion.duration_ms` - time per tweet tree
- `tweet_ingestion.api_calls` - X API calls per tree
- `tweet_ingestion.urls_crawled` - Firecrawl calls per tree
- `tweet_ingestion.race_condition_rescues` - RecordNotUnique catches

## Decision: Start Simple

**Recommendation:** Implement Phase 1 only.

The biggest win is parallelizing across tweet trees. 10 tweets with 5 workers = ~5x speedup. The race conditions are already handled at the database level with unique indexes.

Phase 2 and 3 add complexity for diminishing returns. The "loser" in a race condition just does a find instead of a create - minimal wasted work.

## Code Changes Summary

### New: `app/jobs/tweet_ingestion_job.rb`

```ruby
class TweetIngestionJob < ApplicationJob
  queue_as :tweet_ingestion

  def perform(x_account_id, tweet_data)
    x_account = XAccount.find(x_account_id)
    service = ThreadIngestionService.new(x_account)

    source = service.ingest_tweet_with_context(tweet_data)
    return unless source

    # Evaluate and potentially generate post
    bundle = source.content_bundle
    if bundle && PostWorthinessEvaluator.worthy?(bundle)
      GeneratePostFromBundleJob.perform_later(bundle.id)
    end
  end
end
```

### Modified: `app/jobs/x_ingestion_job.rb`

```ruby
def perform(x_account_id)
  # ... fetch tweets ...

  tweets.each do |tweet|
    TweetIngestionJob.perform_later(x_account_id, tweet)
  end

  # Update last_tweet_id immediately (don't wait for jobs)
  x_account.update!(
    last_tweet_id: tweets.first["id"],
    last_synced_at: Time.current
  )
end
```

### Modified: `app/services/thread_ingestion_service.rb`

```ruby
def process_single_tweet(tweet, role:, parent:)
  # ... existing code ...

  tweet_source = ContentSource.create!(...)
rescue ActiveRecord::RecordNotUnique
  # Another job created this tweet, find and return it
  ContentSource.find_by_url(tweet_url)
end

def crawl_linked_url(url, tweet_source)
  # ... existing code ...

  linked_source = ContentSource.create!(...)
rescue ActiveRecord::RecordNotUnique
  # Another job crawled this URL, find and use it
  existing = ContentSource.find_by_url(url)
  create_tweet_link(tweet_source, existing) if existing
  existing
end
```

## Open Questions

1. **Should we pass full tweet payload or just tweet_id?**
   - Payload: No extra API call, but large job arguments
   - ID: Smaller jobs, but requires API call to hydrate
   - **Leaning:** Payload, since we already have it

2. **How to handle `last_tweet_id` with parallel jobs?**
   - Update immediately after queueing (current recommendation)
   - Or: Update after all jobs complete (requires tracking)
   - **Leaning:** Immediate, with idempotent job design

3. **Should URL crawling be its own job queue?**
   - Pro: Can rate-limit Firecrawl separately
   - Con: Adds coordination complexity
   - **Leaning:** No, keep it simple for now

## Timeline

Not providing time estimates. The work breakdown:

1. Create TweetIngestionJob with tests
2. Add RecordNotUnique rescues to ThreadIngestionService
3. Modify XIngestionJob to queue per-tweet jobs
4. Update SolidQueue config for tweet_ingestion queue
5. Test with real data
6. Monitor metrics for race conditions
